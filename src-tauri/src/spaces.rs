//! The folders of workspaces, and the list of those that are only on this computer.
//!
//! “My workspace” is the library itself. Every other workspace is a folder with a hidden file that says which one it is.
//! It is in the library, where it is found after it was renamed or moved in Finder, or, for a local one, wherever the
//! person chose. Nothing that takes its name or place is mistaken for it.
//! `sync/workspaces.rs` has what can be done with them, because most of it must not happen in the middle of a sync.

use crate::files::{self, file_name};
use crate::workspace::{check_name, is_noise, same_but_case};
use crate::Reply;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use unicode_normalization::UnicodeNormalization;

/// The hidden file in the folder of a workspace. Its first line is the mark. The name is from when only sync had it.
pub const MARK: &str = ".openpleat-sync";
/// The id of “My workspace”.
pub const MINE: &str = "mine";
/// As in the cloud, counted as it counts.
pub const LONGEST_NAME: usize = 80;

/// Mark and path of every workspace with a folder. The paths go from the library on, with / between the names.
pub type Known = Arc<Mutex<Vec<(String, String)>>>;

/// Mark and place of every local workspace outside the library whose folder is there. The page may use these too.
pub type Outside = Arc<Mutex<Vec<(String, PathBuf)>>>;

/// Desktop systems take names for the same when they differ in case or Unicode form, and so does the cloud.
pub fn key(path: &str) -> String {
    path.nfc().collect::<String>().to_lowercase()
}

pub fn cut(text: &str, bytes: usize) -> &str {
    let mut end = text.len().min(bytes);
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// Splits off the ending, which decides what kind of document a file is.
pub fn split(name: &str) -> (&str, &str) {
    name.rfind('.').filter(|i| *i > 0).map_or((name, ""), |i| name.split_at(i))
}

pub fn numbered(name: &str, n: usize, folder: bool) -> String {
    let (stem, ending) = if folder { (name, "") } else { split(name) };
    if n < 2 { name.into() } else { format!("{stem} {n}{ending}") }
}

/// What the hidden file in a folder says. Links are not followed.
fn mark_of(path: &Path) -> Option<String> {
    fs::symlink_metadata(path).ok().filter(|m| m.is_dir())?;
    let mut line = String::new();
    BufReader::new(fs::File::open(path.join(MARK)).ok()?.take(200)).read_line(&mut line).ok()?;
    Some(line.trim_end().into())
}

pub fn marked(path: &Path, mark: &str) -> bool {
    mark_of(path).as_deref() == Some(mark)
}

fn find(dir: &Path, inside: &str, mark: &str, depth: usize, found: &mut Vec<String>) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let Ok(name) = entry.file_name().into_string() else { continue };
        if is_noise(&name) || !entry.file_type().is_ok_and(|t| t.is_dir()) {
            continue;
        }
        let path = if inside.is_empty() { name } else { format!("{inside}/{name}") };
        if marked(&entry.path(), mark) {
            found.push(path);
        } else if depth > 0 {
            find(&entry.path(), &path, mark, depth - 1, found);
        }
    }
}

pub fn at(library: &Path, path: &str) -> PathBuf {
    library.join(path.split('/').collect::<PathBuf>())
}

/// Finds a folder in the library: at `path`, or wherever its mark went, which `path` then says. None when it is gone.
pub fn locate(library: &Path, path: &mut String, mark: &str) -> Option<PathBuf> {
    let known = !path.is_empty() && path.split('/').all(|p| !p.is_empty() && p != "." && p != "..");
    if !known || !marked(&at(library, path), mark) {
        let mut found = Vec::new();
        find(library, "", mark, 4, &mut found);
        // Two of them are a folder and its copy, and nobody can tell which one is meant.
        let [there] = found.as_slice() else { return None };
        *path = there.clone();
    }
    Some(at(library, path))
}

pub fn new_mark() -> Reply<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|e| e.to_string())?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// A folder name that works on every system, made from any text.
fn folder_name(name: &str) -> String {
    let clean: String = name.nfc().map(|c| if c.is_control() || "/\\:<>\"|?*".contains(c) { '-' } else { c }).collect();
    let clean = cut(clean.trim_matches([' ', '.']), 120).trim_end_matches([' ', '.']);
    if check_name(clean).is_ok() { clean } else { "Workspace" }.into()
}

