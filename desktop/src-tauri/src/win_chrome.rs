//! Windows title bar that blends into the console.
//!
//! The native caption (and its snap layouts, drag, min/max/close) stays; only
//! its colours change, through DWM: the caption takes `--bg-canvas`, the title
//! text the quiet secondary text colour, the 1px frame `--border-subtle`, and the
//! caption buttons follow the theme via immersive dark mode. Values mirror
//! `src/web-ui/design/tokens.css` (VERSE-DESIGN-V2 §2).
//!
//! Caption/text/border colours need Windows 11 (build 22000+); on Windows 10
//! DWM rejects those attributes and the call is a harmless no-op. Everywhere
//! other than Windows, [`apply`] does nothing.

use crate::window_state::ShellTheme;

/// (caption, title text, border) as 0xRRGGBB for a theme. PURE.
pub fn chrome_colors(theme: ShellTheme) -> (u32, u32, u32) {
    match theme {
        // --bg-canvas, --text-secondary, --border-subtle (dark)
        ShellTheme::Dark => (0x0b0b0d, 0xa1a1aa, 0x1f1f23),
        // light canvas --gray-50, --text-secondary --gray-600, --border-subtle
        ShellTheme::Light => (0xfafafa, 0x52525b, 0xececee),
    }
}

/// DWM wants COLORREF: 0x00BBGGRR. PURE.
pub fn colorref(rgb: u32) -> u32 {
    let r = (rgb >> 16) & 0xff;
    let g = (rgb >> 8) & 0xff;
    let b = rgb & 0xff;
    (b << 16) | (g << 8) | r
}

/// Recolour `window`'s native title bar for `theme`.
#[cfg(windows)]
pub fn apply<R: tauri::Runtime>(window: &tauri::WebviewWindow<R>, theme: ShellTheme) {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(hwnd: *mut c_void, attribute: u32, value: *const c_void, size: u32) -> i32;
    }
    const DWMWA_USE_IMMERSIVE_DARK_MODE: u32 = 20;
    const DWMWA_BORDER_COLOR: u32 = 34;
    const DWMWA_CAPTION_COLOR: u32 = 35;
    const DWMWA_TEXT_COLOR: u32 = 36;

    let Ok(hwnd) = window.hwnd() else {
        return;
    };
    let hwnd = hwnd.0 as *mut c_void;
    let (caption, text, border) = chrome_colors(theme);
    let dark: u32 = u32::from(theme == ShellTheme::Dark);
    let set = |attribute: u32, value: u32| unsafe {
        DwmSetWindowAttribute(hwnd, attribute, (&value as *const u32).cast(), std::mem::size_of::<u32>() as u32)
    };
    set(DWMWA_USE_IMMERSIVE_DARK_MODE, dark);
    set(DWMWA_CAPTION_COLOR, colorref(caption));
    set(DWMWA_TEXT_COLOR, colorref(text));
    set(DWMWA_BORDER_COLOR, colorref(border));
}

#[cfg(not(windows))]
pub fn apply<R: tauri::Runtime>(_window: &tauri::WebviewWindow<R>, _theme: ShellTheme) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colorref_swaps_red_and_blue() {
        assert_eq!(colorref(0x0b0b0d), 0x0d0b0b);
        assert_eq!(colorref(0x112233), 0x332211);
    }

    #[test]
    fn the_caption_is_the_canvas_the_page_paints() {
        for theme in [ShellTheme::Dark, ShellTheme::Light] {
            let (r, g, b, _) = theme.canvas_rgba();
            let canvas = (u32::from(r) << 16) | (u32::from(g) << 8) | u32::from(b);
            assert_eq!(chrome_colors(theme).0, canvas, "{theme:?} caption must match the window background");
        }
    }
}
