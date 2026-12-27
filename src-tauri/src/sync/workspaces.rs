//! What can be done with workspaces: made, renamed, kept here, turned from a local one into one of the cloud and back,
//! and removed. The list the sidebar shows comes from here too.
//!
//! A folder keeps its mark whatever its workspace becomes. Which kind it is only depends on the list that has the mark:
//! `workspaces.json` for local ones, `sync.json` for those of the cloud. Changing the kind is one entry more in one list
//! and then one less in the other. `settle` finishes what was interrupted in between, before anything is synced.

use super::*;
use crate::spaces::{self, Asked, Local, Moving, MINE};
use crate::workspace::rename_new;
use crate::{ask, AppState};
use engine::{First, Measure};

/// A row of the list. `SpaceInfo` of `src/shared/api.ts`.
#[derive(Serialize, Clone, Debug, PartialEq, Default)]
pub struct Space {
    /// `mine`, the mark of its folder, or the id in the cloud while it has none here.
    pub(super) id: String,
    pub(super) name: String,
    pub(super) kind: &'static str,
    pub(super) folder: Option<PathBuf>,
    /// The id in the cloud.
    pub(super) cloud: Option<String>,
    pub(super) role: Option<String>,
    /// In the cloud and not on this computer.
    pub(super) away: bool,
    /// Its account is not signed in, so it is not synced.
    pub(super) out: bool,
    /// The folder is not where it was any more.
    pub(super) gone: bool,
    /// Where the folder of a local one is, or was last. None for the library.
    pub(super) place: Option<PathBuf>,
    /// The person chose that folder, outside the library.
    pub(super) outside: bool,
    pub(super) state: Option<&'static str>,
    pub(super) copies: usize,
    pub(super) moving: Option<First>,
    /// Where the folder is in the library.
    #[serde(skip)]
    path: String,
}

#[derive(Serialize, Debug, PartialEq, Clone)]
pub struct Moved {
    pub(super) from: PathBuf,
    pub(super) to: PathBuf,
}

#[derive(Serialize, Debug, PartialEq)]
pub struct Made {
    pub(super) id: String,
    /// What went from “My workspace” into a folder of its own.
    pub(super) moved: Vec<Moved>,
}

/// What is needed to go on syncing a folder after all.
struct LetGo {
    account: String,
    id: String,
    chosen: Chosen,
    folder: Option<Folder>,
}

pub(super) const GONE: &str = "Its folder can’t be found.";
const OFFLINE: &str = "The cloud can’t be reached. Nothing was changed, so try again when you are connected.";
pub(super) const UNKNOWN: &str = "There is no such workspace.";

/// Why the cloud did not make or rename a workspace, in our words.
fn refusal(e: Failure) -> String {
    match e {
        Failure::Offline => OFFLINE.into(),
        Failure::SignedOut => "Your sign-in has ended. Sign in again first.".into(),
        Failure::Refused { code, message, .. } => match code.as_str() {
            "YOU_HAVE_REACHED_THE_MAXIMUM_NUMBER_OF_ORGANIZATIONS" => "You have as many workspaces as an account can have.".into(),
            "BAD_NAME" => "The cloud can’t use this name. Use at most 80 characters and no slashes.".into(),
            _ => format!("The cloud refused it. {message}"),
        },
    }
}

/// How a synced folder stands.
fn standing(folder: &Folder, trouble: bool, offline: bool) -> (Option<&'static str>, usize, Option<First>) {
    let copies = folder.root.as_ref().map_or(0, |root| folder.conflicts.iter().filter(|c| spaces::at(root, &c.path).exists()).count());
    let state = if trouble || folder.root.is_none() { Some("error") } else if offline { Some("offline") } else if copies > 0 { Some("look") } else { None };
    (state, copies, folder.first.clone().filter(|f| f.of > 0 && !matches!(state, Some("error" | "offline"))))
}

impl Core {
    // ---- The list