/// Makes the folder of a workspace and returns its name. A folder that is there already is never used, also an empty one.
pub fn make(library: &Path, name: &str, mark: &str) -> Reply<String> {
    let clean = folder_name(name);
    for n in 1.. {
        let name = numbered(&clean, n, true);
        let path = library.join(&name);
        match fs::create_dir(&path) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(format!("The folder “{name}” could not be made. {}", files::explain(&e))),
            Ok(()) => {}
        }
        return put_mark(&path, mark).map(|()| name).inspect_err(|_| { discard(&path); });
    }
    unreachable!()
}

/// Says that a folder which is there already belongs to a workspace.
pub fn put_mark(path: &Path, mark: &str) -> Reply<()> {
    let text = format!("{mark}\nWhitepaper knows by this file which workspace the folder is. Leave it here.\n");
    fs::write(path.join(MARK), text).map_err(|e| format!("The folder “{}” could not be used. {}", file_name(path), files::explain(&e)))
}

/// It is an ordinary folder again.
pub fn drop_mark(path: &Path, mark: &str) {
    if marked(path, mark) {
        let _ = fs::remove_file(path.join(MARK));
    }
}

/// Whether two paths are one folder, however they are written. One that can't be reached is compared by name.
pub fn same(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    if let (Ok(a), Ok(b)) = (fs::metadata(a), fs::metadata(b)) {
        use std::os::unix::fs::MetadataExt;
        return (a.dev(), a.ino()) == (b.dev(), b.ino());
    }
    let plain = |p: &Path| key(&files::resolve(p).components().collect::<PathBuf>().to_string_lossy());
    plain(a) == plain(b)
}

/// Whether a folder is `dir` or inside it, also through links and in other letter case.
pub fn within(path: &Path, dir: &Path) -> bool {
    files::resolve(path).ancestors().any(|p| same(p, dir))
}

/// A folder where another disk begins.
fn whole_disk(path: &Path) -> bool {
    let Some(parent) = path.parent() else { return true };
    #[cfg(unix)]
    if let (Ok(a), Ok(b)) = (fs::metadata(path), fs::metadata(parent)) {
        use std::os::unix::fs::MetadataExt;
        return a.dev() != b.dev();
    }
    let _ = parent;
    false
}

/// Fails when nothing can be kept in a folder.
pub fn writable(path: &Path) -> Reply<()> {
    let probe = path.join(format!(".whitepaper-{}", std::process::id()));
    fs::write(&probe, "").and_then(|()| fs::remove_file(&probe)).map_err(|e| format!("Whitepaper can’t keep files in “{}”. {}", file_name(path), files::explain(&e)))
}

/// What a folder of the person's own choice must keep clear of.
pub struct Around {
    pub home: Option<PathBuf>,
    /// The app's own data, unless the library is there and the folder in it.
    pub data: Option<PathBuf>,
    /// Name and folder of the library and of every other workspace.
    pub others: Vec<(String, PathBuf)>,
}

/// Whether a local workspace can have this folder. `mark` is its own.
pub fn check_place(path: &Path, mark: &str, around: &Around) -> Reply<()> {
    let name = file_name(path);
    if !path.is_dir() {
        return Err(format!("“{name}” is not a folder."));
    }
    if whole_disk(path) || around.home.as_ref().is_some_and(|h| within(h, path)) {
        return Err("Choose a folder just for this workspace, not a whole disk or home folder.".into());
    }
    for (other, folder) in &around.others {
        if same(path, folder) {
            return Err(format!("“{name}” is already the folder of “{other}”. Choose another folder."));
        }
        if within(path, folder) {
            return Err(format!("“{name}” is inside the folder of “{other}”. Choose a folder outside it."));
        }
        if within(folder, path) {
            return Err(format!("“{name}” contains the folder of “{other}”. Choose another folder."));
        }
    }
    if around.data.as_ref().is_some_and(|data| within(path, data) || within(data, path)) {
        return Err("Whitepaper keeps its own data there. Choose another folder.".into());
    }
    if mark_of(path).is_some_and(|m| m != mark) {
        return Err(format!("“{name}” already belongs to another workspace, maybe of another computer. Choose another folder. If nothing uses it any more, delete the hidden file {MARK} in it."));
    }
    writable(path)
}

