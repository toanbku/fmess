use std::{env, fmt::Write, fs, path::Path};

use base64::{engine::general_purpose::STANDARD, Engine};

fn main() {
    // The script fMess runs in the Messenger page is written in parts
    // (src/inject/), one per concern, sharing one function's scope; joined in
    // file-name order they make the script webview.rs puts in the page.
    let parts = Path::new("src/inject");
    println!("cargo:rerun-if-changed={}", parts.display());
    let mut files: Vec<_> = fs::read_dir(parts)
        .expect("src/inject holds the page script's parts")
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "js"))
        .collect();
    files.sort();
    let script: String = files
        .iter()
        .map(|file| fs::read_to_string(file).unwrap_or_else(|err| panic!("{}: {err}", file.display())))
        .collect();
    let out = env::var("OUT_DIR").expect("set by Cargo");
    let out = Path::new(&out);
    fs::write(out.join("inject.js"), script).expect("could not write the page script");
    share_theme_fonts(out);

    // Declaring the app's commands turns on access control for them, which the
    // Messenger page needs before it may call them (see capabilities/).
    tauri_build::try_build(
        tauri_build::Attributes::new()
            .app_manifest(tauri_build::AppManifest::new().commands(&[
                "notify",
                "clear_notifications",
                "set_unread_count",
                "set_viewer_open",
                "get_settings",
                "update_settings",
                "show_account_menu",
                "menu_shortcut",
                "sync_messenger_prefs",
                "set_pane_widths",
                "get_pinned_chats",
                "set_pinned_chats",
                "set_messenger_pref",
                "open_messenger_preferences",
                "test_notification",
                "open_settings",
                "list_themes",
                "add_theme",
                "remove_theme",
                "list_fonts",
                "add_font",
                "remove_font",
                "choose_app_icon",
                "reset_app_icon",
                "show_download",
                "check_for_updates",
                "restart_for_stuck_chats",
                "screen_on",
                "chats_stuck",
                "chats_loaded",
            ])),
    )
    .expect("failed to run tauri-build");
}

/// A theme carries its font inside, as text (a data: URL), and WhatsApp and
/// Google Chat carry the same one. The app keeps each font once, as bytes:
/// here the built-in themes get `{{font:N}}` in its place, and themes.rs puts
/// it back. The files in themes/ stay whole, to copy or to load in tests.
fn share_theme_fonts(out: &Path) {
    const START: &str = "data:font/woff2;base64,";
    println!("cargo:rerun-if-changed=themes");
    let dir = out.join("themes");
    fs::create_dir_all(&dir).expect("could not make the themes' folder");
    let mut files: Vec<_> = fs::read_dir("themes")
        .expect("themes holds the built-in themes")
        .filter_map(|entry| Some(entry.ok()?.path()))
        .filter(|path| path.extension().is_some_and(|ext| ext == "css"))
        .collect();
    files.sort();
    let mut fonts: Vec<Vec<u8>> = Vec::new();
    for file in files {
        let css = fs::read_to_string(&file).unwrap_or_else(|err| panic!("{}: {err}", file.display()));
        assert!(!css.contains("{{font:"), "{} has a mark meant for the build", file.display());
        let mut rest = css.as_str();
        let mut slim = String::with_capacity(css.len());
        while let Some(at) = rest.find(START) {
            let (before, url) = rest.split_at(at);
            let text = &url[START.len()..];
            let text = &text[..text.find(['"', '\'', ')']).expect("the font's data: URL ends")];
            slim.push_str(before);
            match STANDARD.decode(text) {
                // Only a font that comes back letter for letter.
                Ok(font) if STANDARD.encode(&font) == text => {
                    let index = fonts.iter().position(|known| *known == font).unwrap_or_else(|| {
                        fonts.push(font);
                        fonts.len() - 1
                    });
                    write!(slim, "{{{{font:{index}}}}}").expect("writes to a string");
                }
                _ => slim.push_str(&url[..START.len() + text.len()]),
            }
            rest = &url[START.len() + text.len()..];
        }
        slim.push_str(rest);
        fs::write(dir.join(file.file_name().expect("a file has a name")), slim).expect("could not write a theme");
    }
    let mut list = String::from("&[");
    for (index, font) in fonts.iter().enumerate() {
        fs::write(dir.join(format!("font-{index}.woff2")), font).expect("could not write a theme's font");
        write!(list, "include_bytes!(concat!(env!(\"OUT_DIR\"), \"/themes/font-{index}.woff2\")),").expect("writes to a string");
    }
    list.push(']');
    fs::write(dir.join("fonts.rs"), list).expect("could not list the themes' fonts");
}
