//! The folder of a local workspace: another one that the person chose, or the usual one in the library again.
//!
//! Its files go along or stay, and nothing is replaced. The list gets the new place when all of them have arrived, and
//! `Shift` in it says how to undo a move that the end of the app interrupted.

use super::workspaces::{GONE, UNKNOWN};
use super::*;
use crate::ask;
use crate::spaces::{self, Around, Shift, MINE};
use tauri::WebviewWindow;

/// What there is to ask before a workspace gets another folder.
#[derive(Debug, PartialEq)]
pub enum Look {
    /// It has this folder already.
    Same,
    /// The folder that could not be found.
    Found,
    New {
        /// Where its files are now. None when that folder is gone.
        from: Option<PathBuf>,
        files: bool,
        /// Something is in the new folder.
        full: bool,
    },
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Placed {
    /// Whether what was in the old folder is in the new one.
    moved: bool,
}

/// What is in the folder of a workspace.
fn files_in(dir: &Path) -> Reply<Vec<std::ffi::OsString>> {
    Ok(library::contents(dir).map_err(|e| files::explain(&e))?.into_iter().filter(|n| n != spaces::MARK).collect())
}

impl Core {
    /// Every folder that is taken, also of those that can't be reached now.
    fn around(&self, store: &Store, but: &str) -> Around {
        let library = (self.host.library)().ok();
        let mut others = vec![];
        for l in store.book.local.iter().filter(|l| l.mark != but) {
            others.extend(l.place(library.as_deref()).map(|p| (l.name.clone(), p)));
        }
        if let Some(library) = library {
            for (key, a) in &store.saved.accounts {
                let name = |id: &String| store.saved.accounts[key].workspaces.iter().find(|w| w.id == *id).map(|w| w.name.clone());
                others.extend(a.folders.iter().filter(|(_, c)| c.on && !c.path.is_empty()).map(|(id, c)| (name(id).unwrap_or(c.path.clone()), spaces::at(&library, &c.path))));
            }
            others.push((store.book.name().into(), library));
        }
        Around { home: self.host.home.clone(), data: Some(self.host.data.clone()), others }
    }

    /// Says what would happen, or why the folder can't be used. `to` is None for a new one in the library.
    pub(super) async fn look_at(&self, id: &str, to: Option<&Path>) -> Reply<Look> {
        let mut store = self.take().await;
        let look = self.compare_place(&mut store, id, to);
        self.done(store);
        look
    }

    fn compare_place(&self, store: &mut Store, id: &str, to: Option<&Path>) -> Reply<Look> {
        self.settle(store);
        if store.book.shift.is_some() {
            return Err("Its files are still on their way from an earlier move. Connect the disk they are on first.".into());
        }
        let library = (self.host.library)().ok();
        let i = store.book.local.iter().position(|l| l.mark == id).ok_or(UNKNOWN)?;
        let from = store.book.local[i].find(library.as_deref());
        let Some(to) = to else {
            (self.host.library)()?;
            if store.book.local[i].at.is_none() {
                return Ok(Look::Same);
            }
            // An empty one in its place would look as if everything was lost.
            let from = from.ok_or(GONE)?;
            return Ok(Look::New { files: !files_in(&from)?.is_empty(), from: Some(from), full: false });
        };
        match &from {
            Some(from) if spaces::same(from, to) => return Ok(Look::Same),
            Some(from) if spaces::within(to, from) => return Err("The new folder is inside the current one. Choose a folder outside it.".into()),
            Some(from) if spaces::within(from, to) && !library.as_ref().is_some_and(|l| spaces::within(l, to)) => return Err("The new folder contains the current one. Choose another folder.".into()),
            None if spaces::marked(to, id) => {
                // It may also be anywhere in the library, but not in the folder of another workspace.
                let mut around = self.around(store, id);
                if let Some(library) = library.as_ref().filter(|l| spaces::within(to, l) && !spaces::same(to, l)) {
                    around.others.retain(|(_, o)| !spaces::same(o, library));
                    around.data = None;
                }
                return spaces::check_place(to, id, &around).map(|()| Look::Found);
            }
            _ => {}
        }
        spaces::check_place(to, id, &self.around(store, id))?;
        let files = match &from { Some(from) => !files_in(from)?.is_empty(), None => false };
        Ok(Look::New { from, files, full: !files_in(to)?.is_empty() })
    }

    pub(super) async fn change_place(&self, id: &str, to: Option<&Path>, take: bool) -> Reply<Placed> {
        let mut store = self.take().await;
        let done = self.put(&mut store, id, to, take).map(|moved| Placed { moved });
        self.done(store);
        done
    }