/// Removes the folder of a workspace that nothing was ever put into.
pub fn discard(path: &Path) -> bool {
    let empty = fs::read_dir(path).is_ok_and(|mut d| d.all(|e| e.is_ok_and(|e| e.file_name() == MARK || e.file_name() == ".DS_Store")));
    if empty {
        [MARK, ".DS_Store"].iter().for_each(|n| drop(fs::remove_file(path.join(n))));
    }
    empty && fs::remove_dir(path).is_ok()
}

/// Gives the folder at `path` a name that fits the new one of its workspace, and changes `path`. Where that is not
/// possible the old one stays, because the folder is known by its mark.
pub fn rename_folder(library: &Path, path: &mut String, name: &str) {
    let (parent, now) = path.rsplit_once('/').map_or(("", path.as_str()), |(p, n)| (p, n));
    let (clean, now) = (folder_name(name), now.to_owned());
    let place = |name: &str| if parent.is_empty() { name.to_owned() } else { format!("{parent}/{name}") };
    let from = at(library, path);
    for n in 1.. {
        let name = numbered(&clean, n, true);
        if name == now {
            return;
        }
        let to = at(library, &place(&name));
        let done = match crate::workspace::rename_new(&from, &to) {
            Err(e) if e.kind() == ErrorKind::AlreadyExists && !same_but_case(&from, &to) => continue,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => fs::rename(&from, &to),
            r => r,
        };
        match done {
            Ok(()) => *path = place(&name),
            Err(e) => eprintln!("The folder “{now}” keeps its name: {e}"),
        }
        return;
    }
}

/// Names directly in the library that are the folders of other workspaces, also right after one was renamed. A copy of
/// such a folder is an ordinary one.
pub fn taken(library: &Path, known: &Known) -> HashSet<String> {
    let known = known.lock().unwrap().clone();
    if known.is_empty() {
        return HashSet::new();
    }
    let mut there: HashMap<String, Vec<String>> = HashMap::new();
    for entry in fs::read_dir(library).into_iter().flatten().flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_dir())) {
        if let (Ok(name), Some(mark)) = (entry.file_name().into_string(), mark_of(&entry.path())) {
            there.entry(mark).or_default().push(name);
        }
    }
    known.iter().filter_map(|(mark, path)| {
        let names = there.get(mark)?;
        let usual = names.iter().find(|n| key(n) == key(path));
        usual.or(names.first().filter(|_| names.len() == 1 && !marked(&at(library, path), mark))).cloned()
    }).collect()
}

/// The hidden files of folders that were workspaces once, or are copies of one, would keep them from being synced.
pub fn unmark(dir: &Path, but: &[PathBuf], marks: &[String]) {
    for entry in fs::read_dir(dir).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_type().is_ok_and(|t| t.is_dir()) && !is_noise(&file_name(&path)) && !but.contains(&path) {
            if mark_of(&path).is_some_and(|m| !marks.contains(&m)) {
                let _ = fs::remove_file(path.join(MARK));
            }
            unmark(&path, but, marks);
        }
    }
}

/// What a person typed as a name.
pub fn label(name: &str) -> Reply<String> {
    let name: String = name.chars().map(|c| if c.is_control() { ' ' } else { c }).collect();
    match name.trim() {
        "" => Err("Enter a name.".into()),
        name if name.encode_utf16().count() > LONGEST_NAME => Err(format!("A name can have at most {LONGEST_NAME} characters.")),
        name => Ok(name.into()),
    }
}

/// The same name as far as the cloud takes it.
pub fn cloud_name(name: &str) -> String {
    let name = name.replace(['/', '\\'], "-");
    if name.trim().chars().all(|c| c == '.') { "Workspace".into() } else { name.trim().into() }
}

