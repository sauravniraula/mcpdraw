//! The library, which has the documents, shown in the sidebar, and the folders of local workspaces outside it.
//! `library.rs` and the list of workspaces decide which folders these are, never the page. Every operation is confined to
//! them after resolving symlinks.

use crate::files::{self, file_name, OpenedFile};
use crate::spaces::{self, Known, Outside};
use crate::{library, AppState, Reply};
use notify_debouncer_mini::notify::{Error as WatchError, RecommendedWatcher, RecursiveMode};
use notify_debouncer_mini::{new_debouncer, DebouncedEventBatch, Debouncer};
use serde::Serialize;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{self, ErrorKind, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const OUTSIDE: &str = "That is outside your workspaces.";

/// Linux needs one watch per folder, so only listed folders are watched there. A recursive watch
/// is a single system resource on macOS and Windows.
const WATCH_EACH: bool = cfg!(not(any(target_os = "macos", windows)));

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Workspace {
    path: String,
    name: String,
    /// Whether it is the app's own folder and not one the person chose.
    is_default: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Entry {
    path: String,
    name: String,
    kind: &'static str,
}

/// Listed folders, as the page names them, with their resolved location.
type Listed = Arc<Mutex<HashMap<PathBuf, PathBuf>>>;

struct Folder {
    /// Everything the page sees starts with this path.
    shown: PathBuf,
    /// The same folder with symlinks resolved.
    real: PathBuf,
    listed: Listed,
    watcher: Mutex<Option<Debouncer<RecommendedWatcher>>>,
    watch_each: bool,
    /// The folders of the other workspaces, which are not shown as part of the library.
    others: Known,
}

/// The library, and the folders outside it that were used so far.
#[derive(Default)]
pub struct Workspaces(Mutex<Option<Arc<Folder>>>, Mutex<HashMap<PathBuf, Arc<Folder>>>);

fn text(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}

fn explain(e: io::Error, name: &str) -> String {
    match e.kind() {
        ErrorKind::AlreadyExists => format!("“{name}” already exists here."),
        ErrorKind::NotFound => format!("“{name}” no longer exists."),
        ErrorKind::PermissionDenied => format!("You don’t have permission to use “{name}”."),
        _ => e.to_string(),
    }
}

/// Files that are never documents and would only bury the ones that are.
pub fn is_noise(name: &str) -> bool {
    name.starts_with('.') || ["node_modules", "bower_components", "__pycache__", "$recycle.bin", "system volume information", "thumbs.db", "desktop.ini"].contains(&name.to_lowercase().as_str())
}

/// Accepts names that work on every platform, so a folder can be shared between them.
pub fn check_name(name: &str) -> Reply<()> {
    let stem = name.split('.').next().unwrap_or_default().trim_end().to_uppercase();
    let numbered = |p: &str| stem.strip_prefix(p).is_some_and(|n| n.chars().count() == 1 && "123456789¹²³".contains(n));
    let bad = |c: char| c.is_control() || "/\\:".contains(c) || (cfg!(windows) && "<>\"|?*".contains(c));
    if name.trim().is_empty() {
        Err("Enter a name.".into())
    } else if name.contains(bad) {
        Err("A name can’t contain slashes, colons or control characters.".into())
    } else if name.starts_with([' ', '.']) || name.ends_with([' ', '.']) {
        Err("A name can’t start or end with a dot or a space.".into())
    } else if ["CON", "PRN", "AUX", "NUL"].contains(&stem.as_str()) || numbered("COM") || numbered("LPT") || is_noise(name) {
        Err(format!("“{name}” is a reserved name."))
    } else {
        Ok(())
    }
}

/// Moves a file or folder to the trash of the system.
pub fn to_trash(path: &Path) -> Reply<()> {
    #[allow(unused_mut)]
    let mut trash = trash::TrashContext::default();
    #[cfg(target_os = "macos")]
    {
        // The default asks Finder through AppleScript, which needs the automation permission.
        use trash::macos::{DeleteMethod, TrashContextExtMacos};
        trash.set_delete_method(DeleteMethod::NsFileManager);
    }
    trash.delete(path).map_err(|e| format!("Could not move “{}” to the trash. {e}", file_name(path)))
}

/// Renames without ever replacing what is already at `to`.
#[cfg(not(windows))]
pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::{fs::{renameat_with, RenameFlags, CWD}, io::Errno};
    match renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE) {
        // Some network and FAT volumes can't do it in one step, so look first.
        Err(Errno::INVAL | Errno::NOTSUP | Errno::NOSYS) => {
            if fs::symlink_metadata(to).is_ok() { Err(ErrorKind::AlreadyExists.into()) } else { fs::rename(from, to) }
        }
        r => r.map_err(Into::into),
    }
}

#[cfg(windows)]
pub fn rename_new(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<u16>>();
    // `fs::rename` replaces an existing file, and this does not. SAFETY: both strings end in NUL.
    let ok = unsafe { windows_sys::Win32::Storage::FileSystem::MoveFileExW(wide(from).as_ptr(), wide(to).as_ptr(), 0) };
    if ok == 0 { Err(io::Error::last_os_error()) } else { Ok(()) }
}

/// True when `to` is `from` in other letter case on a volume that ignores case.
pub fn same_but_case(from: &Path, to: &Path) -> bool {
    let (a, b) = (file_name(from), file_name(to));
    let listed = || fs::read_dir(to.parent()?).ok().map(|mut d| d.any(|e| e.is_ok_and(|e| Some(e.file_name().as_os_str()) == to.file_name())));
    from.parent() == to.parent() && a != b && a.to_lowercase() == b.to_lowercase() && listed() == Some(false)
}

