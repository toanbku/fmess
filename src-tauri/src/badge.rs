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
    let size = taskbar_badge_size();
    let icon = badge_rgba_sized(count, size)
        .map(|rgba| tauri::image::Image::new_owned(rgba, size, size));
    let _ = window.set_overlay_icon(icon);
}

#[cfg(target_os = "windows")]
fn taskbar_badge_size() -> u32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSMICON};
    // SAFETY: GetSystemMetrics is thread-safe and reads the current DPI small icon metric.
    let metric = unsafe { GetSystemMetrics(SM_CXSMICON) };
    metric.clamp(16, 64) as u32
}

#[cfg(any(target_os = "windows", test))]
const BADGE_SIZE: u32 = 16;

// A small bitmap font fallback keeps non-Windows unit tests (and any GDI
// failure fallback) self-contained without font dependencies.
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
fn badge_rgba_sized(count: i64, size: u32) -> Option<Vec<u8>> {
    if count <= 0 || size == 0 {
        return None;
    }
    #[cfg(target_os = "windows")]
    if let Some(rgba) = render_system_font_badge(count, size) {
        return Some(rgba);
    }
    Some(render_bitmap_badge(count, size))
}

#[cfg(target_os = "windows")]
fn render_system_font_badge(count: i64, size: u32) -> Option<Vec<u8>> {
    use std::ptr::null_mut;
    use windows_sys::Win32::{
        Foundation::RECT,
        Graphics::Gdi::{
            CreateCompatibleDC, CreateDIBSection, CreateFontIndirectW, DeleteDC, DeleteObject,
            DrawTextW, SelectObject, SetBkMode, SetTextColor, ANTIALIASED_QUALITY, BITMAPINFO,
            BITMAPINFOHEADER, BI_RGB, CLIP_DEFAULT_PRECIS, DEFAULT_CHARSET, DEFAULT_PITCH,
            DIB_RGB_COLORS, DT_CENTER, DT_NOPREFIX, DT_SINGLELINE, DT_VCENTER, FF_SWISS,
            FW_SEMIBOLD, LOGFONTW, OUT_TT_PRECIS, TRANSPARENT,
        },
        UI::WindowsAndMessaging::{
            SystemParametersInfoW, NONCLIENTMETRICSW, SPI_GETNONCLIENTMETRICS,
        },
    };

    let label = if count <= 9 {
        count.to_string()
    } else {
        "9+".to_string()
    };
    let wide: Vec<u16> = label.encode_utf16().chain(Some(0)).collect();

    let scale = 4u32;
    let hi = size.checked_mul(scale)?;
    let font_height = -((hi as f32 * if label.len() == 1 { 0.72 } else { 0.58 }).round() as i32);

    let mut lf: LOGFONTW = unsafe { std::mem::zeroed() };
    let mut got_system_font = false;
    unsafe {
        let mut ncm: NONCLIENTMETRICSW = std::mem::zeroed();
        ncm.cbSize = std::mem::size_of::<NONCLIENTMETRICSW>() as u32;
        if SystemParametersInfoW(
            SPI_GETNONCLIENTMETRICS,
            ncm.cbSize,
            (&mut ncm as *mut NONCLIENTMETRICSW).cast(),
            0,
        ) != 0
            && ncm.lfMessageFont.lfFaceName[0] != 0
        {
            lf = ncm.lfMessageFont;
            got_system_font = true;
        }
    }
    if !got_system_font {
        for (dst, ch) in lf.lfFaceName.iter_mut().zip("Segoe UI".encode_utf16()) {
            *dst = ch;
        }
    }
    lf.lfHeight = font_height;
    lf.lfWidth = 0;
    lf.lfEscapement = 0;
    lf.lfOrientation = 0;
    lf.lfItalic = 0;
    lf.lfUnderline = 0;
    lf.lfStrikeOut = 0;
    lf.lfWeight = FW_SEMIBOLD as i32;
    lf.lfCharSet = DEFAULT_CHARSET;
    lf.lfOutPrecision = OUT_TT_PRECIS;
    lf.lfClipPrecision = CLIP_DEFAULT_PRECIS;
    lf.lfQuality = ANTIALIASED_QUALITY;
    lf.lfPitchAndFamily = DEFAULT_PITCH | FF_SWISS;

    let mut mask = vec![0u8; (hi * hi) as usize];
    let mut min_x = hi;
    let mut min_y = hi;
    let mut max_x = 0u32;
    let mut max_y = 0u32;
    let mut found_ink = false;

    // SAFETY: All GDI objects are checked for null and restored/deleted before returning.
    unsafe {
        let hdc = CreateCompatibleDC(null_mut());
        if hdc.is_null() {
            return None;
        }

        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: hi as i32,
                biHeight: -(hi as i32), // top-down DIB
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [std::mem::zeroed()],
        };

        let mut bits: *mut core::ffi::c_void = null_mut();
        let hbm = CreateDIBSection(hdc, &bmi, DIB_RGB_COLORS, &mut bits, null_mut(), 0);
        if hbm.is_null() || bits.is_null() {
            if !hbm.is_null() {
                DeleteObject(hbm.cast());
            }
            DeleteDC(hdc);
            return None;
        }

        let old_bm = SelectObject(hdc, hbm.cast());
        let hfont = CreateFontIndirectW(&lf);
        if hfont.is_null() {
            SelectObject(hdc, old_bm);
            DeleteObject(hbm.cast());
            DeleteDC(hdc);
            return None;
        }
        let old_font = SelectObject(hdc, hfont.cast());

        let total_bytes = (hi * hi * 4) as usize;
        std::ptr::write_bytes(bits.cast::<u8>(), 0, total_bytes);
        SetBkMode(hdc, TRANSPARENT as i32);
        SetTextColor(hdc, 0x00FF_FFFF);

        let mut rect = RECT {
            left: 0,
            top: 0,
            right: hi as i32,
            bottom: hi as i32,
        };
        DrawTextW(
            hdc,
            wide.as_ptr(),
            -1,
            &mut rect,
            DT_CENTER | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
        );

        let src = std::slice::from_raw_parts(bits.cast::<u8>(), total_bytes);
        for y in 0..hi {
            let row = (y * hi) as usize;
            for x in 0..hi {
                // BGRA pixel on black background: red channel (offset +2) holds coverage.
                let lum = src[(row + x as usize) * 4 + 2];
                mask[row + x as usize] = lum;
                if lum > 8 {
                    found_ink = true;
                    min_x = min_x.min(x);
                    min_y = min_y.min(y);
                    max_x = max_x.max(x);
                    max_y = max_y.max(y);
                }
            }
        }

        SelectObject(hdc, old_font);
        SelectObject(hdc, old_bm);
        DeleteObject(hfont.cast());
        DeleteObject(hbm.cast());
        DeleteDC(hdc);
    }

    if !found_ink {
        return None;
    }

    let center = (hi as f32 - 1.0) / 2.0;
    let radius = center + 0.5;
    let ink_cx = (min_x as f32 + max_x as f32) / 2.0;
    let ink_cy = (min_y as f32 + max_y as f32) / 2.0;
    let shift_x = (ink_cx - center).round() as i32;
    let shift_y = (ink_cy - center).round() as i32;

    let mut hi_cov = vec![0.0f32; (hi * hi) as usize];
    let mut hi_alpha = vec![0.0f32; (hi * hi) as usize];
    for y in 0..hi {
        let sy = y as i32 + shift_y;
        for x in 0..hi {
            let sx = x as i32 + shift_x;
            let dist = ((x as f32 - center).powi(2) + (y as f32 - center).powi(2)).sqrt();
            let alpha = (radius - dist).clamp(0.0, 1.0);
            let idx = (y * hi + x) as usize;
            hi_alpha[idx] = alpha;
            if alpha <= 0.0 {
                continue;
            }
            let lum = if sx >= 0 && sx < hi as i32 && sy >= 0 && sy < hi as i32 {
                mask[(sy as u32 * hi + sx as u32) as usize]
            } else {
                0
            };
            hi_cov[idx] = (lum as f32 / 255.0).powf(0.8);
        }
    }

    // 4x4 premultiplied-alpha box filter down to native icon size.
    let samples = (scale * scale) as f32;
    let mut out_cov = vec![0.0f32; (size * size) as usize];
    let mut out_alpha = vec![0u8; (size * size) as usize];
    let mut peak_cov = 0.0f32;
    for dy in 0..size {
        for dx in 0..size {
            let mut sum_a = 0.0f32;
            let mut sum_ca = 0.0f32;
            for sy in 0..scale {
                for sx in 0..scale {
                    let idx = (((dy * scale + sy) * hi) + (dx * scale + sx)) as usize;
                    let a = hi_alpha[idx];
                    sum_a += a;
                    sum_ca += hi_cov[idx] * a;
                }
            }
            let out_idx = (dy * size + dx) as usize;
            let a_byte = ((sum_a / samples) * 255.0).round().clamp(0.0, 255.0) as u8;
            out_alpha[out_idx] = a_byte;
            if sum_a > 0.0 {
                let cov = sum_ca / sum_a;
                out_cov[out_idx] = cov;
                if a_byte == 255 {
                    peak_cov = peak_cov.max(cov);
                }
            }
        }
    }

    // Normalize against peak interior coverage so thin strokes stay crisp pure white at 16px.
    let norm = if peak_cov > 0.0 && peak_cov < 1.0 {
        1.0 / peak_cov
    } else {
        1.0
    };
    let mut out = vec![0u8; (size * size * 4) as usize];
    for i in 0..(size * size) as usize {
        let a = out_alpha[i];
        if a == 0 {
            continue;
        }
        let cov = (out_cov[i] * norm).clamp(0.0, 1.0);
        out[i * 4] = (0xE5 as f32 * (1.0 - cov) + 255.0 * cov).round() as u8;
        out[i * 4 + 1] = (0x39 as f32 * (1.0 - cov) + 255.0 * cov).round() as u8;
        out[i * 4 + 2] = (0x35 as f32 * (1.0 - cov) + 255.0 * cov).round() as u8;
        out[i * 4 + 3] = a;
    }

    Some(out)
}