/// Kept in `workspaces.json`.
#[derive(Serialize, Deserialize, Default, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Book {
    /// What “My workspace” is called instead.
    pub mine: Option<String>,
    pub local: Vec<Local>,
    /// Workspaces the cloud was asked to make, by what becomes one. Asking again with the same slug never makes a second.
    pub asked: BTreeMap<String, Asked>,
    /// The files of “My workspace” are on their way into a folder of their own.
    pub moving: Option<Moving>,
    /// The files of a local workspace are on their way into another folder.
    pub shift: Option<Shift>,
}

/// A workspace that is only on this computer.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Local {
    pub mark: String,
    pub name: String,
    /// Where its folder was last in the library.
    pub path: String,
    /// The folder the person chose for it, outside the library.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub at: Option<PathBuf>,
}

impl Local {
    /// Its folder, or None when it is gone. One that the person chose is not looked for elsewhere.
    pub fn find(&mut self, library: Option<&Path>) -> Option<PathBuf> {
        match &self.at {
            Some(at) => marked(at, &self.mark).then(|| at.clone()),
            None => locate(library?, &mut self.path, &self.mark),
        }
    }

    /// Where its folder is, or was last.
    pub fn place(&self, library: Option<&Path>) -> Option<PathBuf> {
        self.at.clone().or_else(|| library.filter(|_| !self.path.is_empty()).map(|l| at(l, &self.path)))
    }
}

