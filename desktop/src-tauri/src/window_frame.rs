//! On Windows the window has its native title bar, except in the full-window player: there the page
//! runs to the window's edges, with its own three buttons (WindowControls.tsx).
//!
//! The page always reaches the window's top, and the title bar lies over a strip it leaves free
//! there (`--native-title-bar`). So the bar comes and goes without the page moving or resizing,
//! which it would only catch up with some frames later.

use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{Manager, PhysicalPosition, PhysicalSize, Rect, WindowEvent};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
    Graphics::Dwm::{
        DWMWA_BORDER_COLOR, DWMWA_COLOR_DEFAULT, DWMWA_COLOR_NONE, DWMWA_USE_IMMERSIVE_DARK_MODE, DwmSetWindowAttribute,
    },
    UI::{
        HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
        Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
        WindowsAndMessaging::{
            CallWindowProcW, FindWindowExW, GCLP_WNDPROC, GWL_STYLE, GetClassLongPtrW, GetClientRect, GetParent,
            GetWindowLongW, IsZoomed, NCCALCSIZE_PARAMS,
            SM_CXPADDEDBORDER, SM_CYCAPTION, SM_CYSIZEFRAME, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER,
            SetWindowPos, WINDOWPOS, WM_NCCALCSIZE, WM_NCDESTROY, WM_SIZE, WM_WINDOWPOSCHANGING, WNDPROC, WS_CAPTION,
        },
    },
};

const SUBCLASS_ID: usize = 1;
static FRAMELESS: AtomicBool = AtomicBool::new(false);
/// The title bar is coming or going, which must not resize the page.
static CHANGING: AtomicBool = AtomicBool::new(false);

pub fn setup(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let window = app.get_webview_window("main").ok_or("Main window not found")?;
    let hwnd = window.hwnd()?.0;
    let page = page_window(hwnd);
    if page.is_null() || unsafe {
        SetWindowSubclass(hwnd, Some(window_proc), SUBCLASS_ID, 0) == 0
            || SetWindowSubclass(page, Some(page_proc), SUBCLASS_ID, 0) == 0
    } {
        return Err("Could not reach the top of the window".into());
    }
    let resized = window.clone();
    window.on_window_event(move |event| if matches!(event, WindowEvent::Resized(_)) { fit_page(&resized); });
    Ok(())
}

/// Shows or removes the title bar, and returns the height the page leaves free for it, in its own pixels.
/// The window keeps its size and place.
#[tauri::command]
pub fn set_title_bar(window: tauri::WebviewWindow, shown: bool, light: bool) -> Result<f64, String> {
    let hwnd = window.hwnd().map_err(|error| error.to_string())?.0;
    let border = if shown { DWMWA_COLOR_DEFAULT } else { DWMWA_COLOR_NONE };
    // Windows 10 refuses the border's color: it draws none.
    for (attribute, value) in [(DWMWA_USE_IMMERSIVE_DARK_MODE, u32::from(!light)), (DWMWA_BORDER_COLOR, border)] {
        unsafe { DwmSetWindowAttribute(hwnd, attribute as u32, (&raw const value).cast(), size_of::<u32>() as u32) };
    }
    // Before the change, which already asks the window procedures and window_size about it.
    if FRAMELESS.swap(!shown, Ordering::Relaxed) == shown {
        CHANGING.store(true, Ordering::Relaxed);
        let changed = window.set_decorations(shown);
        CHANGING.store(false, Ordering::Relaxed);
        changed.map_err(|error| error.to_string())?;
    }
    fit_page(&window);
    Ok(f64::from(title_bar_height(hwnd)) / window.scale_factor().map_err(|error| error.to_string())?)
}

/// How much taller the window's client area is now than under the title bar, in physical pixels.
pub fn title_bar_room(window: &tauri::Window) -> u32 {
    if !FRAMELESS.load(Ordering::Relaxed) { return 0; }
    window.hwnd().map_or(0, |hwnd| title_bar_height(hwnd.0).max(0) as u32)
}

