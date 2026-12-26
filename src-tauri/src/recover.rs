//! The last resort for Messenger's encrypted chats (19-recover.js): when they
//! never load, fMess starts again, as quitting and opening it does. A reload
//! doesn't help: when the Mac slept in the middle of one, the database with
//! Messenger's queue of encrypted messages (IndexedDB, persisted_queue_*) stayed
//! as it was at that second, in WebKit's network process, which outlives the
//! page (2026-12-26, seen live over two more reloads). By itself at most once
//! in RESTART_EVERY, kept in a file, so fMess can't start again and again; and
//! at once when someone presses Ctrl+R while the page says they are stuck.
use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    time::{SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, Manager, Runtime};

use crate::webview::POPUP_PREFIX;

/// Whether the screen is on. It stays off while a Mac wakes in the dark (lid
/// shut, for mail or backups) and is about to sleep again: no time to reload
/// the page. Other systems have no such wakes, so there it counts as on.
#[tauri::command]
pub fn screen_on() -> bool {
    #[cfg(target_os = "macos")]
    {
        #[link(name = "CoreGraphics", kind = "framework")]
        unsafe extern "C" {
            fn CGMainDisplayID() -> u32;
            fn CGDisplayIsAsleep(display: u32) -> u32;
        }
        // SAFETY: both only read the state of the displays, from any thread.
        // No display at all (0) is as good as one that is off.
        let display = unsafe { CGMainDisplayID() };
        display != 0 && unsafe { CGDisplayIsAsleep(display) } == 0
    }
    #[cfg(not(target_os = "macos"))]
    true
}

const RESTART_EVERY_SECS: u64 = 30 * 60;

/// The same while no encrypted chat has loaded since: starting again didn't
/// help (a chat Messenger can never load, say).
const RESTART_IN_VAIN_SECS: u64 = 12 * 60 * 60;

/// How long after a restart a start still counts as that one.
const RESTARTED_WITHIN_SECS: u64 = 60;

/// Whether the page last said its encrypted chats are stuck.
static CHATS_STUCK: AtomicBool = AtomicBool::new(false);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_secs())
}

fn file<R: Runtime>(app: &AppHandle<R>) -> Option<PathBuf> {
    app.path().app_data_dir().ok().map(|dir| dir.join("last-chats-restart"))
}

/// When fMess last started again, and whether no encrypted chat has loaded
/// since: "1798168757 waiting", then "1798168757". (Not in the page's
/// localStorage: Facebook clears keys it doesn't know.)
fn parse(text: &str) -> Option<(u64, bool)> {
    let mut words = text.split_whitespace();
    let at = words.next()?.parse().ok()?;
    Some((at, words.next() == Some("waiting")))
}

fn last_restart<R: Runtime>(app: &AppHandle<R>) -> Option<(u64, bool)> {
    parse(&fs::read_to_string(file(app)?).ok()?)
}

/// Whether this start of fMess is a restart from here: its window shows, also
/// when fMess first started hidden at login (a restart keeps the arguments).
pub fn just_restarted<R: Runtime>(app: &AppHandle<R>) -> bool {
    last_restart(app).is_some_and(|(at, _)| now().saturating_sub(at) < RESTARTED_WITHIN_SECS)
}

/// Starts fMess again, unless that would cut off a call (its window is a popup)
/// or can't be noted. Returns whether it does.
fn restart<R: Runtime>(app: &AppHandle<R>, reason: &str) -> bool {
    if app.webview_windows().keys().any(|label| label.starts_with(POPUP_PREFIX)) {
        eprintln!("[fmess] not starting again with a call or popup open: {reason}");
        return false;
    }
    if !file(app).is_some_and(|file| fs::write(file, format!("{} waiting", now())).is_ok()) {
        return false;
    }
    eprintln!("[fmess] starting again: {reason}");
    app.request_restart();
    true
}

/// Called by the Messenger page: "started"; "in vain" when the last time
/// didn't help; or "not now", so soon after it or with a call open.
#[tauri::command]
pub fn restart_for_stuck_chats<R: Runtime>(app: AppHandle<R>, reason: String) -> &'static str {
    if let Some((at, waiting)) = last_restart(&app) {
        let ago = now().saturating_sub(at);
        if waiting && ago < RESTART_IN_VAIN_SECS {
            eprintln!("[fmess] not starting again, it didn't help: {reason}");
            return "in vain";
        }
        if ago < RESTART_EVERY_SECS {
            eprintln!("[fmess] not starting again so soon: {reason}");
            return "not now";
        }
    }
    if restart(&app, &reason) {
        "started"
    } else {
        "not now"
    }
}

/// An encrypted chat shows its messages: the last restart, if any, helped.
#[tauri::command]
pub fn chats_loaded<R: Runtime>(app: AppHandle<R>) {
    if let (Some((at, true)), Some(file)) = (last_restart(&app), file(&app)) {
        let _ = fs::write(file, at.to_string());
    }
}

/// The page says whether its encrypted chats are stuck, for the next Ctrl+R.
/// Kept here, as Reload must work with a page that no longer answers.
#[tauri::command]
pub fn chats_stuck(stuck: bool) {
    CHATS_STUCK.store(stuck, Ordering::Relaxed);
}

/// Reload was asked for: whether fMess starts again instead. Someone asked, so
/// it doesn't matter when it last did.
pub fn restart_instead_of_reload<R: Runtime>(app: &AppHandle<R>) -> bool {
    CHATS_STUCK.swap(false, Ordering::Relaxed) && restart(app, "Reload with encrypted chats stuck")
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn reads_the_last_restart() {
        assert_eq!(parse("1798168757"), Some((1798168757, false)));
        assert_eq!(parse("1798168757 waiting\n"), Some((1798168757, true)));
        assert_eq!(parse(""), None);
        assert_eq!(parse("soon"), None);
    }
}