    /// Gives a local workspace another folder. Either all of its files go along or none. Returns whether they did.
    pub(super) fn put(&self, store: &mut Store, id: &str, to: Option<&Path>, take: bool) -> Reply<bool> {
        let to = to.map(files::resolve);
        let look = self.compare_place(store, id, to.as_deref())?;
        let library = (self.host.library)().ok();
        let i = store.book.local.iter().position(|l| l.mark == id).ok_or(UNKNOWN)?;
        let before = store.book.local[i].clone();
        let last = before.place(library.as_deref());
        let from = match look {
            Look::Same => return Ok(false),
            Look::Found => {
                let to = to.ok_or(UNKNOWN)?;
                self.point(store, i, &to, library.as_deref())?;
                last.iter().for_each(|last| (self.host.moved)(last, Some(&to)));
                return Ok(true);
            }
            Look::New { from, .. } => from,
        };
        let made = to.is_none();
        let to = match (to, &library) {
            (Some(to), _) => {
                spaces::put_mark(&to, id)?;
                to
            }
            (None, Some(library)) => library.join(spaces::make(library, &before.name, id)?),
            (None, None) => return Err(UNKNOWN.into()),
        };
        let undo = |store: &mut Store| {
            if made { spaces::discard(&to); } else { spaces::drop_mark(&to, id); }
            store.book.local[i] = before.clone();
            store.book.shift = None;
        };
        let names = match &from {
            Some(from) if take => {
                let names = files_in(from).and_then(|names| self.check_alone(library.as_deref().unwrap_or(from), from, id).map(|()| names));
                names.inspect_err(|_| undo(store))?
            }
            _ => vec![],
        };
        let Some(from) = from else {
            return self.point(store, i, &to, library.as_deref()).map(|()| false).inspect_err(|_| undo(store));
        };
        if names.is_empty() {
            self.point(store, i, &to, library.as_deref()).inspect_err(|_| undo(store))?;
        } else {
            store.book.shift = Some(Shift { mark: id.into(), from: from.clone(), to: to.clone(), names: names.clone(), made });
            store.book.save(&self.host.data).inspect_err(|_| undo(store))?;
            let all: Vec<_> = names.iter().map(|n| (PathBuf::from(n), n.clone())).collect();
            let arrived = || {
                store.book.shift = None;
                self.point(store, i, &to, library.as_deref())
            };
            if let Err(e) = library::move_some(&from, &to, Some(&all), arrived) {
                undo(store);
                store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
                return Err(e);
            }
            (self.host.moved)(&from, Some(&to));
        }
        // What stays is an ordinary folder. An empty one that the app had made goes.
        let own = before.at.is_none();
        if !(own && spaces::discard(&from)) {
            spaces::drop_mark(&from, id);
        }
        Ok(!names.is_empty())
    }

    /// Notes where the folder of a local workspace is.
    fn point(&self, store: &mut Store, i: usize, to: &Path, library: Option<&Path>) -> Reply<()> {
        let before = store.book.local[i].clone();
        let inner = library.and_then(|l| to.strip_prefix(l).ok()).and_then(|p| p.components().map(|c| c.as_os_str().to_str()).collect::<Option<Vec<_>>>()).map(|p| p.join("/"));
        let local = &mut store.book.local[i];
        (local.path, local.at) = match inner { Some(path) => (path, None), None => (String::new(), Some(to.into())) };
        store.book.save(&self.host.data).inspect_err(|_| store.book.local[i] = before)
    }

    /// The app ended while files moved. Those that did go back, so all of them are in the old folder.
    pub(super) fn shift_back(&self, store: &mut Store) {
        // On a disk that is not connected they are as safe as they were.
        let Some(s) = store.book.shift.clone().filter(|s| s.from.is_dir()) else { return };
        for name in &s.names {
            let (a, b) = (s.from.join(name), s.to.join(name));
            // Where both are there, one is a copy, and nobody can tell for certain whose.
            if std::fs::symlink_metadata(&a).is_err() && std::fs::symlink_metadata(&b).is_ok() {
                workspace::rename_new(&b, &a).unwrap_or_else(|e| eprintln!("“{}” could not go back: {e}", name.to_string_lossy()));
            }
        }
        let _ = std::fs::remove_dir_all(s.to.join(library::HALF));
        if !(s.made && spaces::discard(&s.to)) {
            spaces::drop_mark(&s.to, &s.mark);
        }
        store.book.shift = None;
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
    }
}

/// Asks for a folder, or goes back to one in the library, and whether to take the files along. None when nothing changed.
#[tauri::command]
pub async fn spaces_change_folder(app: AppHandle, window: WebviewWindow, sync: State<'_, Syncing>, id: String, default: bool) -> Reply<Option<Placed>> {
    let row = sync.0.find_row(&id)?;
    let name = &row.name;
    if id == MINE || row.kind != "local" {
        return Err("Only the folder of a local workspace can be changed.".into());
    }
    let to = if default { None } else {
        let Some(picked) = library::pick(&app, &window, &format!("Choose a folder for “{name}”")) else { return Ok(None) };
        Some(files::resolve(&picked))
    };
    let new = to.as_deref().map(files::file_name).unwrap_or_default();
    let take = match sync.0.look_at(&id, to.as_deref()).await? {
        Look::Same => return Ok(None),
        Look::Found => false,
        Look::New { from: None, .. } => {
            let text = "This is not the folder that can’t be found. If you use it, the workspace shows what is in this one.";
            if ask(&app, format!("Use “{new}” for “{name}”?"), text, "Use Folder", None) != "Use Folder" {
                return Ok(None);
            }
            false
        }
        Look::New { from: Some(from), files: true, full } => {
            let title = if default { format!("Move the files of “{name}” back to your library?") } else { format!("Move the files of “{name}” to “{new}”?") };
            let beside = if full { " Something is in the new folder already. Files that move there are beside it, and nothing is replaced." } else { "" };
            let text = format!("Whitepaper will show what is in the new folder. If you leave your files, they stay in {}.{beside}", from.display());
            match ask(&app, title, &text, "Move Files", Some("Leave Files")) {
                "Move Files" => true,
                "Leave Files" => false,
                _ => return Ok(None),
            }
        }
        Look::New { .. } => false,
    };
    sync.0.change_place(&id, to.as_deref(), take).await.map(Some)
}