    /// Works out the list and says where folders are now.
    fn rows(&self, store: &mut Store) -> Vec<Space> {
        let library = (self.host.library)().ok();
        let find = |path: &mut String, mark: &str| {
            let library = library.as_ref()?;
            let before = path.clone();
            let now = spaces::locate(library, path, mark)?;
            if !before.is_empty() && before != *path {
                (self.host.moved)(&spaces::at(library, &before), Some(&now));
            }
            Some(now)
        };
        let mut all = vec![Space { id: MINE.into(), name: store.book.name().into(), kind: "local", folder: library.clone(), ..Space::default() }];
        for l in &mut store.book.local {
            let (folder, outside) = if l.at.is_some() { (l.find(None), true) } else { (find(&mut l.path, &l.mark), false) };
            let gone = (outside || library.is_some()) && folder.is_none();
            all.push(Space { id: l.mark.clone(), name: l.name.clone(), kind: "local", gone, folder, path: l.path.clone(), place: l.place(library.as_deref()), outside, ..Space::default() });
        }
        let (current, offline) = (store.saved.user.as_ref().map(|u| self.account(u)), store.state == Some("offline"));
        let mut cloud = vec![];
        for (key, account) in &mut store.saved.accounts {
            let own = current.as_ref() == Some(key);
            for (id, chosen) in account.folders.iter_mut().filter(|(_, c)| c.on) {
                let folder = find(&mut chosen.path, &chosen.mark);
                let about = account.workspaces.iter().find(|w| w.id == *id);
                let mut row = Space {
                    id: chosen.mark.clone(), name: about.map_or(chosen.path.clone(), |w| w.name.clone()), kind: "cloud", cloud: Some(id.clone()), role: about.map(|w| w.role.clone()),
                    out: !own, gone: library.is_some() && folder.is_none(), folder, path: chosen.path.clone(), ..Space::default()
                };
                if let Some(f) = store.folders.get_mut(id).filter(|_| own) {
                    // Only the library is out of reach, so nothing is wrong with the workspace.
                    f.root = row.folder.clone();
                    if row.folder.is_some() {
                        f.path = chosen.path.clone();
                    }
                    (row.state, row.copies, row.moving) = standing(f, store.troubled.contains(id), offline);
                }
                cloud.push(row);
            }
            if own {
                let away = account.workspaces.iter().filter(|w| !account.folders.get(&w.id).is_some_and(|c| c.on));
                cloud.extend(away.map(|w| Space { id: w.id.clone(), name: w.name.clone(), kind: "cloud", cloud: Some(w.id.clone()), role: Some(w.role.clone()), away: true, ..Space::default() }));
            }
        }
        cloud.sort_by_cached_key(|s| (s.name.to_lowercase(), s.away, s.id.clone()));
        all.extend(cloud);
        all
    }

    pub(super) fn show_rows(&self, store: &mut Store) {
        let before = store.book.clone();
        let all = self.rows(store);
        if store.book != before {
            store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        }
        self.put_rows(all);
    }

    fn put_rows(&self, all: Vec<Space>) {
        let mut shown = self.rows.lock().unwrap();
        let there = |outside: bool| all.iter().filter(move |s| s.id != MINE && s.outside == outside && s.folder.is_some());
        *self.host.known.lock().unwrap() = there(false).map(|s| (s.id.clone(), s.path.clone())).collect();
        *self.host.outside.lock().unwrap() = there(true).filter_map(|s| Some((s.id.clone(), s.folder.clone()?))).collect();
        if *shown != all {
            *shown = all;
            (self.host.spaces)(&shown);
        }
    }

    /// Changes the row of a workspace that is being synced.
    pub(super) fn row(&self, id: &str, change: impl FnOnce(&mut Space)) {
        let mut shown = self.rows.lock().unwrap();
        let Some(i) = shown.iter().position(|s| s.cloud.as_deref() == Some(id) && !s.away && !s.out) else { return };
        let before = shown[i].clone();
        change(&mut shown[i]);
        if shown[i] != before {
            (self.host.spaces)(&shown);
        }
    }

    pub(super) fn row_done(&self, id: &str, folder: &Folder, trouble: bool) {
        let (state, copies, moving) = standing(folder, trouble, false);
        self.row(id, |r| (r.state, r.copies, r.moving) = (state, copies, moving));
    }

    /// The list, with the folders where they are at this moment.
    pub(super) async fn list(&self) -> Vec<Space> {
        let _ = self.ready.subscribe().wait_for(|r| *r).await;
        if let Ok(mut store) = self.store.clone().try_lock_owned() {
            self.show_rows(&mut store);
        } else {
            // A sync is at work and has the store. Where the folders are can be seen without it.
            let library = (self.host.library)().ok();
            let mut all = self.rows.lock().unwrap().clone();
            for s in all.iter_mut().filter(|s| s.id != MINE && !s.away && (s.outside || library.is_some())) {
                s.folder = match &library {
                    _ if s.outside => s.place.clone().filter(|p| spaces::marked(p, &s.id)),
                    Some(library) => spaces::locate(library, &mut s.path, &s.id),
                    None => None,
                };
                s.gone = s.folder.is_none();
            }
            self.put_rows(all);
        }
        self.rows.lock().unwrap().clone()
    }

    /// Shows what became of the workspaces and lets the sync go on.
    pub(super) fn done(&self, mut store: OwnedMutexGuard<Store>) {
        self.publish(&mut store);
        drop(store);
        self.changed.store(true, SeqCst);
        self.again();
    }

    // ---- What was interrupted