pub fn relocate(from: &Path, to: &Path) -> Reply<()> {
    match rename_new(from, to) {
        Err(e) if e.kind() == ErrorKind::AlreadyExists && same_but_case(from, to) => fs::rename(from, to),
        r => r,
    }
    .map_err(|e| {
        let name = if e.kind() == ErrorKind::AlreadyExists { to } else { from };
        explain(e, &file_name(name))
    })
}

impl Folder {
    fn open(path: &Path, watch_each: bool, others: Known, changed: impl Fn(Vec<String>) + Send + 'static) -> Reply<Self> {
        let shown: PathBuf = std::path::absolute(path).map_err(|e| e.to_string())?.components().collect();
        let real = fs::canonicalize(&shown).map_err(|e| explain(e, &file_name(&shown)))?;
        if !real.is_dir() {
            return Err(format!("“{}” is not a folder.", file_name(&shown)));
        }
        let listed = Listed::default();
        let known = listed.clone();
        let watcher = new_debouncer(Duration::from_millis(250), move |batch: Result<DebouncedEventBatch, WatchError>| {
            let known = known.lock().unwrap();
            let dirs: Vec<String> = match batch {
                Ok(DebouncedEventBatch::Events(events)) => {
                    // A path stands for itself, in case it is a listed folder, and for its parent.
                    let paths: HashSet<&Path> = events.iter().filter(|e| !is_noise(&file_name(&e.path))).flat_map(|e| [Some(e.path.as_path()), e.path.parent()]).flatten().collect();
                    known.iter().filter(|(_, real)| paths.contains(real.as_path())).map(|(shown, _)| text(shown)).collect()
                }
                // Changes were missed, so everything may be stale.
                _ => known.keys().map(|p| text(p)).collect(),
            };
            drop(known);
            if !dirs.is_empty() {
                changed(dirs);
            }
        });
        let watcher = watcher.and_then(|mut w| {
            if !watch_each {
                w.watcher().watch(&real, RecursiveMode::Recursive)?;
            }
            Ok(w)
        });
        // The folder still works without live updates: the page also refreshes when it gets focus.
        let watcher = watcher.map_err(|e| eprintln!("Could not watch {}: {e}", real.display())).ok();
        Ok(Self { shown, real, listed, watcher: Mutex::new(watcher), watch_each, others })
    }

    fn info(&self) -> Workspace {
        let name = file_name(&self.shown);
        Workspace { is_default: true, path: text(&self.shown), name: if name.is_empty() { text(&self.shown) } else { name } }
    }

    /// Turns a path from the page into (shown, real). The last part may itself be a link and is not followed.
    fn locate(&self, path: &Path) -> Reply<(PathBuf, PathBuf)> {
        let inner = path.strip_prefix(&self.shown).or_else(|_| path.strip_prefix(&self.real)).map_err(|_| OUTSIDE)?;
        if inner.components().any(|c| !matches!(c, Component::Normal(_))) {
            return Err(OUTSIDE.into());
        }
        let (Some(name), Some(parent)) = (inner.file_name(), inner.parent()) else {
            return Ok((self.shown.clone(), self.real.clone()));
        };
        let parent = fs::canonicalize(self.real.join(parent)).map_err(|e| explain(e, &file_name(parent)))?;
        if !parent.starts_with(&self.real) {
            return Err(OUTSIDE.into());
        }
        Ok((self.shown.join(inner), parent.join(name)))
    }

    /// Like `locate`, but follows a link in the last part too.
    fn resolve(&self, path: &Path) -> Reply<(PathBuf, PathBuf)> {
        let (shown, real) = self.locate(path)?;
        let real = fs::canonicalize(real).map_err(|e| explain(e, &file_name(&shown)))?;
        if real.starts_with(&self.real) { Ok((shown, real)) } else { Err(OUTSIDE.into()) }
    }

    fn dir(&self, path: &Path) -> Reply<(PathBuf, PathBuf)> {
        let found = self.resolve(path)?;
        if found.1.is_dir() { Ok(found) } else { Err(format!("“{}” is not a folder.", file_name(&found.0))) }
    }

    /// An existing file, folder or link that may be renamed, moved or trashed.
    fn item(&self, path: &Path) -> Reply<(PathBuf, PathBuf)> {
        let (shown, real) = self.locate(path)?;
        if shown == self.shown {
            return Err("This folder is a whole workspace. Change it in the list of workspaces.".into());
        }
        fs::symlink_metadata(&real).map_err(|e| explain(e, &file_name(&shown)))?;
        if self.is_workspace(&real) {
            return Err(format!("“{}” is the folder of a workspace. Change it in the list of workspaces.", file_name(&shown)));
        }
        Ok((shown, real))
    }

    /// Whether something directly in the library is the folder of another workspace, or would take its name.
    fn is_workspace(&self, real: &Path) -> bool {
        let name = spaces::key(&file_name(real));
        real.parent() == Some(&self.real) && spaces::taken(&self.real, &self.others).iter().any(|n| spaces::key(n) == name)
    }

    /// The person can't see what is in the way there, so it is said.
    fn check_free(&self, real: &Path) -> Reply<()> {
        if self.is_workspace(real) { Err(format!("A workspace has a folder with the name “{}”. Choose another name.", file_name(real))) } else { Ok(()) }
    }