/// Written before the first file moves and dropped once all of them are there. If it is still there at the next start,
/// they go back.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Shift {
    pub mark: String,
    pub from: PathBuf,
    pub to: PathBuf,
    pub names: Vec<OsString>,
    /// The new folder was made for this.
    pub made: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Asked {
    pub account: String,
    pub name: String,
    pub slug: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Moving {
    pub mark: String,
    pub account: String,
    pub id: String,
    pub name: String,
    /// What was there when it began. Later things stay.
    pub names: Vec<OsString>,
}

impl Book {
    fn file(data: &Path) -> PathBuf {
        data.join("workspaces.json")
    }

    pub fn load(data: &Path) -> Book {
        fs::read(Self::file(data)).ok().and_then(|b| serde_json::from_slice(&b).ok()).unwrap_or_default()
    }

    pub fn save(&self, data: &Path) -> Reply<()> {
        fs::create_dir_all(data).map_err(|e| files::explain(&e))?;
        files::write_atomic(&Self::file(data), &serde_json::to_vec(self).map_err(|e| e.to_string())?).map_err(|e| format!("The list of workspaces could not be stored. {e}"))
    }

    pub fn name(&self) -> &str {
        self.mine.as_deref().unwrap_or("My workspace")
    }

    /// “New workspace”, or the next one with a number.
    pub fn free_name(&self) -> String {
        (1..).map(|n| numbered("New workspace", n, true)).find(|name| self.name() != name && self.local.iter().all(|l| key(&l.name) != key(name))).unwrap()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known(all: &[(&str, &str)]) -> Known {
        Arc::new(Mutex::new(all.iter().map(|(m, p)| (m.to_string(), p.to_string())).collect()))
    }
    fn names(library: &Path, all: &Known) -> Vec<String> {
        let mut names: Vec<_> = taken(library, all).into_iter().collect();
        names.sort();
        names
    }

    #[test]
    fn folders_get_safe_names_and_never_take_over_another() {
        let library = tempfile::tempdir().unwrap();
        let make = |name: &str, mark: &str| make(library.path(), name, mark).unwrap();
        fs::create_dir(library.path().join("Team")).unwrap();
        fs::write(library.path().join("Notes"), "a file").unwrap();
        for (name, folder) in [("Team", "Team 2"), ("team", "team 3"), ("Notes", "Notes 2"), ("a/b: c", "a-b- c"), ("../../x", "-..-x"), ("..", "Workspace"), ("CON", "Workspace 2"), ("", "Workspace 3"), (".git", "git"), (" x. ", "x"), ("node_modules", "Workspace 4"), ("a\0\nb", "a--b")] {
            if name == "team" && !library.path().join("TEAM").exists() {
                continue;
            }
            assert_eq!(make(name, "c"), folder);
            assert_eq!(library.path().join(folder).parent(), Some(library.path()));
        }
        assert!(make(&"é".repeat(200), "d").len() <= 120);
        assert!(fs::read_dir(library.path().join("Team")).unwrap().next().is_none(), "the folder of the person is as it was");
    }

    #[test]
    fn a_folder_is_known_by_its_mark_wherever_it_went() {
        let tmp = tempfile::tempdir().unwrap();
        let library = tmp.path();
        let mut path = make(library, "Team", "a").unwrap();
        fs::create_dir(library.join("Work")).unwrap();
        fs::rename(library.join("Team"), library.join("Work/Crew")).unwrap();
        // Something else that takes its name is not it.
        fs::create_dir(library.join("Team")).unwrap();
        assert_eq!(locate(library, &mut path, "a"), Some(library.join("Work/Crew")));
        assert_eq!(path, "Work/Crew");
        fs::rename(library.join("Work/Crew"), tmp.path().join("Work/.gone")).unwrap();
        assert_eq!(locate(library, &mut path, "a"), None);
        for bad in ["../x", "/etc", "a//b", "."] {
            assert_eq!(locate(library, &mut bad.to_string(), "a"), None);
        }
    }

    #[test]
    fn only_the_folders_of_workspaces_are_hidden() {
        let tmp = tempfile::tempdir().unwrap();
        let library = tmp.path();
        make(library, "Team", "a").unwrap();
        make(library, "Notes", "b").unwrap();
        // It was a workspace once and is an ordinary folder now.
        make(library, "Old", "c").unwrap();
        let all = known(&[("a", "Team"), ("b", "Notes")]);
        assert_eq!(names(library, &known(&[])), Vec::<String>::new());
        assert_eq!(names(library, &all), ["Notes", "Team"]);
        // Renamed in Finder a moment ago, and a copy beside the original.
        fs::rename(library.join("Team"), library.join("Crew")).unwrap();
        fs::create_dir(library.join("Notes copy")).unwrap();
        fs::copy(library.join("Notes").join(MARK), library.join("Notes copy").join(MARK)).unwrap();
        assert_eq!(names(library, &all), ["Crew", "Notes"]);
        // Moved deeper it is seen there, and an ordinary folder that takes its name is one.
        fs::create_dir(library.join("Work")).unwrap();
        fs::rename(library.join("Crew"), library.join("Work/Team")).unwrap();
        fs::create_dir(library.join("Team")).unwrap();
        assert_eq!(names(library, &known(&[("a", "Work/Team"), ("b", "Notes")])), ["Notes"]);
    }

    #[test]
    fn a_new_name_renames_the_folder_where_that_works() {
        let tmp = tempfile::tempdir().unwrap();
        let library = tmp.path();
        let mut path = make(library, "New workspace", "a").unwrap();
        fs::create_dir(library.join("Ideas")).unwrap();
        for (name, folder) in [("Sketches", "Sketches"), ("sketches", "sketches"), ("Ideas", "Ideas 2"), ("Ideas", "Ideas 2"), ("../../etc", "-..-etc")] {
            rename_folder(library, &mut path, name);
            assert_eq!(path, folder);
            assert!(marked(&library.join(folder), "a"));
        }
        assert!(fs::read_dir(library.join("Ideas")).unwrap().next().is_none());
    }

    #[test]
    fn a_folder_of_choice_keeps_clear_of_everything_else() {
        let tmp = tempfile::tempdir().unwrap();
        let root = files::resolve(tmp.path());
        let dir = |p: &str| { fs::create_dir_all(root.join(p)).unwrap(); root.join(p) };
        let around = Around { home: Some(dir("home")), data: Some(dir("home/data")), others: vec![("My workspace".into(), dir("home/Library")), ("Garden".into(), dir("elsewhere/Garden")), ("Away".into(), root.join("disk/Away"))] };
        let check = |p: &Path| check_place(p, "a", &around);
        assert_eq!(check(&dir("home/Documents/Plans")), Ok(()));
        // The same letters at the start are not the same folder.
        assert_eq!((check(&dir("elsewhere/Garden 2")), check(&dir("home/Library-old")), check(&dir("disk/Away too"))), (Ok(()), Ok(()), Ok(())));
        assert!(fs::read_dir(root.join("home/Documents/Plans")).unwrap().next().is_none(), "the check leaves nothing behind");
        for (path, why) in [
            (PathBuf::from("/"), "a whole disk"), (root.join("home"), "home folder"), (root.clone(), "home folder"), (root.join("nope"), "is not a folder"),
            (root.join("home/Library"), "already the folder of “My workspace”"), (dir("home/Library/deep/er"), "is inside the folder of “My workspace”"), (dir("elsewhere"), "contains the folder of “Garden”"),
            (root.join("elsewhere/./Garden/"), "already the folder of “Garden”"), (dir("home/data/x"), "its own data"), (dir("disk/Away"), "already the folder of “Away”"), (root.join("disk"), "contains the folder of “Away”"),
        ] {
            let said = check(&path).unwrap_err();
            assert!(said.contains(why), "{path:?}: {said}");
        }
        // Another workspace has it, maybe on another computer. Its own mark is no obstacle.
        put_mark(&dir("home/Theirs"), "b").unwrap();
        put_mark(&dir("home/Mine"), "a").unwrap();
        assert!(check(&root.join("home/Theirs")).unwrap_err().contains("already belongs to another workspace"));
        assert_eq!(check(&root.join("home/Mine")), Ok(()));
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            symlink(root.join("elsewhere/Garden"), root.join("home/link")).unwrap();
            assert!(check(&root.join("home/link")).unwrap_err().contains("“Garden”") && check(&root.join("home/link/../Garden/")).unwrap_err().contains("“Garden”"));
            let closed = dir("home/closed");
            fs::set_permissions(&closed, fs::Permissions::from_mode(0o500)).unwrap();
            assert!(check(&closed).unwrap_err().contains("can’t keep files in “closed”"));
        }
        // Where the disk does not tell letter cases apart.
        if root.join("ELSEWHERE").exists() {
            assert!(check(&root.join("ELSEWHERE/garden")).unwrap_err().contains("already the folder of “Garden”"));
        }
    }

    #[test]
    fn names_are_free_text_within_limits() {
        assert_eq!(label("  Plans / 2027: “now”?\n"), Ok("Plans / 2027: “now”?".into()));
        assert!(label(" \t").is_err() && label(&"x".repeat(81)).is_err() && label(&"😀".repeat(41)).is_err());
        assert_eq!((label(&"x".repeat(80)).unwrap().len(), cloud_name("a/b\\c"), cloud_name("..")), (80, "a-b-c".into(), "Workspace".into()));
        let mut book = Book::default();
        assert_eq!((book.name().to_owned(), book.free_name()), ("My workspace".into(), "New workspace".into()));
        for (name, next) in [("new WORKSPACE", "New workspace 2"), ("New workspace 2", "New workspace 3"), ("Other", "New workspace 3")] {
            book.local.push(Local { mark: name.into(), name: name.into(), path: String::new(), at: None });
            assert_eq!(book.free_name(), next);
        }
    }

    #[test]
    fn the_list_survives_a_restart_and_a_broken_file() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("deep/data");
        assert_eq!(Book::load(&data), Book::default());
        let book = Book {
            mine: Some("Desk".into()), local: vec![Local { mark: "a".into(), name: "A".into(), path: "A".into(), at: Some("/x/A".into()) }],
            asked: [("a".into(), Asked { account: "x".into(), name: "A".into(), slug: "s".into() })].into(),
            moving: Some(Moving { mark: "m".into(), account: "x".into(), id: "w".into(), name: "Desk".into(), names: vec!["a.md".into()] }),
            shift: Some(Shift { mark: "a".into(), from: "/a".into(), to: "/b".into(), names: vec!["a.md".into()], made: true }),
        };
        book.save(&data).unwrap();
        assert_eq!(Book::load(&data), book);
        fs::write(data.join("workspaces.json"), "{").unwrap();
        assert_eq!(Book::load(&data), Book::default());
    }
}