    /// Ends what was interrupted when the app was, so that every folder belongs to one workspace again.
    pub(super) fn settle(&self, store: &mut Store) {
        self.shift_back(store);
        if store.book.moving.is_some() {
            if let Ok(library) = (self.host.library)() {
                self.arrive(store, &library, false).map(drop).unwrap_or_else(|e| eprintln!("The files of a new cloud workspace could not be moved: {e}"));
            }
        }
        let local = |mark: &str| store.book.local.iter().any(|l| l.mark == mark);
        let both: Vec<(String, String, String)> = store.saved.accounts.iter().flat_map(|(key, a)| a.folders.iter().filter(|(_, c)| c.on && local(&c.mark)).map(|(id, c)| (key.clone(), id.clone(), c.mark.clone()))).collect();
        for (account, id, mark) in both {
            if store.book.asked.remove(&mark).is_some() {
                // It was becoming one of the cloud, and all that was left is to take it off the local ones.
                store.book.local.retain(|l| l.mark != mark);
                store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
            } else {
                store.saved.accounts.get_mut(&account).into_iter().for_each(|a| drop(a.folders.remove(&id)));
                self.save(store).unwrap_or_else(|e| eprintln!("The state of the sync could not be stored: {e}"));
                self.forget(&mark);
            }
        }
    }

    /// Drops what the sync knew about a folder.
    fn forget(&self, mark: &str) {
        let _ = std::fs::remove_file(self.folder_file(mark));
    }

    // ---- Local ones

    pub(super) async fn create(&self, name: Option<&str>) -> Reply<String> {
        let mut store = self.take().await;
        let made = self.make_local(&mut store, name);
        self.done(store);
        made
    }

    fn make_local(&self, store: &mut Store, name: Option<&str>) -> Reply<String> {
        let name = name.map(spaces::label).transpose()?.unwrap_or_else(|| store.book.free_name());
        let (library, mark) = ((self.host.library)()?, spaces::new_mark()?);
        let path = spaces::make(&library, &name, &mark)?;
        store.book.local.push(Local { mark: mark.clone(), name, path: path.clone(), at: None });
        if let Err(e) = store.book.save(&self.host.data) {
            store.book.local.pop();
            spaces::discard(&library.join(path));
            return Err(e);
        }
        Ok(mark)
    }

    pub(super) async fn rename(&self, id: &str, name: &str) -> Reply<()> {
        let mut store = self.take().await;
        let done = self.name(&mut store, id, name).await;
        self.done(store);
        done
    }

    async fn name(&self, store: &mut Store, id: &str, name: &str) -> Reply<()> {
        let name = spaces::label(name)?;
        let before = store.book.clone();
        if id == MINE {
            store.book.mine = Some(name);
        } else if let Some(local) = store.book.local.iter_mut().find(|l| l.mark == id) {
            // A folder the person chose keeps the name they gave it.
            if let (Ok(library), None) = ((self.host.library)(), &local.at) {
                if let Some(old) = spaces::locate(&library, &mut local.path, id) {
                    spaces::rename_folder(&library, &mut local.path, &name);
                    (self.host.moved)(&old, Some(&spaces::at(&library, &local.path)));
                }
            }
            local.name = name;
        } else {
            let id = self.kept(store, id).map_or(id.to_owned(), |(_, id)| id);
            let (key, cloud) = self.session(store)?;
            let workspace = store.saved.accounts.get_mut(&key).and_then(|a| a.workspaces.iter_mut().find(|w| w.id == id)).ok_or(UNKNOWN)?;
            if workspace.role != "owner" {
                return Err(format!("Only an owner can rename “{}”.", workspace.name));
            }
            cloud.rename_workspace(&id, &name).await.map_err(refusal)?;
            workspace.name = name;
            return self.save(store);
        }
        // The folder has its new name already and is known by its mark, so only the name on the list can get lost.
        store.book.save(&self.host.data).inspect_err(|_| {
            store.book.mine = before.mine;
            before.local.into_iter().zip(&mut store.book.local).for_each(|(old, l)| l.name = old.name);
        })
    }

    // ---- From here to the cloud

    /// The account that is signed in, and the way to its workspaces.
    fn session(&self, store: &Store) -> Reply<(String, Client)> {
        let (Some(user), Some(token)) = (&store.saved.user, &store.token) else { return Err("Sign in first.".into()) };
        Ok((self.account(user), Client::new(self.server.as_ref().map_err(Clone::clone)?, token)?))
    }

    /// The account and the id in the cloud of a workspace that is kept here.
    fn kept(&self, store: &Store, mark: &str) -> Option<(String, String)> {
        store.saved.accounts.iter().find_map(|(key, a)| a.folders.iter().find(|(_, c)| c.on && c.mark == mark).map(|(id, _)| (key.clone(), id.clone())))
    }

    /// Makes a workspace in the cloud, or finds the one an earlier try has made without hearing the answer. `what` says
    /// what becomes one.
    async fn make_there(&self, store: &mut Store, what: &str, name: &str) -> Reply<Workspace> {
        let ((account, cloud), name) = (self.session(store)?, spaces::cloud_name(name));
        let known = store.book.asked.get(what).filter(|a| a.account == account && a.name == name).cloned();
        let earlier = match &known {
            Some(a) => cloud.workspace_made(&a.slug).await.map_err(refusal)?,
            None => None,
        };
        if let Some(workspace) = earlier {
            return Ok(workspace);
        }
        let slug = match known {
            Some(a) => a.slug,
            None => {
                let slug = spaces::new_mark()?;
                store.book.asked.insert(what.into(), Asked { account, name: name.clone(), slug: slug.clone() });
                store.book.save(&self.host.data)?;
                slug
            }
        };
        match cloud.make_workspace(&name, &slug).await {
            // The answer got lost, and it may have been made.
            Err(Failure::Offline) => cloud.workspace_made(&slug).await.ok().flatten().ok_or(OFFLINE.into()),
            r => r.map_err(refusal),
        }
    }