    fn entry(&self, shown: &Path, real: &Path, kind: fs::FileType) -> Entry {
        // Links that lead out of the folder can't be opened, so they are listed as unsupported.
        let kind = if kind.is_symlink() {
            fs::canonicalize(real).ok().filter(|t| t.starts_with(&self.real)).and_then(|t| fs::metadata(t).ok()).map(|m| m.file_type())
        } else {
            Some(kind)
        };
        let kind = match kind {
            Some(k) if k.is_dir() => "folder",
            Some(k) if k.is_file() => files::kind_of(shown).unwrap_or("other"),
            _ => "other",
        };
        Entry { path: text(shown), name: file_name(shown), kind }
    }

    fn entry_at(&self, shown: &Path, real: &Path) -> Reply<Entry> {
        let meta = fs::symlink_metadata(real).map_err(|e| explain(e, &file_name(shown)))?;
        Ok(self.entry(shown, real, meta.file_type()))
    }

    fn list(&self, path: &Path) -> Reply<Vec<Entry>> {
        let (shown, real) = self.dir(path)?;
        // Watch before reading, so a change in between is reported rather than missed.
        let new = self.listed.lock().unwrap().insert(shown.clone(), real.clone()).is_none();
        if self.watch_each {
            if let Some(w) = self.watcher.lock().unwrap().as_mut() {
                if let (Err(e), true) = (w.watcher().watch(&real, RecursiveMode::NonRecursive), new) {
                    eprintln!("Could not watch {}: {e}", real.display());
                }
            }
        }
        let read = fs::read_dir(&real).map_err(|e| explain(e, &file_name(&shown)))?;
        let others = if real == self.real { spaces::taken(&real, &self.others) } else { HashSet::new() };
        Ok(read
            .filter_map(|e| {
                let e = e.ok()?;
                // A name that isn't Unicode can't make the round trip through the page.
                let name = e.file_name().into_string().ok()?;
                (!is_noise(&name) && !others.contains(&name)).then(|| Some(self.entry(&shown.join(&name), &e.path(), e.file_type().ok()?)))?
            })
            .collect())
    }

    fn create(&self, parent: &Path, name: &str, folder: bool) -> Reply<Entry> {
        check_name(name)?;
        let (shown, real) = self.dir(parent)?;
        let (shown, real) = (shown.join(name), real.join(name));
        self.check_free(&real)?;
        if folder {
            fs::create_dir(&real)
        } else if files::kind_of(&real).is_some() {
            fs::OpenOptions::new().write(true).create_new(true).open(&real).map(|_| ())
        } else {
            return Err("End the name in .board, .md or .html.".into());
        }
        .map_err(|e| if e.kind() == ErrorKind::NotFound { "That folder no longer exists.".into() } else { explain(e, name) })?;
        self.entry_at(&shown, &real)
    }

    /// Makes a document without ever replacing one: a name that is taken gets a number.
    fn add(&self, parent: &Path, name: &str, kind: &str, data: &[u8]) -> Reply<Entry> {
        let (shown, real) = self.dir(parent)?;
        let stem = Path::new(name).file_stem().filter(|_| files::kind_of(Path::new(name)) == Some(kind)).and_then(|s| s.to_str()).unwrap_or(name);
        let stem = if check_name(stem).is_ok() { stem } else { "Untitled" };
        let ext = files::extensions(kind)[0];
        let mut n = 1;
        loop {
            let name = if n == 1 { format!("{stem}.{ext}") } else { format!("{stem} {n}.{ext}") };
            let target = real.join(&name);
            match fs::OpenOptions::new().write(true).create_new(true).open(&target) {
                Err(e) if e.kind() == ErrorKind::AlreadyExists => n += 1,
                Err(e) => return Err(explain(e, &name)),
                Ok(mut file) => {
                    if let Err(e) = file.write_all(data).and_then(|_| file.sync_all()) {
                        let _ = fs::remove_file(&target);
                        return Err(files::explain(&e));
                    }
                    return self.entry_at(&shown.join(&name), &target);
                }
            }
        }
    }

    /// Returns the previous path along with the renamed entry.
    fn rename(&self, path: &Path, name: &str) -> Reply<(PathBuf, Entry)> {
        check_name(name)?;
        let (shown, real) = self.item(path)?;
        // An open tab keeps its editor, so a document can't become another kind of document.
        let is_dir = fs::metadata(&real).is_ok_and(|m| m.is_dir());
        if let Some(kind) = files::kind_of(&real).filter(|k| !is_dir && files::kind_of(Path::new(name)) != Some(k)) {
            return Err(format!("Keep the .{} ending.", files::extensions(kind).join(" or .")));
        }
        let (to, target) = (shown.with_file_name(name), real.with_file_name(name));
        if to != shown {
            self.check_free(&target)?;
            relocate(&real, &target)?;
            self.forget(&shown);
        }
        Ok((shown, self.entry_at(&to, &target)?))
    }

    #[cfg(test)]
    fn move_to(&self, path: &Path, parent: &Path) -> Reply<(PathBuf, Entry)> {
        self.move_into(path, self, parent)
    }