/// The title bar's height, shown or not. A maximized window's sizing border is off the screen.
fn title_bar_height(hwnd: HWND) -> i32 {
    unsafe {
        let dpi = GetDpiForWindow(hwnd);
        let part = |metric| GetSystemMetricsForDpi(metric, dpi);
        let border = if IsZoomed(hwnd) != 0 { 0 } else { part(SM_CYSIZEFRAME) + part(SM_CXPADDEDBORDER) };
        part(SM_CYCAPTION) + border
    }
}

/// The page's place in the window's client area: from under the title bar, where there is one, to the bottom.
fn page_place(hwnd: HWND) -> RECT {
    let mut place = RECT::default();
    unsafe {
        GetClientRect(hwnd, &mut place);
        // Full screen has no title bar either.
        let titled = !FRAMELESS.load(Ordering::Relaxed) && GetWindowLongW(hwnd, GWL_STYLE) as u32 & WS_CAPTION == WS_CAPTION;
        if titled { place.top = -title_bar_height(hwnd); }
    }
    place
}

/// The window Wry keeps the webview in.
fn page_window(hwnd: HWND) -> HWND {
    unsafe { FindWindowExW(hwnd, std::ptr::null_mut(), windows_sys::core::w!("WRY_WEBVIEW"), std::ptr::null()) }
}

/// Sizes the webview in place of Wry, which would fit it to the client area alone.
fn fit_page(window: &tauri::WebviewWindow) {
    let Ok(hwnd) = window.hwnd() else { return };
    let place = page_place(hwnd.0);
    // Minimized, it has no size to follow.
    if place.right == 0 || place.bottom == 0 { return; }
    let _ = window.as_ref().set_bounds(Rect {
        position: PhysicalPosition::new(0, place.top).into(),
        size: PhysicalSize::new(place.right as u32, (place.bottom - place.top) as u32).into(),
    });
}

/// Keeps the webview's window in its place whoever moves it, so it is never seen anywhere else.
unsafe extern "system" fn page_proc(
    hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM, id: usize, _data: usize,
) -> LRESULT {
    unsafe {
        if message == WM_NCDESTROY { RemoveWindowSubclass(hwnd, Some(page_proc), id); }
        if message == WM_WINDOWPOSCHANGING {
            let position = &mut *(lparam as *mut WINDOWPOS);
            if position.flags & (SWP_NOMOVE | SWP_NOSIZE) != SWP_NOMOVE | SWP_NOSIZE {
                let place = page_place(GetParent(hwnd));
                position.flags &= !(SWP_NOMOVE | SWP_NOSIZE);
                (position.x, position.y, position.cx, position.cy) = (0, place.top, place.right, place.bottom - place.top);
            }
        }
        DefSubclassProc(hwnd, message, wparam, lparam)
    }
}

unsafe extern "system" fn window_proc(
    hwnd: HWND, message: u32, wparam: WPARAM, lparam: LPARAM, id: usize, _data: usize,
) -> LRESULT {
    unsafe {
        if message == WM_NCDESTROY { RemoveWindowSubclass(hwnd, Some(window_proc), id); }
        if message == WM_SIZE {
            // Only the page's place in the client area changed (page_proc sets it).
            if CHANGING.load(Ordering::Relaxed) {
                SetWindowPos(page_window(hwnd), std::ptr::null_mut(), 0, 0, 0, 0, SWP_NOZORDER | SWP_NOACTIVATE);
                return 0;
            }
            // Straight to Tao, past Wry's own handler: a page sized twice jumps while the window is resized.
            let tao: WNDPROC = std::mem::transmute(GetClassLongPtrW(hwnd, GCLP_WNDPROC));
            return CallWindowProcW(tao, hwnd, message, wparam, lparam);
        }
        // Without a title bar, Tao leaves the window's top row to the border, which would show as a black line without one.
        if message != WM_NCCALCSIZE || wparam == 0 || !FRAMELESS.load(Ordering::Relaxed) || IsZoomed(hwnd) != 0 {
            return DefSubclassProc(hwnd, message, wparam, lparam);
        }
        let area = &raw mut (*(lparam as *mut NCCALCSIZE_PARAMS)).rgrc[0];
        let top = (*area).top;
        let result = DefSubclassProc(hwnd, message, wparam, lparam);
        (*area).top = top;
        result
    }
}