    /// Notes that a folder is that of a workspace in the cloud. From then on it is synced.
    fn adopt(&self, store: &mut Store, key: &str, workspace: Workspace, path: &str, mark: &str, what: &'static str) -> Reply<()> {
        let mut folder = Folder::begin(path, mark, what);
        // Written first and always, or what is left of an earlier workspace would be taken for the state of this one.
        folder.save(&self.folder_file(mark))?;
        let (id, account) = (workspace.id.clone(), store.saved.accounts.entry(key.into()).or_default());
        if !account.workspaces.iter().any(|w| w.id == id) {
            account.workspaces.push(workspace);
        }
        let before = account.folders.insert(id.clone(), Chosen { mark: mark.into(), on: true, path: path.into() });
        if let Err(e) = self.save(store) {
            let folders = &mut store.saved.accounts.entry(key.into()).or_default().folders;
            match before { Some(b) => drop(folders.insert(id, b)), None => drop(folders.remove(&id)) }
            return Err(e);
        }
        if store.saved.user.as_ref().is_some_and(|u| self.account(u) == key) {
            store.folders.insert(id, folder);
        }
        store.listed = None;
        Ok(())
    }

    pub(super) async fn make_cloud(&self, id: &str) -> Reply<Made> {
        let mut store = self.take().await;
        let made = self.to_cloud(&mut store, id).await;
        self.done(store);
        made
    }

    async fn to_cloud(&self, store: &mut Store, id: &str) -> Reply<Made> {
        let library = (self.host.library)()?;
        self.settle(store);
        if id == MINE {
            let (names, name) = (self.own(&library)?, store.book.name().to_owned());
            let workspace = self.make_there(store, MINE, &name).await?;
            let mark = spaces::new_mark()?;
            store.book.moving = Some(Moving { mark: mark.clone(), account: self.session(store)?.0, id: workspace.id, name: workspace.name, names });
            if let Err(e) = store.book.save(&self.host.data) {
                store.book.moving = None;
                return Err(e);
            }
            return self.arrive(store, &library, true).map(|moved| Made { id: mark, moved });
        }
        let i = store.book.local.iter().position(|l| l.mark == id).ok_or(UNKNOWN)?;
        store.book.local[i].find(Some(&library)).ok_or(GONE)?;
        let Local { name, at, .. } = store.book.local[i].clone();
        let workspace = self.make_there(store, id, &name).await?;
        // Synced folders are in the library.
        if at.is_some() {
            self.put(store, id, None, true)?;
        }
        let path = store.book.local[i].path.clone();
        self.unmark(store, &library, &spaces::at(&library, &path));
        let key = self.session(store)?.0;
        if let Err(e) = self.adopt(store, &key, workspace, &path, id, "up") {
            if let Some(at) = at {
                self.put(store, id, Some(&at), true).map(drop).unwrap_or_else(|e| eprintln!("A folder could not go back: {e}"));
            }
            return Err(e);
        }
        store.book.local.remove(i);
        store.book.asked.remove(id);
        // It is in both lists when this fails, which `settle` puts right.
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        Ok(Made { id: id.into(), moved: vec![] })
    }

    /// The folders of all workspaces but one.
    fn others(&self, library: &Path, but: &str) -> Vec<PathBuf> {
        self.host.known.lock().unwrap().iter().filter(|(mark, _)| mark != but).map(|(_, path)| spaces::at(library, path)).collect()
    }

    /// Folders in `root` that were workspaces once, or are copies of one, are synced like any other.
    fn unmark(&self, store: &Store, library: &Path, root: &Path) {
        let kept = store.saved.accounts.values().flat_map(|a| a.folders.values()).filter(|c| c.on).map(|c| (&c.mark, &c.path));
        let all = store.book.local.iter().filter(|l| l.at.is_none()).map(|l| (&l.mark, &l.path)).chain(kept);
        // One that can't be found may well be in there, so its mark is left alone.
        let (mut there, mut lost) = (vec![], vec![]);
        for (mark, path) in all {
            match spaces::locate(library, &mut path.clone(), mark) { Some(folder) => there.push(folder), None => lost.push(mark.clone()) }
        }
        spaces::unmark(root, &there, &lost);
    }

    /// What is in “My workspace” itself, without the folders of the other workspaces.
    fn own(&self, library: &Path) -> Reply<Vec<std::ffi::OsString>> {
        let others = spaces::taken(library, &self.host.known);
        let names = library::contents(library).map_err(|e| files::explain(&e))?;
        Ok(names.into_iter().filter(|n| !n.to_str().is_some_and(|n| others.contains(n))).collect())
    }