    /// `other` is the folder `parent` is in, which can be on another disk.
    fn move_into(&self, path: &Path, other: &Folder, parent: &Path) -> Reply<(PathBuf, Entry)> {
        let (shown, real) = self.item(path)?;
        let (dir, target) = other.dir(parent)?;
        if target.starts_with(&real) {
            return Err("A folder can’t be moved into itself.".into());
        }
        let name = real.file_name().ok_or(OUTSIDE)?;
        // Already there, possibly reached through a link.
        if real.parent() == Some(&target) {
            return Ok((shown.clone(), self.entry_at(&shown, &real)?));
        }
        let (to, new) = (dir.join(name), target.join(name));
        other.check_free(&new)?;
        match (rename_new(&real, &new), real.parent()) {
            (Ok(()), _) => {}
            (Err(e), Some(from)) if e.kind() == ErrorKind::CrossesDevices => library::move_some(from, &target, Some(&[(name.into(), name.into())]), || Ok(()))?,
            _ => relocate(&real, &new)?,
        }
        self.forget(&shown);
        Ok((shown, other.entry_at(&to, &new)?))
    }

    fn forget(&self, shown: &Path) {
        self.listed.lock().unwrap().retain(|p, _| !p.starts_with(shown));
    }

    fn trash(&self, path: &Path) -> Reply<PathBuf> {
        let (shown, real) = self.item(path)?;
        to_trash(&real)?;
        self.forget(&shown);
        Ok(shown)
    }
}

impl AppState {
    /// Lets open documents keep saving after their file moved, and only to the new place.
    pub fn follow(&self, from: &Path, to: Option<&Path>) {
        let mut approved = self.approved.lock().unwrap();
        let moved: Vec<PathBuf> = approved.iter().filter(|p| p.starts_with(from)).cloned().collect();
        for old in moved {
            approved.remove(&old);
            if let (Some(to), Ok(inner)) = (to, old.strip_prefix(from)) {
                // Joining an empty path would add a trailing slash.
                approved.insert(if inner.as_os_str().is_empty() { to.to_path_buf() } else { to.join(inner) });
            }
        }
    }
}

fn current(app: &AppHandle) -> Reply<Arc<Folder>> {
    app.state::<Workspaces>().0.lock().unwrap().clone().ok_or_else(|| "Your library is not available.".into())
}

/// The folder outside the library that a path is in, if the list has one. Its mark is looked at each time, because the
/// folder may be gone or another one may have taken its place.
fn outside(open: &mut HashMap<PathBuf, Arc<Folder>>, places: &[(String, PathBuf)], path: &Path, start: impl Fn(&Path) -> Reply<Folder>) -> Option<Reply<Arc<Folder>>> {
    open.retain(|p, _| places.iter().any(|(_, place)| place == p));
    let (mark, place) = places.iter().find(|(_, place)| path.starts_with(place))?;
    if !spaces::marked(place, mark) {
        open.remove(place);
        return Some(Err(format!("{} can’t be found.", place.display())));
    }
    if let Some(known) = open.get(place) {
        return Some(Ok(known.clone()));
    }
    Some(start(place).map(|f| open.entry(place.clone()).or_insert(Arc::new(f)).clone()))
}

/// The folder that a path of the page may be in. Whether it is, the folder itself decides.
fn around(app: &AppHandle, path: &Path) -> Reply<Arc<Folder>> {
    let library = current(app);
    if library.as_ref().is_ok_and(|l| path.starts_with(&l.shown) || path.starts_with(&l.real)) {
        return library;
    }
    let places = app.state::<Outside>().lock().unwrap().clone();
    let state = app.state::<Workspaces>();
    let mut open = state.1.lock().unwrap();
    outside(&mut open, &places, path, |place| start(app, place)).unwrap_or(library)
}

fn start(app: &AppHandle, path: &Path) -> Reply<Folder> {
    let handle = app.clone();
    Folder::open(path, WATCH_EACH, app.state::<Known>().inner().clone(), move |dirs| { let _ = handle.emit_to("main", "workspace-change", dirs); })
}

pub fn open(app: &AppHandle, path: &Path, is_default: bool) -> Reply<Workspace> {
    let folder = start(app, path)?;
    let info = Workspace { is_default, ..folder.info() };
    *app.state::<Workspaces>().0.lock().unwrap() = Some(Arc::new(folder));
    Ok(info)
}

/// Saves a document that has no file yet, in `into` or else directly in the library. None when that is not possible, so
/// the user can be asked for a place.
pub fn keep(app: &AppHandle, into: Option<&Path>, name: &str, kind: &str, data: &[u8]) -> Option<PathBuf> {
    let folder = into.map_or_else(|| current(app), |path| around(app, path)).ok()?;
    let entry = folder.add(into.unwrap_or(&folder.shown), name, kind, data).map_err(|e| eprintln!("Could not save “{name}” in the library: {e}")).ok()?;
    Some(entry.path.into())
}

/// Opens the library.
#[tauri::command]
pub async fn library(app: AppHandle) -> Reply<Workspace> {
    let (path, is_default) = library::place(&app).inspect_err(|_| *app.state::<Workspaces>().0.lock().unwrap() = None)?;
    // The same spelling as file dialogs and saving use, so a document is never open twice.
    open(&app, &files::resolve(&path), is_default)
}

#[tauri::command]
pub async fn list_dir(app: AppHandle, path: PathBuf) -> Reply<Vec<Entry>> {
    around(&app, &path)?.list(&path)
}

#[tauri::command]
pub async fn create_entry(app: AppHandle, parent: PathBuf, name: String, folder: bool) -> Reply<Entry> {
    around(&app, &parent)?.create(&parent, &name, folder)
}

