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

fn since_last_restart<R: Runtime>(app: &AppHandle<R>) -> Option<u64> {
    let last = fs::read_to_string(file(app)?).ok()?.trim().parse().ok()?;
    Some(now().saturating_sub(last))
}

/// Whether this start of fMess is a restart from here: its window shows, also
/// when fMess first started hidden at login (a restart keeps the arguments).
pub fn just_restarted<R: Runtime>(app: &AppHandle<R>) -> bool {
    since_last_restart(app).is_some_and(|secs| secs < RESTARTED_WITHIN_SECS)
}

/// Starts fMess again, unless that would cut off a call (its window is a popup)
/// or can't be noted. Returns whether it does.
fn restart<R: Runtime>(app: &AppHandle<R>, reason: &str) -> bool {
    if app.webview_windows().keys().any(|label| label.starts_with(POPUP_PREFIX)) {
        eprintln!("[fmess] not starting again with a call or popup open: {reason}");
        return false;
    }
    if !file(app).is_some_and(|file| fs::write(file, now().to_string()).is_ok()) {
        return false;
    }
    eprintln!("[fmess] starting again: {reason}");
    app.request_restart();
    true
}

/// Called by the Messenger page. Returns false when fMess started again for
/// this too recently, or can't now.
#[tauri::command]
pub fn restart_for_stuck_chats<R: Runtime>(app: AppHandle<R>, reason: String) -> bool {
    if since_last_restart(&app).is_some_and(|secs| secs < RESTART_EVERY_SECS) {
        eprintln!("[fmess] not starting again so soon: {reason}");
        return false;
    }
    restart(&app, &reason)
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