    /// Moves what was in “My workspace” into the folder of the cloud workspace it becomes, which is then synced. `new` is
    /// when it begins: if anything can't be moved, all of it goes back. After an interruption it goes on instead, and
    /// what can't be moved stays where it is.
    fn arrive(&self, store: &mut Store, library: &Path, new: bool) -> Reply<Vec<Moved>> {
        let Some(m) = store.book.moving.clone() else { return Ok(vec![]) };
        let mut path = String::new();
        let root = match spaces::locate(library, &mut path, &m.mark) {
            Some(root) => root,
            None => match spaces::make(library, &m.name, &m.mark) {
                Ok(name) => { path = name; library.join(&path) }
                Err(e) => return Err(self.give_up(store, library, "", &[], e)),
            },
        };
        let mut moved = vec![];
        for name in &m.names {
            let step = Moved { from: library.join(name), to: root.join(name) };
            match rename_new(&step.from, &step.to) {
                Ok(()) => moved.push(step),
                // It moved before the interruption, or somebody deleted it a moment ago.
                Err(_) if std::fs::symlink_metadata(&step.from).is_err() => if step.to.exists() { moved.push(step) },
                Err(e) if new => return Err(self.give_up(store, library, &path, &moved, files::explain(&e))),
                Err(e) => eprintln!("“{}” stays in “{}”: {e}", name.to_string_lossy(), store.book.name()),
            }
        }
        // Workspaces that a person had put into a folder there went along.
        let follow = |p: &mut String, mark: &str| if !p.is_empty() && p.contains('/') && spaces::marked(&spaces::at(&root, p), mark) { *p = format!("{path}/{p}") };
        store.book.local.iter_mut().for_each(|l| follow(&mut l.path, &l.mark));
        for (id, chosen) in store.saved.accounts.values_mut().flat_map(|a| &mut a.folders).filter(|(_, c)| c.on) {
            follow(&mut chosen.path, &chosen.mark);
            store.folders.get_mut(id).filter(|f| f.mark == chosen.mark).into_iter().for_each(|f| f.path = chosen.path.clone());
        }
        self.unmark(store, library, &root);
        let workspace = Workspace { id: m.id.clone(), name: m.name.clone(), role: "owner".into() };
        if let Err(e) = self.adopt(store, &m.account, workspace, &path, &m.mark, "up") {
            return Err(if new { self.give_up(store, library, &path, &moved, e) } else { e });
        }
        moved.iter().for_each(|s| (self.host.moved)(&s.from, Some(&s.to)));
        store.book.moving = None;
        store.book.asked.remove(MINE);
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        Ok(moved)
    }

    /// Puts everything back where it was.
    fn give_up(&self, store: &mut Store, library: &Path, path: &str, moved: &[Moved], why: String) -> String {
        let mark = store.book.moving.take().map(|m| m.mark).unwrap_or_default();
        moved.iter().rev().for_each(|s| rename_new(&s.to, &s.from).unwrap_or_else(|e| eprintln!("“{}” could not go back: {e}", s.to.display())));
        for l in store.book.local.iter_mut().filter(|l| l.path.starts_with(&format!("{path}/"))) {
            l.path = l.path[path.len() + 1..].into();
        }
        if !path.is_empty() && !spaces::discard(&library.join(path)) {
            // Something is left in it, so it has to be on the list.
            store.book.local.push(Local { mark, name: path.into(), path: path.into(), at: None });
        }
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        format!("Your files could not be moved, so they stay where they are. {why}")
    }

    pub(super) async fn create_cloud(&self, name: &str) -> Reply<String> {
        let mut store = self.take().await;
        let made = self.new_there(&mut store, name).await;
        self.done(store);
        made
    }

    async fn new_there(&self, store: &mut Store, name: &str) -> Reply<String> {
        const NEW: &str = "new";
        let name = spaces::label(name)?;
        (self.host.library)()?;
        let workspace = self.make_there(store, NEW, &name).await?;
        let (key, id) = (self.session(store)?.0, workspace.id.clone());
        let all = &mut store.saved.accounts.entry(key).or_default().workspaces;
        if !all.iter().any(|w| w.id == id) {
            all.push(workspace);
        }
        let mark = self.choose(store, &id)?;
        store.book.asked.remove(NEW);
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        Ok(mark)
    }

    // ---- From the cloud to here

    pub(super) async fn download(&self, id: &str) -> Reply<String> {
        let mut store = self.take().await;
        let mark = self.choose(&mut store, id);
        self.done(store);
        mark
    }

