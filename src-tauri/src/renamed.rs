//! The app was called Openfold up to version 0.2.0, and Openpleat up to 0.4.6. The first start under the new name takes
//! over what it kept: the library, settings, fonts, connected apps and the login item. The session of the cloud needs no
//! move, because its name in the keychain never changes.

use crate::{data_dir, hidden_for_tests, recent};
use std::path::{Path, PathBuf};
use std::{fs, io};
use tauri::plugin::TauriPlugin;
use tauri::{AppHandle, Manager, Wry};

/// The name of the folder in Documents that version 0.1.0 used.
pub const FIRST_NAME: &str = "Openfold";

struct Old {
    name: &'static str,
    id: &'static str,
    /// Of its program on Linux.
    #[cfg_attr(not(target_os = "linux"), allow(dead_code))]
    program: &'static str,
}

/// The latest first: it already took over what the one before it had.
const OLD: [Old; 2] = [
    Old { name: "Openpleat", id: "com.sauravniraula.openpleat", program: "openpleat" },
    Old { name: FIRST_NAME, id: "com.sauravniraula.openfold", program: "openfold" },
];

/// Has to come before everything that reads settings. Windows are made later.
pub fn plugin() -> TauriPlugin<Wry> {
    tauri::plugin::Builder::new("renamed")
        .setup(|app, _| {
            let new = data_dir(app)?;
            let Some((was, old)) = find(&new) else { return Ok(()) };
            let old_name = was.name;
            let name = &app.package_info().name;
            // Starting anyway would show an empty library, and the files would never be taken over later.
            if !hidden_for_tests() && runs(was) {
                stop(&format!("Quit {old_name} first"), &format!("{old_name} is now called {name}. Your files and settings move over once {old_name} is closed. Quit it, then open {name} again."));
            }
            if let Err(e) = take_over(&old, &new, old_name, name) {
                stop(&format!("{name} could not take over your files"), &format!("They are still in {}. {}", old.display(), crate::files::explain(&e)));
            }
            // What the page remembers, such as the theme and the width of the sidebar. Not worth stopping for.
            #[cfg(target_os = "macos")]
            if let Ok(home) = app.path().home_dir() {
                let (from, to) = (home.join("Library/WebKit").join(was.id), home.join("Library/WebKit").join(&app.config().identifier));
                if waiting(&from, &to) {
                    let _ = fs::rename(from, to);
                }
            }
            Ok(())
        })
        .build()
}

fn waiting(old: &Path, new: &Path) -> bool {
    old.is_dir() && fs::symlink_metadata(new).is_err()
}

/// What an app with an old name left beside the new folder.
fn find(new: &Path) -> Option<(&'static Old, PathBuf)> {
    OLD.iter().map(|o| (o, new.with_file_name(o.id))).find(|(_, old)| waiting(old, new))
}

/// The folder of the library goes first: when this stops halfway, the next start finishes it.
fn take_over(old: &Path, new: &Path, old_name: &str, name: &str) -> io::Result<()> {
    if waiting(&old.join(old_name), &old.join(name)) {
        fs::rename(old.join(old_name), old.join(name))?;
    }
    fs::rename(old, new)?;
    let list = new.join("recent.json");
    if list.exists() {
        recent::follow(&list, &old.join(old_name), &new.join(name));
    }
    Ok(())
}

/// Removes the login items of the old apps. True when there was one, so the new app can add its own.
pub fn drop_login_item(app: &AppHandle) -> bool {
    let item = |name: &str| -> Option<PathBuf> {
        if cfg!(target_os = "macos") {
            app.path().home_dir().ok().map(|d| d.join(format!("Library/LaunchAgents/{name}.plist")))
        } else if cfg!(target_os = "linux") {
            app.path().config_dir().ok().map(|d| d.join(format!("autostart/{name}.desktop")))
        } else {
            None
        }
    };
    OLD.iter().filter(|o| item(o.name).is_some_and(|i| fs::remove_file(i).is_ok())).count() > 0
}

#[cfg(target_os = "macos")]
fn runs(old: &Old) -> bool {
    use objc2_app_kit::NSRunningApplication;
    use objc2_foundation::NSString;
    NSRunningApplication::runningApplicationsWithBundleIdentifier(&NSString::from_str(old.id)).count() > 0
}

#[cfg(target_os = "linux")]
fn runs(old: &Old) -> bool {
    let all = fs::read_dir("/proc").into_iter().flatten().flatten();
    all.filter_map(|p| fs::read_to_string(p.path().join("comm")).ok()).any(|name| name.trim() == old.program)
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
fn runs(_: &Old) -> bool {
    false
}

/// Says why the app cannot start, and ends it. Nothing has been changed by then.
fn stop(title: &str, text: &str) -> ! {
    eprintln!("{title}. {text}");
    #[cfg(target_os = "macos")]
    if let Some(main) = objc2::MainThreadMarker::new().filter(|_| !hidden_for_tests()) {
        use objc2_app_kit::NSAlert;
        use objc2_foundation::NSString;
        let alert = NSAlert::new(main);
        alert.setMessageText(&NSString::from_str(title));
        alert.setInformativeText(&NSString::from_str(text));
        alert.runModal();
    }
    std::process::exit(1)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn put(path: PathBuf, text: &str) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    #[test]
    fn takes_everything_over_once() {
        for was in &OLD {
            let tmp = tempfile::tempdir().unwrap();
            let (old, new) = (tmp.path().join(was.id), tmp.path().join("new"));
            let plan = old.join(was.name).join("Plans/a.board");
            assert!(find(&new).is_none(), "nothing to take over");
            put(plan.clone(), "a");
            put(old.join("mcp.json"), "m");
            put(old.join("fonts/fonts.json"), "f");
            put(old.join("recent.json"), &serde_json::json!([{ "path": plan, "opened": 2 }, { "path": "/else/b.md", "opened": 1 }]).to_string());
            assert_eq!(find(&new).map(|(o, path)| (o.name, path)), Some((was.name, old.clone())));
            take_over(&old, &new, was.name, "Whitepaper").unwrap();
            let read = |name: &str| fs::read_to_string(new.join(name)).unwrap();
            assert_eq!((read("Whitepaper/Plans/a.board"), read("mcp.json"), read("fonts/fonts.json")), ("a".into(), "m".into(), "f".into()));
            assert!(!old.exists() && !new.join(was.name).exists());
            let list: serde_json::Value = serde_json::from_str(&read("recent.json")).unwrap();
            assert_eq!((list[0]["path"].as_str(), list[1]["path"].as_str()), (new.join("Whitepaper/Plans/a.board").to_str(), Some("/else/b.md")));
            // An old copy that is opened again later does not replace anything.
            put(old.join(was.name).join("b.md"), "b");
            assert!(find(&new).is_none());
        }
    }

    #[test]
    fn the_latest_of_two_old_apps_counts() {
        let tmp = tempfile::tempdir().unwrap();
        OLD.iter().for_each(|o| put(tmp.path().join(o.id).join("mcp.json"), o.name));
        assert_eq!(find(&tmp.path().join("new")).map(|(o, _)| o.name), Some("Openpleat"));
    }

    #[test]
    fn finishes_what_stopped_halfway() {
        let tmp = tempfile::tempdir().unwrap();
        let (old, new) = (tmp.path().join(OLD[0].id), tmp.path().join("new"));
        put(old.join("Whitepaper/a.md"), "a");
        take_over(&old, &new, OLD[0].name, "Whitepaper").unwrap();
        assert_eq!(fs::read_to_string(new.join("Whitepaper/a.md")).unwrap(), "a");
    }
}
