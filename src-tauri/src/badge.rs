use std::sync::atomic::{AtomicI64, Ordering};

use tauri::{Manager, Runtime, WebviewWindow};

use crate::{settings, MAIN_WINDOW};

/// The unread chat count inject.js last reported.
static UNREAD: AtomicI64 = AtomicI64::new(0);

/// Called by inject.js with the number of unread chats in the list. (The page
/// title counts Facebook's own notifications, so it can't be used.)
#[tauri::command]
pub fn set_unread_count<R: Runtime>(app: tauri::AppHandle<R>, count: i64) {
    #[cfg(debug_assertions)]
    eprintln!("[fmess] unread chats: {count}");
    UNREAD.store(count, Ordering::Relaxed);
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        refresh(&window);
    }
}

/// Shows the last reported count, or nothing when the badge is turned off.
pub fn refresh<R: Runtime>(window: &WebviewWindow<R>) {
    let count = if settings::current(window.app_handle()).badge {
        UNREAD.load(Ordering::Relaxed)
    } else {
        0
    };
    show(window, count);
}

#[cfg(not(target_os = "windows"))]
fn show<R: Runtime>(window: &WebviewWindow<R>, count: i64) {
    let _ = window.set_badge_count((count > 0).then_some(count));
}

/// Windows uses an overlay icon rather than a native numeric badge.
#[cfg(target_os = "windows")]
fn show<R: Runtime>(window: &WebviewWindow<R>, count: i64) {
    let icon = badge_rgba(count)
        .map(|rgba| tauri::image::Image::new_owned(rgba, BADGE_SIZE, BADGE_SIZE));
    let _ = window.set_overlay_icon(icon);
}

#[cfg(any(target_os = "windows", test))]
const BADGE_SIZE: u32 = 16;

// A small bitmap font keeps the 16px overlay legible without font dependencies.
#[cfg(any(target_os = "windows", test))]
const DIGITS: [[u8; 5]; 10] = [
    [0b111, 0b101, 0b101, 0b101, 0b111],
    [0b010, 0b110, 0b010, 0b010, 0b111],
    [0b111, 0b001, 0b111, 0b100, 0b111],
    [0b111, 0b001, 0b111, 0b001, 0b111],
    [0b101, 0b101, 0b111, 0b001, 0b001],
    [0b111, 0b100, 0b111, 0b001, 0b111],
    [0b111, 0b100, 0b111, 0b101, 0b111],
    [0b111, 0b001, 0b010, 0b010, 0b010],
    [0b111, 0b101, 0b111, 0b101, 0b111],
    [0b111, 0b101, 0b111, 0b001, 0b111],
];

#[cfg(any(target_os = "windows", test))]
fn badge_rgba(count: i64) -> Option<Vec<u8>> {
    if count <= 0 {
        return None;
    }
    let center = (BADGE_SIZE as f32 - 1.0) / 2.0;
    let mut rgba = Vec::with_capacity((BADGE_SIZE * BADGE_SIZE * 4) as usize);
    for y in 0..BADGE_SIZE {
        for x in 0..BADGE_SIZE {
            let distance = ((x as f32 - center).powi(2) + (y as f32 - center).powi(2)).sqrt();
            let alpha = ((center + 0.5 - distance).clamp(0.0, 1.0) * 255.0) as u8;
            rgba.extend_from_slice(&[0xE5, 0x39, 0x35, alpha]);
        }
    }

    if count <= 9 {
        draw_glyph(&mut rgba, &DIGITS[count as usize], 5, 3);
    } else {
        // Cap the label at 9+ to fit the 16px taskbar overlay.
        draw_glyph(&mut rgba, &DIGITS[9], 1, 3);
        draw_glyph(&mut rgba, &[0b000, 0b010, 0b111, 0b010, 0b000], 8, 3);
    }
    Some(rgba)
}

#[cfg(any(target_os = "windows", test))]
fn draw_glyph(rgba: &mut [u8], glyph: &[u8; 5], x: usize, y: usize) {
    // Each bitmap cell is drawn as a 2x2 block; preserve the circle's alpha.
    for (row, &bits) in glyph.iter().enumerate() {
        for col in 0..3 {
            if bits & (1 << (2 - col)) == 0 {
                continue;
            }
            for dy in 0..2 {
                for dx in 0..2 {
                    let px = x + col * 2 + dx;
                    let py = y + row * 2 + dy;
                    let offset = (py * BADGE_SIZE as usize + px) * 4;
                    rgba[offset..offset + 3].copy_from_slice(&[255, 255, 255]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn zero_or_negative_count_clears_overlay() {
        assert!(badge_rgba(0).is_none());
        assert!(badge_rgba(-1).is_none());
    }

    #[test]
    fn single_digit_badges_are_distinct() {
        let badges: Vec<_> = (1..=9).map(|count| badge_rgba(count).unwrap()).collect();
        for (i, badge) in badges.iter().enumerate() {
            assert_eq!(badge.len(), (BADGE_SIZE * BADGE_SIZE * 4) as usize);
            assert!(badge.chunks_exact(4).any(|p| p == [255, 255, 255, 255]));
            assert_eq!(badge[3], 0); // Transparent corner.
            assert!(!badges[..i].contains(badge));
        }
    }

    #[test]
    fn large_counts_share_the_overflow_badge() {
        let overflow = badge_rgba(10);
        assert_ne!(overflow, badge_rgba(9));
        assert_eq!(overflow, badge_rgba(i64::MAX));
    }
}