    /// Makes a new folder for a workspace of the cloud, which the sync then fills. Folders that are there are left alone,
    /// also one that belonged to it before.
    pub(super) fn choose(&self, store: &mut Store, id: &str) -> Reply<String> {
        let (key, _) = self.session(store)?;
        let account = store.saved.accounts.get(&key).ok_or(UNKNOWN)?;
        if let Some(chosen) = account.folders.get(id).filter(|c| c.on) {
            return Ok(chosen.mark.clone());
        }
        let workspace = account.workspaces.iter().find(|w| w.id == id).cloned().ok_or(UNKNOWN)?;
        let (library, mark) = ((self.host.library)()?, spaces::new_mark()?);
        let path = spaces::make(&library, &workspace.name, &mark)?;
        if let Err(e) = self.adopt(store, &key, workspace, &path, &mark, "down") {
            spaces::discard(&library.join(&path));
            return Err(e);
        }
        store.error = None;
        Ok(mark)
    }

    /// Compares a folder with what was last in the cloud. Works without a connection and without the person.
    pub(super) async fn unsent(&self, mark: &str) -> Reply<usize> {
        let mut store = self.take().await;
        let left = self.compare(&mut store, mark).map(|u| u.changed + u.gone);
        self.done(store);
        left
    }

    fn compare(&self, store: &mut Store, mark: &str) -> Reply<engine::Unsent> {
        let ((key, id), library) = (self.kept(store, mark).ok_or(UNKNOWN)?, (self.host.library)()?);
        let own = store.saved.user.as_ref().is_some_and(|u| self.account(u) == key);
        let workspace = store.saved.accounts[&key].workspaces.iter().find(|w| w.id == id).cloned().unwrap_or(Workspace { id: id.clone(), name: String::new(), role: String::new() });
        let mut stored = Folder::load(&self.folder_file(mark), mark);
        let folder = store.folders.get_mut(&id).filter(|_| own).unwrap_or(&mut stored);
        // Nothing is asked, so it does not matter who and where.
        let cloud = Client::new(&Url::parse("https://localhost").map_err(|e| e.to_string())?, "")?;
        let job = Job { cloud: &cloud, workspace: &workspace, library: &library, person: "", trash: &self.host.trash, busy: &|| (), moved: &|_| (), quiet: Duration::ZERO, fetch: false, look: true };
        engine::unsent(&job, folder).map_err(|e| match e { Stop::Here(why) => why, Stop::Cloud(_) => OFFLINE.into() })
    }

    pub(super) async fn keep_local(&self, mark: &str) -> Reply<()> {
        let mut store = self.take().await;
        let done = self.let_go(&mut store, mark).map(|_| self.forget(mark));
        self.done(store);
        done
    }

    /// Stops syncing a folder, which becomes a local workspace. The cloud hears nothing of it.
    fn let_go(&self, store: &mut Store, mark: &str) -> Reply<LetGo> {
        let ((account, id), library) = (self.kept(store, mark).ok_or(UNKNOWN)?, (self.host.library)()?);
        let of = store.saved.accounts.get_mut(&account).ok_or(UNKNOWN)?;
        let mut path = of.folders[&id].path.clone();
        spaces::locate(&library, &mut path, mark).ok_or(GONE)?;
        let name = of.workspaces.iter().find(|w| w.id == id).map_or(path.clone(), |w| w.name.clone());
        store.book.local.push(Local { mark: mark.into(), name, path, at: None });
        if let Err(e) = store.book.save(&self.host.data) {
            store.book.local.pop();
            return Err(e);
        }
        let chosen = of.folders.remove(&id).ok_or(UNKNOWN)?;
        let folder = if store.folders.get(&id).is_some_and(|f| f.mark == mark) { store.folders.remove(&id) } else { None };
        store.troubled.remove(&id);
        let gone = LetGo { account, id, chosen, folder };
        if let Err(e) = self.save(store) {
            self.take_back(store, gone);
            return Err(e);
        }
        Ok(gone)
    }

    /// Undoes `let_go`.
    fn take_back(&self, store: &mut Store, LetGo { account, id, chosen, folder }: LetGo) {
        store.book.local.retain(|l| l.mark != chosen.mark);
        store.folders.extend(folder.map(|f| (id.clone(), f)));
        store.saved.accounts.entry(account).or_default().folders.insert(id, chosen);
        self.save(store).and_then(|()| store.book.save(&self.host.data)).unwrap_or_else(|e| eprintln!("{e}"));
    }

    /// Access to a workspace has ended. Its folder stays, as a local one.
    pub(super) fn lost(&self, store: &mut Store, key: &str, id: &str) {
        let Some(mark) = store.saved.accounts.get(key).and_then(|a| a.folders.get(id)).map(|c| c.mark.clone()) else { return };
        if let Err(e) = self.let_go(store, &mark) {
            // Without a folder there is nothing to keep. Where it is only out of reach, it is an ordinary one later.
            eprintln!("The folder of a workspace is not on the list any more: {e}");
            store.saved.accounts.get_mut(key).into_iter().for_each(|a| drop(a.folders.remove(id)));
            store.folders.remove(id);
        }
        self.forget(&mark);
    }

    // ---- Off this computer

    /// Moves the folder of a workspace to the trash. One of the cloud stays there, and has to have everything first.
    pub(super) async fn remove(&self, id: &str) -> Reply<()> {
        let mut store = self.take().await;
        let done = self.take_away(&mut store, id).await;
        self.done(store);
        done
    }