#[tauri::command]
pub async fn create_document(app: AppHandle, parent: PathBuf, name: String, kind: String, content: String) -> Reply<Entry> {
    around(&app, &parent)?.add(&parent, &name, &kind, content.as_bytes())
}

#[tauri::command]
pub async fn rename_entry(app: AppHandle, state: State<'_, AppState>, path: PathBuf, name: String) -> Reply<Entry> {
    let (old, entry) = around(&app, &path)?.rename(&path, &name)?;
    state.follow(&old, Some(Path::new(&entry.path)));
    Ok(entry)
}

#[tauri::command]
pub async fn move_entry(app: AppHandle, state: State<'_, AppState>, path: PathBuf, new_parent: PathBuf) -> Reply<Entry> {
    let (old, entry) = around(&app, &path)?.move_into(&path, &*around(&app, &new_parent)?, &new_parent)?;
    state.follow(&old, Some(Path::new(&entry.path)));
    Ok(entry)
}

#[tauri::command]
pub async fn trash_entry(app: AppHandle, state: State<'_, AppState>, path: PathBuf) -> Reply<()> {
    let old = around(&app, &path)?.trash(&path)?;
    state.follow(&old, None);
    Ok(())
}

#[tauri::command]
pub async fn confirm_trash(app: AppHandle, window: WebviewWindow, name: String, unsaved: bool) -> Reply<bool> {
    let detail = if unsaved { "It has unsaved changes. They stay open in a tab, so you can save them somewhere else." } else { "You can restore it from the trash." };
    Ok(app.dialog().message(detail).title(format!("Move “{name}” to the trash?")).kind(MessageDialogKind::Warning).parent(&window)
        .buttons(MessageDialogButtons::OkCancelCustom("Move to Trash".into(), "Cancel".into())).blocking_show())
}

#[tauri::command]
pub async fn open_entry(app: AppHandle, state: State<'_, AppState>, path: PathBuf) -> Reply<OpenedFile> {
    let (shown, _) = around(&app, &path)?.resolve(&path)?;
    let doc = files::read_document(&shown)?;
    state.approve(&shown);
    Ok(doc)
}

/// The bytes of a file dragged from the sidebar, which counts as dropping it on the window.
#[tauri::command]
pub async fn read_entry(app: AppHandle, state: State<'_, AppState>, path: PathBuf) -> Reply<Response> {
    let (shown, real) = around(&app, &path)?.resolve(&path)?;
    let bytes = fs::read(real).map_err(|e| explain(e, &file_name(&shown)))?;
    state.approve(&shown);
    Ok(Response::new(bytes))
}