#[cfg(any(target_os = "windows", test))]
fn render_bitmap_badge(count: i64, size: u32) -> Vec<u8> {
    let center = (size as f32 - 1.0) / 2.0;
    let mut rgba = Vec::with_capacity((size * size * 4) as usize);
    for y in 0..size {
        for x in 0..size {
            let distance = ((x as f32 - center).powi(2) + (y as f32 - center).powi(2)).sqrt();
            let alpha = ((center + 0.5 - distance).clamp(0.0, 1.0) * 255.0) as u8;
            rgba.extend_from_slice(&[0xE5, 0x39, 0x35, alpha]);
        }
    }

    if count <= 9 {
        draw_glyph(&mut rgba, size, &DIGITS[count as usize], 5, 3);
    } else {
        // Cap the label at 9+ to fit the 16px taskbar overlay.
        draw_glyph(&mut rgba, size, &DIGITS[9], 2, 3);
        draw_glyph(&mut rgba, size, &[0b000, 0b010, 0b111, 0b010, 0b000], 9, 3);
    }
    rgba
}

#[cfg(any(target_os = "windows", test))]
fn draw_glyph(rgba: &mut [u8], size: u32, glyph: &[u8; 5], x: usize, y: usize) {
    // Each bitmap cell is a 2x2 block of the 16px badge, stretched to `size`;
    // preserve the circle's alpha.
    let at = |cell: usize| cell * size as usize / BADGE_SIZE as usize;
    for (row, &bits) in glyph.iter().enumerate() {
        for col in 0..3 {
            if bits & (1 << (2 - col)) == 0 {
                continue;
            }
            for py in at(y + row * 2)..at(y + row * 2 + 2) {
                for px in at(x + col * 2)..at(x + col * 2 + 2) {
                    let offset = (py * size as usize + px) * 4;
                    rgba[offset..offset + 3].copy_from_slice(&[255, 255, 255]);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn badge_rgba(count: i64) -> Option<Vec<u8>> {
        badge_rgba_sized(count, BADGE_SIZE)
    }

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

    #[test]
    fn sized_badge_has_expected_dimensions_and_contrast() {
        let badge = badge_rgba_sized(3, 32).expect("renders 32x32 badge");
        assert_eq!(badge.len(), 32 * 32 * 4);
        assert_eq!(badge[3], 0);
        assert!(badge.chunks_exact(4).any(|p| p == [255, 255, 255, 255]));
    }
}