    async fn take_away(&self, store: &mut Store, id: &str) -> Reply<()> {
        let library = (self.host.library)();
        if let Some(i) = store.book.local.iter().position(|l| l.mark == id) {
            let local = &mut store.book.local[i];
            if local.at.is_none() {
                library.clone()?;
            }
            let library = library.ok();
            if let Some(root) = local.find(library.as_deref()) {
                self.to_trash(library.as_deref().unwrap_or(&root), &root, id)?;
            }
            store.book.local.retain(|l| l.mark != id);
            store.book.asked.remove(id);
            return store.book.save(&self.host.data);
        }
        let library = library?;
        let (account, there) = self.kept(store, id).ok_or(if id == MINE { "This is your library itself, so it can’t be removed." } else { UNKNOWN })?;
        let mut path = store.saved.accounts[&account].folders[&there].path.clone();
        let Some(root) = spaces::locate(&library, &mut path, id) else {
            // There is nothing to remove, only to forget. It can be downloaded again then.
            store.saved.accounts.get_mut(&account).into_iter().for_each(|a| drop(a.folders.remove(&there)));
            store.folders.remove(&there);
            store.troubled.remove(&there);
            self.forget(id);
            return self.save(store);
        };
        self.check_alone(&library, &root, id)?;
        self.check_sent(store, &account, &there, &library).await?;
        // Sync ends before the folder goes, so nothing about it can look like a deletion.
        let before = self.let_go(store, id)?;
        if let Err(e) = self.to_trash(&library, &root, id) {
            self.take_back(store, before);
            return Err(e);
        }
        store.book.local.retain(|l| l.mark != id);
        store.book.save(&self.host.data).unwrap_or_else(|e| eprintln!("{e}"));
        self.forget(id);
        Ok(())
    }

    pub(super) fn check_alone(&self, library: &Path, root: &Path, id: &str) -> Reply<()> {
        match self.others(library, id).into_iter().find(|p| p.starts_with(root)) {
            Some(other) => Err(format!("The folder of another workspace, “{}”, is inside this one. Move it out first.", files::file_name(&other))),
            None => Ok(()),
        }
    }

    fn to_trash(&self, library: &Path, root: &Path, id: &str) -> Reply<()> {
        self.check_alone(library, root, id)?;
        (self.host.trash)(root)?;
        (self.host.moved)(root, None);
        Ok(())
    }

    /// Sends what is left and makes sure that the cloud has all of it at this moment.
    async fn check_sent(&self, store: &mut Store, account: &str, id: &str, library: &Path) -> Reply<()> {
        let (key, cloud) = self.session(store).ok().filter(|(key, _)| key == account).ok_or("Sign in to its account first. Without that, nobody can tell whether everything in it was sent.")?;
        let workspace = store.saved.accounts[&key].workspaces.iter().find(|w| w.id == id).cloned().ok_or(UNKNOWN)?;
        let person = store.saved.user.as_ref().map(|u| u.name.clone()).unwrap_or_default();
        let stop = self.stop.lock().unwrap().clone();
        let folder = store.folders.get_mut(id).ok_or(UNKNOWN)?;
        let (busy, moved) = (|| self.busy(id), |f: &First| self.further(id, f));
        let job = Job { cloud: &cloud, workspace: &workspace, library, person: &person, trash: &self.host.trash, busy: &busy, moved: &moved, quiet: Duration::ZERO, fetch: true, look: true };
        let result = tokio::select! { biased; _ = stop.cancelled() => return Err("It was interrupted. Try again.".into()), result = engine::run(&job, folder) => result };
        let left = engine::unsent(&job, folder);
        self.save_folder(folder);
        self.tell_touched(folder);
        let why = match result {
            Ok(out) => out.notes.into_iter().next().or(out.hint),
            // Such as too many missing files. What counts is whether something is here that the cloud doesn't have.
            Err(Stop::Here(why)) => Some(why),
            Err(Stop::Cloud(Failure::Offline)) => return Err("The cloud can’t be reached, so nobody can tell whether everything was sent. Try again when you are connected.".into()),
            Err(Stop::Cloud(Failure::SignedOut)) => { self.failed(store, Failure::SignedOut); return Err(refusal(Failure::SignedOut)) }
            Err(Stop::Cloud(Failure::Refused { message, .. })) => return Err(format!("The cloud can’t sync right now. {message}")),
        };
        match left {
            Ok(left) if left.changed + left.never == 0 => Ok(()),
            Ok(_) => Err(format!("Some changes have not been sent yet, so “{}” stays. {}", workspace.name, why.unwrap_or("Wait a moment and try again, or keep it only on this computer.".into()))),
            Err(Stop::Here(why)) => Err(why),
            Err(Stop::Cloud(_)) => Err(OFFLINE.into()),
        }
    }