#[tauri::command]
pub async fn reveal_entry(app: AppHandle, path: PathBuf) -> Reply<()> {
    let (_, real) = around(&app, &path)?.locate(&path)?;
    app.opener().reveal_item_in_dir(real).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc::{channel, Receiver};

    fn setup(watch_each: bool) -> (tempfile::TempDir, Folder, Receiver<Vec<String>>) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("work");
        fs::create_dir_all(root.join("docs/deep")).unwrap();
        fs::write(root.join("docs/note.md"), "# Note").unwrap();
        fs::write(root.join("a.board"), "").unwrap();
        fs::write(tmp.path().join("secret.md"), "secret").unwrap();
        let (tx, rx) = channel();
        let folder = Folder::open(&root, watch_each, Known::default(), move |dirs| { let _ = tx.send(dirs); }).unwrap();
        (tmp, folder, rx)
    }
    fn names(f: &Folder, dir: &str) -> Vec<(String, &'static str)> {
        let mut all: Vec<_> = f.list(&f.shown.join(dir)).unwrap().into_iter().map(|e| (e.name, e.kind)).collect();
        all.sort();
        all
    }

    #[test]
    fn lists_one_folder_without_noise() {
        let (_tmp, f, _rx) = setup(false);
        for d in [".git", "node_modules"] {
            fs::create_dir(f.shown.join(d)).unwrap();
        }
        fs::write(f.shown.join(".hidden.md"), "").unwrap();
        fs::write(f.shown.join("photo.png"), "").unwrap();
        fs::write(f.shown.join("Page.HTM"), "").unwrap();
        let expect = [("Page.HTM", "html"), ("a.board", "canvas"), ("docs", "folder"), ("photo.png", "other")];
        assert_eq!(names(&f, ""), expect.map(|(n, k)| (n.to_string(), k)));
        let note = &f.list(&f.shown.join("docs")).unwrap().into_iter().find(|e| e.kind == "markdown").unwrap();
        assert_eq!(Path::new(&note.path), f.shown.join("docs/note.md"));
        assert!(f.list(&f.shown.join("a.board")).is_err());
    }

    #[test]
    fn folders_of_other_workspaces_are_not_part_of_the_library() {
        let (_tmp, f, _rx) = setup(false);
        let team = spaces::make(&f.real, "Team", "a").unwrap();
        *f.others.lock().unwrap() = vec![("a".into(), team)];
        fs::write(f.shown.join("Team/x.md"), "x").unwrap();
        // Only directly in the library: a folder of that name elsewhere is an ordinary one.
        fs::create_dir(f.shown.join("docs/Team")).unwrap();
        assert_eq!(names(&f, "").iter().map(|n| n.0.as_str()).collect::<Vec<_>>(), ["a.board", "docs"]);
        assert!(names(&f, "docs").contains(&("Team".into(), "folder")));
        // It is a place for files like any other, also for paths that are named in full.
        assert_eq!(names(&f, "Team"), [("x.md".into(), "markdown")]);
        assert!(f.move_to(&f.shown.join("a.board"), &f.shown.join("Team")).is_ok() && f.rename(&f.shown.join("Team/x.md"), "y.md").is_ok());
        assert_eq!(f.add(&f.shown.join("Team"), "y", "markdown", b"").unwrap().name, "y 2.md");
        // But not something to rename, move or put in the trash here, and what is in the way is named.
        let team = f.shown.join("Team");
        for refused in [f.rename(&team, "Crew").map(drop), f.move_to(&team, &f.shown.join("docs")).map(drop), f.trash(&team).map(drop)] {
            assert!(refused.unwrap_err().contains("the folder of a workspace"));
        }
        fs::rename(f.shown.join("docs/Team"), f.shown.join("docs/team")).unwrap();
        for refused in [f.create(&f.shown, "TEAM", true).map(drop), f.rename(&f.shown.join("docs"), "team").map(drop), f.move_to(&f.shown.join("docs/team"), &f.shown).map(drop)] {
            assert!(refused.unwrap_err().contains("A workspace has a folder with the name"));
        }
        assert!(team.is_dir() && f.shown.join("docs/team").is_dir());
    }

    #[test]
    fn rejects_paths_outside_the_folder() {
        let (tmp, f, _rx) = setup(false);
        for path in [tmp.path().to_path_buf(), tmp.path().join("secret.md"), f.shown.join("../secret.md"), f.shown.join("docs/../../secret.md"), tmp.path().join("work-other"), PathBuf::from("docs"), PathBuf::from("/")] {
            assert!(f.list(&path).is_err() && f.resolve(&path).is_err() && f.item(&path).is_err(), "{path:?}");
            assert!(f.create(&path, "x.md", false).is_err() && f.move_to(&f.shown.join("a.board"), &path).is_err(), "{path:?}");
            assert!(f.rename(&path, "x.md").is_err() && f.trash(&path).is_err(), "{path:?}");
        }
        // The folder itself is not an item in it.
        assert!(f.rename(&f.shown, "x").is_err() && f.trash(&f.shown).is_err() && f.move_to(&f.shown, &f.shown.join("docs")).is_err());
        assert_eq!(fs::read_to_string(tmp.path().join("secret.md")).unwrap(), "secret");
        // The resolved form of a path inside the folder is the same place.
        assert_eq!(f.locate(&f.real.join("docs")).unwrap().0, f.shown.join("docs"));
    }

    #[test]
    fn folders_outside_the_library_are_only_those_of_the_list() {
        let (tmp, f, _rx) = setup(false);
        let root = files::resolve(tmp.path());
        let garden = root.join("Garden");
        for dir in ["Garden/deep", "Garden 2", "Gardener"] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("x.md"), "x").unwrap();
        }
        spaces::put_mark(&garden, "g").unwrap();
        let places = vec![("g".to_string(), garden.clone())];
        let mut open = HashMap::new();
        let mut find = |places: &[(String, PathBuf)], path: &Path| outside(&mut open, places, path, |p| Folder::open(p, false, Known::default(), |_| {}));
        let g = find(&places, &garden.join("deep")).unwrap().unwrap();
        assert_eq!(names(&g, "deep"), [("x.md".into(), "markdown")]);
        // Beside it, with a name that starts the same, or up and out again.
        for path in ["Garden 2/x.md", "Gardener", "secret.md", ""] {
            assert!(find(&places, &root.join(path)).is_none(), "{path}");
        }
        for path in ["../secret.md", "deep/../../Gardener/x.md", "deep/../../secret.md"] {
            assert!(g.resolve(&garden.join(path)).is_err() && g.create(&garden.join(path), "y.md", false).is_err() && g.trash(&garden.join(path)).is_err(), "{path}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(root.join("Gardener"), garden.join("way out")).unwrap();
            assert!(g.list(&garden.join("way out")).is_err() && g.resolve(&garden.join("way out/x.md")).is_err() && g.move_into(&garden.join("deep/x.md"), &g, &garden.join("way out")).is_err());
        }
        assert!(g.trash(&garden).is_err() && g.rename(&garden, "Beds").is_err(), "the folder itself is not an item");

        // From one workspace to another, and back.
        let (_, there) = f.move_into(&f.shown.join("docs"), &g, &garden).unwrap();
        assert_eq!((Path::new(&there.path), f.shown.join("docs").exists()), (garden.join("docs").as_path(), false));
        g.move_into(&garden.join("docs"), &f, &f.shown).unwrap();
        assert!(f.shown.join("docs/note.md").exists());

        // Taken off the list, it is out of reach at once.
        assert!(find(&[], &garden).is_none());
        assert!(find(&places, &garden).unwrap().is_ok());
        // Another folder in its place is not it.
        fs::rename(&garden, root.join("Moved")).unwrap();
        fs::create_dir(&garden).unwrap();
        fs::write(garden.join("private.md"), "p").unwrap();
        assert!(find(&places, &garden.join("private.md")).unwrap().is_err());
    }

    #[cfg(unix)]
    #[test]
    fn links_cannot_lead_out() {
        use std::os::unix::fs::symlink;
        let (tmp, f, _rx) = setup(false);
        fs::create_dir(tmp.path().join("out")).unwrap();
        fs::write(tmp.path().join("out/x.md"), "x").unwrap();
        symlink(tmp.path().join("out"), f.shown.join("escape")).unwrap();
        symlink(tmp.path().join("secret.md"), f.shown.join("leak.md")).unwrap();
        symlink("docs", f.shown.join("inside")).unwrap();
        symlink("gone.md", f.shown.join("broken.md")).unwrap();
        let all = names(&f, "");
        for (name, kind) in [("escape", "other"), ("leak.md", "other"), ("broken.md", "other"), ("inside", "folder")] {
            assert!(all.contains(&(name.into(), kind)), "{name}: {all:?}");
        }
        for path in ["escape", "escape/x.md", "leak.md", "broken.md"] {
            assert!(f.resolve(&f.shown.join(path)).is_err(), "{path}");
        }
        assert!(f.create(&f.shown.join("escape"), "y.md", false).is_err());
        assert!(f.move_to(&f.shown.join("a.board"), &f.shown.join("escape")).is_err());
        assert!(f.item(&f.shown.join("escape/x.md")).is_err());
        // Renaming a link changes the link, not what it points to.
        f.rename(&f.shown.join("leak.md"), "still.md").unwrap();
        assert!(tmp.path().join("secret.md").exists() && f.shown.join("still.md").is_symlink());
        // A folder can't be moved into itself through a link either.
        assert!(f.move_to(&f.shown.join("docs"), &f.shown.join("inside")).is_err());
        assert_eq!(names(&f, "inside"), names(&f, "docs"));
    }

    #[test]
    fn rejects_bad_names() {
        let (_tmp, f, _rx) = setup(false);
        for name in ["", " ", ".", "..", "../x.md", "a/b.md", "a\\b.md", "c:d.md", ".hidden.md", "x.md.", "x.md ", " x.md", "CON", "con.md", "nul.board", "Com1.md", "LPT9.html", "COM¹.md", "a\0.md", "a\n.md", "node_modules"] {
            assert!(f.create(&f.shown, name, true).is_err(), "folder {name:?}");
            assert!(f.create(&f.shown, name, false).is_err(), "file {name:?}");
            assert!(f.rename(&f.shown.join("a.board"), name).is_err(), "rename {name:?}");
        }
        assert!(f.create(&f.shown, "run.sh", false).is_err());
        for name in ["Console.md", "com10.md", "naïve café.md", "日本語.md", "v1.2 notes.md", "com.md"] {
            assert_eq!(f.create(&f.shown, name, false).unwrap().name, name);
        }
    }

    #[test]
    fn never_overwrites() {
        let (_tmp, f, _rx) = setup(false);
        let (one, two) = (f.shown.join("one.md"), f.shown.join("two.md"));
        fs::write(&one, "1").unwrap();
        fs::write(&two, "2").unwrap();
        fs::write(f.shown.join("note.md"), "top").unwrap();
        fs::create_dir(f.shown.join("deep")).unwrap();
        assert!(f.create(&f.shown, "one.md", false).unwrap_err().contains("already exists"));
        assert!(f.create(&f.shown, "docs", true).unwrap_err().contains("already exists"));
        assert!(f.rename(&one, "two.md").unwrap_err().contains("already exists"));
        assert!(f.move_to(&f.shown.join("note.md"), &f.shown.join("docs")).unwrap_err().contains("already exists"));
        // An empty folder is something plain rename would silently replace.
        assert!(f.move_to(&f.shown.join("deep"), &f.shown.join("docs")).unwrap_err().contains("already exists"));
        assert_eq!((fs::read_to_string(&one).unwrap(), fs::read_to_string(&two).unwrap()), ("1".into(), "2".into()));
        assert_eq!(fs::read_to_string(f.shown.join("docs/note.md")).unwrap(), "# Note");
    }

    #[test]
    fn new_documents_take_a_free_name() {
        let (_tmp, f, _rx) = setup(false);
        let add = |dir: &str, name: &str, kind: &str, data: &str| f.add(&f.shown.join(dir), name, kind, data.as_bytes()).map(|e| e.name);
        assert_eq!(add("", "Untitled note", "markdown", "one").unwrap(), "Untitled note.md");
        assert_eq!(add("", "Untitled note", "markdown", "two").unwrap(), "Untitled note 2.md");
        assert_eq!(fs::read_to_string(f.shown.join("Untitled note.md")).unwrap(), "one");
        // The ending is not doubled, but a dot in a name is no ending.
        assert_eq!(add("docs", "note.md", "markdown", "").unwrap(), "note 2.md");
        assert_eq!(add("docs", "v1.2", "canvas", "").unwrap(), "v1.2.board");
        assert_eq!(add("", "a/b", "html", "").unwrap(), "Untitled.html");
        assert!(add("..", "x", "markdown", "").is_err() && add("gone", "x", "markdown", "").is_err());
    }

    #[test]
    fn renames_case_only_and_keeps_the_kind() {
        let (_tmp, f, _rx) = setup(false);
        let (old, entry) = f.rename(&f.shown.join("a.board"), "A.board").unwrap();
        assert_eq!((old, entry.name.as_str()), (f.shown.join("a.board"), "A.board"));
        f.rename(&f.shown.join("docs"), "Docs").unwrap();
        assert_eq!(names(&f, "").iter().map(|n| n.0.as_str()).collect::<Vec<_>>(), ["A.board", "Docs"]);
        // Another file in different case is still another file.
        fs::write(f.shown.join("b.board"), "b").unwrap();
        if f.shown.join("B.BOARD").exists() {
            assert!(f.rename(&f.shown.join("A.board"), "B.board").is_err());
            assert_eq!(fs::read_to_string(f.shown.join("b.board")).unwrap(), "b");
        }
        assert!(f.rename(&f.shown.join("A.board"), "A.md").unwrap_err().contains(".board"));
        assert!(f.rename(&f.shown.join("A.board"), "A").is_err());
        assert_eq!(f.rename(&f.shown.join("Docs/note.md"), "note.markdown").unwrap().1.kind, "markdown");
        assert_eq!(f.rename(&f.shown.join("Docs"), "v2.md").unwrap().1.kind, "folder");
        assert_eq!(f.rename(&f.shown.join("v2.md"), "plain").unwrap().1.kind, "folder");
    }

    #[test]
    fn moves_between_folders_but_not_into_itself() {
        let (_tmp, f, _rx) = setup(false);
        let (old, entry) = f.move_to(&f.shown.join("a.board"), &f.shown.join("docs/deep")).unwrap();
        assert_eq!((old, PathBuf::from(entry.path)), (f.shown.join("a.board"), f.shown.join("docs/deep/a.board")));
        for to in ["docs", "docs/deep"] {
            assert!(f.move_to(&f.shown.join("docs"), &f.shown.join(to)).unwrap_err().contains("into itself"));
        }
        // Moving to where it already is changes nothing.
        assert_eq!(f.move_to(&f.shown.join("docs/note.md"), &f.shown.join("docs")).unwrap().1.name, "note.md");
        assert!(f.move_to(&f.shown.join("gone.md"), &f.shown.join("docs")).unwrap_err().contains("no longer exists"));
    }

    #[test]
    fn approval_follows_a_move_and_ends_in_the_trash() {
        let state = AppState::default();
        let p = |s: &str| PathBuf::from(s);
        for path in ["/w/docs/a.md", "/w/docs/deep/b.md", "/w/docs2/c.md"] {
            state.approve(&p(path));
        }
        state.follow(&p("/w/docs"), Some(&p("/w/new")));
        state.follow(&p("/w/docs2/c.md"), Some(&p("/w/d.md")));
        let all = || { let mut v: Vec<_> = state.approved.lock().unwrap().iter().map(|p| text(p)).collect(); v.sort(); v };
        assert_eq!(all(), ["/w/d.md", "/w/new/a.md", "/w/new/deep/b.md"]);
        state.follow(&p("/w/new"), None);
        assert_eq!(all(), ["/w/d.md"]);
    }

    /// Waits until `dir` is reported, and returns everything reported until then.
    fn wait_for(rx: &Receiver<Vec<String>>, dir: &Path) -> Vec<String> {
        let mut seen = vec![];
        while !seen.contains(&text(dir)) {
            seen.extend(rx.recv_timeout(Duration::from_secs(10)).unwrap_or_else(|_| panic!("no change reported for {dir:?}, saw {seen:?}")));
        }
        seen
    }

    #[test]
    fn reports_changes_in_listed_folders_only() {
        // `true` is how Linux watches.
        for watch_each in [false, true] {
            let (_tmp, f, rx) = setup(watch_each);
            f.list(&f.shown).unwrap();
            // Let events from creating the folder pass.
            std::thread::sleep(Duration::from_millis(900));
            while rx.try_recv().is_ok() {}

            fs::write(f.shown.join("docs/deep/x.md"), "").unwrap();
            fs::write(f.shown.join(".DS_Store"), "").unwrap();
            assert!(rx.recv_timeout(Duration::from_millis(900)).is_err(), "unlisted folders and hidden files are quiet");

            f.list(&f.shown.join("docs/deep")).unwrap();
            for i in 0..200 {
                fs::write(f.shown.join(format!("docs/deep/{i}.md")), "").unwrap();
            }
            let seen = wait_for(&rx, &f.shown.join("docs/deep"));
            assert!(seen.len() < 10, "200 files arrive as a few reports: {}", seen.len());
            fs::rename(f.shown.join("a.board"), f.shown.join("b.board")).unwrap();
            wait_for(&rx, &f.shown);
        }
    }

    #[test]
    fn lists_a_large_folder_quickly() {
        let (_tmp, f, _rx) = setup(false);
        for i in 0..5000 {
            fs::write(f.shown.join(format!("docs/{i}.md")), "").unwrap();
        }
        let start = std::time::Instant::now();
        assert_eq!(f.list(&f.shown.join("docs")).unwrap().len(), 5002);
        assert!(start.elapsed() < Duration::from_secs(5), "{:?}", start.elapsed());
    }

    /// Uses the real trash, so it only runs when asked for, on a folder of your choice.
    /// `WHITEPAPER_TRASH_DIR=/Volumes/scratch cargo test trashes -- --ignored`
    #[test]
    #[ignore]
    fn trashes_instead_of_deleting() {
        let base = std::env::var("WHITEPAPER_TRASH_DIR").expect("set WHITEPAPER_TRASH_DIR");
        let root = tempfile::tempdir_in(base).unwrap();
        fs::create_dir(root.path().join("docs")).unwrap();
        fs::write(root.path().join("docs/trashed-note.md"), "keep me").unwrap();
        let f = Folder::open(root.path(), false, Known::default(), |_| {}).unwrap();
        assert_eq!(f.trash(&root.path().join("docs/trashed-note.md")).unwrap(), root.path().join("docs/trashed-note.md"));
        assert!(!root.path().join("docs/trashed-note.md").exists() && root.path().join("docs").exists());
        assert!(f.trash(&root.path().join("docs/trashed-note.md")).is_err());
    }
}