    pub(super) fn browse(&self, id: &str) -> Reply<()> {
        let mut url = self.server.clone()?;
        url.path_segments_mut().map_err(|()| UNKNOWN)?.clear().extend(["w", id]);
        url.set_query(None);
        (self.host.browse)(url.as_str());
        Ok(())
    }

    pub(super) fn find_row(&self, id: &str) -> Reply<Space> {
        self.rows.lock().unwrap().iter().find(|s| s.id == id).cloned().ok_or(UNKNOWN.into())
    }

    /// What an upload would take, or how much goes to the trash.
    pub(super) fn measure(&self, id: &str) -> Reply<Measure> {
        let (folder, library) = (self.find_row(id)?.folder.ok_or(GONE)?, (self.host.library)());
        Ok(engine::measure(&folder, &library.map(|l| self.others(&l, id)).unwrap_or_default()))
    }
}

// ---- Commands

#[tauri::command]
pub async fn spaces_list(sync: State<'_, Syncing>) -> Reply<Vec<Space>> {
    Ok(sync.0.list().await)
}

/// Makes a local one. Without a name it is “New workspace”, for the person to type over.
#[tauri::command]
pub async fn spaces_create(sync: State<'_, Syncing>, name: Option<String>) -> Reply<String> {
    sync.0.create(name.as_deref()).await
}

#[tauri::command]
pub async fn spaces_rename(sync: State<'_, Syncing>, id: String, name: String) -> Reply<()> {
    sync.0.rename(&id, &name).await
}

#[tauri::command]
pub async fn spaces_measure(sync: State<'_, Syncing>, id: String) -> Reply<Measure> {
    sync.0.measure(&id)
}

#[tauri::command]
pub async fn spaces_make_cloud(sync: State<'_, Syncing>, id: String) -> Reply<Made> {
    sync.0.make_cloud(&id).await
}

#[tauri::command]
pub async fn spaces_create_cloud(sync: State<'_, Syncing>, name: String) -> Reply<String> {
    sync.0.create_cloud(&name).await
}

#[tauri::command]
pub async fn spaces_download(sync: State<'_, Syncing>, id: String) -> Reply<String> {
    sync.0.download(&id).await
}

#[tauri::command]
pub async fn spaces_unsent(sync: State<'_, Syncing>, id: String) -> Reply<usize> {
    sync.0.unsent(&id).await
}

#[tauri::command]
pub async fn spaces_keep_local(sync: State<'_, Syncing>, id: String) -> Reply<()> {
    sync.0.keep_local(&id).await
}

#[tauri::command]
pub async fn spaces_browse(sync: State<'_, Syncing>, id: String) -> Reply<()> {
    sync.0.browse(&id)
}

/// Asks, and then moves the folder to the trash. `unsaved` is whether open documents of it have changes. False when cancelled.
#[tauri::command]
pub async fn spaces_remove(app: AppHandle, sync: State<'_, Syncing>, id: String, unsaved: bool) -> Reply<bool> {
    let row = sync.0.find_row(&id)?;
    let (name, cloud) = (&row.name, row.kind == "cloud");
    let (title, mut text, yes) = if row.gone && !cloud {
        (format!("Take “{name}” off the list?"), "Its folder can’t be found. If it comes back later, it is an ordinary folder.".to_owned(), "Take Off")
    } else if cloud {
        let folder = if row.gone { "Its folder is not in your library any more." } else { "Its folder goes to the trash." };
        (format!("Remove “{name}” from this computer?"), format!("{folder} {name} stays in the cloud, and you can download it again."), "Remove")
    } else {
        let all = sync.0.measure(&id)?;
        let count = all.files + all.large + all.documents;
        let text = match row.folder.as_ref().filter(|_| row.outside) {
            // It may have been there before it was a workspace, so it is named in full.
            Some(folder) => format!("It is only on this computer. The whole folder {} goes to the trash, with {count} {}.", folder.display(), if count == 1 { "file" } else { "files" }),
            None => format!("It is only on this computer. {count} {} to the trash.", if count == 1 { "file goes" } else { "files go" }),
        };
        (format!("Move “{name}” to the trash?"), text, "Move to Trash")
    };
    if unsaved {
        text += " Documents with unsaved changes stay open in their tabs, so you can save them somewhere else.";
    }
    if ask(&app, title, &text, yes, None) != yes {
        return Ok(false);
    }
    sync.0.remove(&id).await.map(|()| true)
}

/// The same without asking, for an AI app that the person told to do it.
#[tauri::command]
pub async fn mcp_remove_workspace(mcp: State<'_, crate::mcp::Mcp>, sync: State<'_, Syncing>, id: String) -> Reply<()> {
    crate::mcp::agent_waits(&mcp)?;
    sync.0.remove(&id).await
}

/// Lets open documents and the recent ones follow a folder.
pub(crate) fn follow(app: &AppHandle, from: &Path, to: Option<&Path>) {
    app.state::<AppState>().follow(from, to);
    if let (Some(to), Ok(data)) = (to, data_dir(app)) {
        crate::recent::follow(&data.join("recent.json"), from, to);
    }
}
