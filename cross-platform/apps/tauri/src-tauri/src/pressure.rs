//! Native macOS `NSEvent` pressure bridge for Tauri (`WKWebView`).
//!
//! macOS `WKWebView` frequently degrades graphics tablets (Wacom, Huion, XP-Pen) and Sidecar Apple
//! Pencil input into `PointerEvent`s with `pointerType: "mouse"` or flat `pressure: 0.5 / 0`, and
//! never exposes Force Touch trackpad `NSEventTypePressure` via standard `PointerEvent.pressure`.
//!
//! Installing an AppKit local event monitor lets us read the exact `NSEvent` pressure (matching the
//! native Swift `CanvasView`) *before* `WKWebView` forwards the event to the WebContent process,
//! and push it directly via `-[WKWebView evaluateJavaScript:completionHandler:]` on the main
//! thread so the JS state is updated ahead of the corresponding DOM `PointerEvent`.

#![cfg(target_os = "macos")]

use block2::RcBlock;
use objc2::{
    rc::{Retained, Weak},
    runtime::AnyObject,
    MainThreadMarker,
};
use objc2_app_kit::{NSEvent, NSEventMask, NSEventSubtype, NSEventType, NSWindow};
use objc2_foundation::NSString;
use objc2_web_kit::WKWebView;
use std::{cell::RefCell, ptr::NonNull};
use tauri::WebviewWindow;

/// Minimum pressure delta before pushing another `evaluateJavaScript` update during a drag.
/// 0.004 gives ~250 discrete levels (finer than `.inkboard`'s 0.01 persistence step) while
/// eliminating redundant JS evaluations when holding steady pressure.
const PRESSURE_EPSILON: f64 = 0.004;

/// Maximum gap (seconds) between a standalone `NSEventType::TabletPoint` and a subsequent
/// `LeftMouseDown` whose driver left `subtype == MouseEvent` instead of `TabletPoint`.
const RECENT_TABLET_WINDOW_SECS: f64 = 0.08;

/// Maximum gap (seconds) between an `NSEventType::Pressure` (`stage >= 1`) and `LeftMouseDown`
/// if macOS delivers the initial pressure event slightly ahead of mouse-down.
const RECENT_TRACKPAD_WINDOW_SECS: f64 = 0.05;

const MIN_TABLET_PRESSURE: f64 = 0.02;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PressureSource {
    Mouse,
    Tablet,
    Trackpad,
}

impl PressureSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Mouse => "mouse",
            Self::Tablet => "tablet",
            Self::Trackpad => "trackpad",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PressureUpdate {
    pub pressure: Option<f64>,
    pub source: PressureSource,
    pub down: bool,
    pub seq: u64,
}

impl PressureUpdate {
    pub fn to_js(self) -> String {
        let source = self.source.as_str();
        let down = self.down;
        let seq = self.seq;
        match self.pressure {
            Some(p) => format!(
                "window.__INKBOARD_NATIVE_PRESSURE__={{pressure:{p:.4},source:\"{source}\",down:{down},seq:{seq},updatedAt:performance.now()}};"
            ),
            None => format!(
                "window.__INKBOARD_NATIVE_PRESSURE__={{pressure:null,source:\"{source}\",down:{down},seq:{seq},updatedAt:performance.now()}};"
            ),
        }
    }
}

/// Normalises hardware tablet pressure to `[0.02, 1.0]` (mirrors Swift `CanvasView.pressure(of:)`).
pub fn clamp_tablet_pressure(raw: f32) -> f64 {
    if !raw.is_finite() {
        return 0.5;
    }
    (raw as f64).clamp(MIN_TABLET_PRESSURE, 1.0)
}

/// Maps AppKit Force Touch `stage` + `pressure` to `[0.25, 1.0]` (mirrors Swift
/// `CanvasView.pressureChange(with:)`).
pub fn map_trackpad_pressure(stage: isize, raw: f32) -> f64 {
    let p = if raw.is_finite() {
        (raw as f64).clamp(0.0, 1.0)
    } else {
        0.0
    };
    if stage >= 2 {
        0.85 + 0.15 * p
    } else {
        0.25 + 0.6 * p
    }
}

fn is_fractional_mouse_pressure(raw: f32) -> bool {
    raw.is_finite() && raw > 0.0 && raw < 0.999
}

/// Platform-independent event-to-pressure state machine driven by AppKit `NSEvent`s (unit-tested
/// directly without needing an Objective-C event loop).
#[derive(Debug, Default)]
pub struct PressureTracker {
    left_down: bool,
    /// True only when mouse down/drag events themselves carry tablet pressure (either via
    /// `NSEventSubtype::TabletPoint` or fractional pressure), so drivers that report pressure only
    /// via standalone `NSEventType::TabletPoint` don't get clobbered by `LeftMouseDragged(1.0)`.
    mouse_carries_tablet_pressure: bool,
    active_source: Option<PressureSource>,
    active_pressure: Option<f64>,
    last_tablet_ts: Option<f64>,
    last_tablet_pressure: Option<f64>,
    last_trackpad_ts: Option<f64>,
    last_trackpad_pressure: Option<f64>,
    tablet_in_proximity: bool,
    last_emitted: Option<(Option<f64>, PressureSource, bool)>,
    seq: u64,
}

impl PressureTracker {
    pub fn on_left_mouse_down(
        &mut self,
        is_tablet_subtype: bool,
        raw_pressure: f32,
        timestamp: f64,
    ) -> Option<PressureUpdate> {
        self.left_down = true;
        self.mouse_carries_tablet_pressure = false;

        if is_tablet_subtype || is_fractional_mouse_pressure(raw_pressure) {
            let p = clamp_tablet_pressure(raw_pressure);
            self.mouse_carries_tablet_pressure = true;
            self.last_tablet_ts = Some(timestamp);
            self.last_tablet_pressure = Some(p);
            return self.emit(Some(p), PressureSource::Tablet, true);
        }

        if let (Some(ts), Some(p)) = (self.last_tablet_ts, self.last_tablet_pressure) {
            if timestamp >= ts && (timestamp - ts) <= RECENT_TABLET_WINDOW_SECS {
                return self.emit(Some(p), PressureSource::Tablet, true);
            }
        }

        if let (Some(ts), Some(p)) = (self.last_trackpad_ts, self.last_trackpad_pressure) {
            if timestamp >= ts && (timestamp - ts) <= RECENT_TRACKPAD_WINDOW_SECS {
                return self.emit(Some(p), PressureSource::Trackpad, true);
            }
        }

        // Plain mouse click (or Force Touch click before its first `Pressure` event): clear any
        // prior tablet/trackpad pressure so plain mice always fall back to constant 0.6.
        self.emit(None, PressureSource::Mouse, true)
    }

    pub fn on_left_mouse_dragged(
        &mut self,
        is_tablet_subtype: bool,
        raw_pressure: f32,
        timestamp: f64,
    ) -> Option<PressureUpdate> {
        let fractional = self.active_source != Some(PressureSource::Trackpad)
            && is_fractional_mouse_pressure(raw_pressure);
        if is_tablet_subtype || fractional || self.mouse_carries_tablet_pressure {
            self.mouse_carries_tablet_pressure = true;
            let p = clamp_tablet_pressure(raw_pressure);
            self.last_tablet_ts = Some(timestamp);
            self.last_tablet_pressure = Some(p);
            return self.emit(Some(p), PressureSource::Tablet, true);
        }
        None
    }

    pub fn on_standalone_tablet_point(
        &mut self,
        raw_pressure: f32,
        timestamp: f64,
    ) -> Option<PressureUpdate> {
        if !raw_pressure.is_finite() {
            return None;
        }
        if raw_pressure > 0.0 || self.left_down {
            let p = clamp_tablet_pressure(raw_pressure);
            self.last_tablet_ts = Some(timestamp);
            self.last_tablet_pressure = Some(p);
            return self.emit(Some(p), PressureSource::Tablet, self.left_down);
        }
        // Hovering above the tablet (`pressure == 0` and button up): don't spam JS.
        None
    }

    pub fn on_pressure_change(
        &mut self,
        stage: isize,
        raw_pressure: f32,
        timestamp: f64,
    ) -> Option<PressureUpdate> {
        if stage >= 1 {
            let p = map_trackpad_pressure(stage, raw_pressure);
            self.last_trackpad_ts = Some(timestamp);
            self.last_trackpad_pressure = Some(p);
            return self.emit(Some(p), PressureSource::Trackpad, true);
        }
        // Stage 0 = Force Touch click released. Preserve the last trackpad pressure while marking
        // `down = false` so any trailing in-flight `pointermove` does not jump to `0.6`.
        self.last_trackpad_ts = None;
        self.last_trackpad_pressure = None;
        if self.active_source == Some(PressureSource::Trackpad) {
            return self.emit(self.active_pressure, PressureSource::Trackpad, false);
        }
        None
    }

    pub fn on_tablet_proximity(&mut self, entering: bool) -> Option<PressureUpdate> {
        self.tablet_in_proximity = entering;
        if !entering && !self.left_down {
            self.last_tablet_ts = None;
            self.last_tablet_pressure = None;
            if self.active_source == Some(PressureSource::Tablet) {
                return self.emit(None, PressureSource::Mouse, false);
            }
        }
        None
    }

    pub fn on_left_mouse_up(&mut self) -> Option<PressureUpdate> {
        self.left_down = false;
        self.mouse_carries_tablet_pressure = false;
        self.last_trackpad_ts = None;
        self.last_trackpad_pressure = None;
        let source = self.active_source.unwrap_or(PressureSource::Mouse);
        // Keep the last pressure for in-flight `pointermove` events (frontend ignores `down: false`
        // on new strokes and after a short grace window).
        let keep_pressure = if source == PressureSource::Mouse {
            None
        } else {
            self.active_pressure
        };
        self.emit(keep_pressure, source, false)
    }

    fn emit(
        &mut self,
        pressure: Option<f64>,
        source: PressureSource,
        down: bool,
    ) -> Option<PressureUpdate> {
        self.active_source = Some(source);
        self.active_pressure = pressure;

        if let Some((prev_p, prev_source, prev_down)) = self.last_emitted {
            let same_meta = prev_source == source && prev_down == down;
            let same_pressure = match (prev_p, pressure) {
                (None, None) => true,
                (Some(a), Some(b)) => (a - b).abs() < PRESSURE_EPSILON,
                _ => false,
            };
            if same_meta && same_pressure {
                return None;
            }
        }

        self.seq += 1;
        self.last_emitted = Some((pressure, source, down));
        Some(PressureUpdate {
            pressure,
            source,
            down,
            seq: self.seq,
        })
    }
}

thread_local! {
    static MONITOR: RefCell<Option<Retained<AnyObject>>> = const { RefCell::new(None) };
}

/// Installs the macOS `NSEvent` local monitor for `window`. Safe to call once during app setup.
pub fn install(window: &WebviewWindow) {
    let _ = window.with_webview(|platform_webview| {
        let Some(mtm) = MainThreadMarker::new() else {
            return;
        };
        let wk_ptr = platform_webview.inner() as *const WKWebView;
        let win_ptr = platform_webview.ns_window() as *const NSWindow;
        if wk_ptr.is_null() || win_ptr.is_null() {
            return;
        }

        // SAFETY: `with_webview` invokes this closure on the macOS main thread with valid
        // `WKWebView` and `NSWindow` pointers owned by wry/tao.
        let (weak_wk, weak_win) = unsafe { (Weak::new(&*wk_ptr), Weak::new(&*win_ptr)) };
        install_monitor(mtm, weak_wk, weak_win);
    });
}

fn install_monitor(mtm: MainThreadMarker, weak_wk: Weak<WKWebView>, weak_win: Weak<NSWindow>) {
    uninstall();

    let tracker = RefCell::new(PressureTracker::default());
    let mask = NSEventMask::LeftMouseDown
        | NSEventMask::LeftMouseDragged
        | NSEventMask::LeftMouseUp
        | NSEventMask::TabletPoint
        | NSEventMask::TabletProximity
        | NSEventMask::Pressure
        | NSEventMask::MouseCancelled;

    let handler = RcBlock::new(move |event_ptr: NonNull<NSEvent>| -> *mut NSEvent {
        // SAFETY: AppKit passes a valid `NSEvent` reference for the duration of the monitor
        // callback, and expects the same pointer returned to pass the event through untouched.
        let event = unsafe { event_ptr.as_ref() };

        let Some(main_win) = weak_win.load() else {
            return event_ptr.as_ptr();
        };
        if let Some(ev_win) = event.window(mtm) {
            if !std::ptr::eq(Retained::as_ptr(&ev_win), Retained::as_ptr(&main_win)) {
                return event_ptr.as_ptr();
            }
        } else if !main_win.isKeyWindow() {
            return event_ptr.as_ptr();
        }

        // Only call properties valid for each specific `NSEventType`: AppKit throws an
        // `NSInternalInconsistencyException` if e.g. `subtype` or `stage` is read on the wrong type.
        let update = {
            let mut state = tracker.borrow_mut();
            let ts = event.timestamp();
            match event.r#type() {
                NSEventType::LeftMouseDown => {
                    let is_tablet = event.subtype() == NSEventSubtype::TabletPoint;
                    state.on_left_mouse_down(is_tablet, event.pressure(), ts)
                }
                NSEventType::LeftMouseDragged => {
                    let is_tablet = event.subtype() == NSEventSubtype::TabletPoint;
                    state.on_left_mouse_dragged(is_tablet, event.pressure(), ts)
                }
                NSEventType::LeftMouseUp | NSEventType::MouseCancelled => {
                    state.on_left_mouse_up()
                }
                NSEventType::TabletPoint => state.on_standalone_tablet_point(event.pressure(), ts),
                NSEventType::Pressure => state.on_pressure_change(event.stage(), event.pressure(), ts),
                NSEventType::TabletProximity => state.on_tablet_proximity(event.isEnteringProximity()),
                _ => None,
            }
        };

        if let Some(update) = update {
            if let Some(wk) = weak_wk.load() {
                let js = NSString::from_str(&update.to_js());
                // SAFETY: Called on the macOS main thread on a live `WKWebView`; `None` completion
                // handler avoids callback allocation and queues JS evaluation ahead of the event.
                unsafe {
                    wk.evaluateJavaScript_completionHandler(&js, None);
                }
            }
        }

        event_ptr.as_ptr()
    });

    // SAFETY: Main thread verified above; `handler` returns `event_ptr` directly without altering
    // ownership, and the returned monitor token is retained until `uninstall()`.
    let monitor = unsafe { NSEvent::addLocalMonitorForEventsMatchingMask_handler(mask, &handler) };
    MONITOR.with(|slot| {
        *slot.borrow_mut() = monitor;
    });
}

/// Removes the installed macOS `NSEvent` local monitor, if any (called on app exit).
pub fn uninstall() {
    if MainThreadMarker::new().is_none() {
        return;
    }
    MONITOR.with(|slot| {
        if let Some(monitor) = slot.borrow_mut().take() {
            // SAFETY: `monitor` was returned by `addLocalMonitorForEventsMatchingMask_handler`.
            unsafe {
                NSEvent::removeMonitor(&monitor);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trackpad_curve_matches_native_canvas_view() {
        assert!((map_trackpad_pressure(1, 0.0) - 0.25).abs() < 1e-9);
        assert!((map_trackpad_pressure(1, 0.5) - 0.55).abs() < 1e-9);
        assert!((map_trackpad_pressure(1, 1.0) - 0.85).abs() < 1e-9);
        assert!((map_trackpad_pressure(2, 0.0) - 0.85).abs() < 1e-9);
        assert!((map_trackpad_pressure(2, 0.5) - 0.925).abs() < 1e-9);
        assert!((map_trackpad_pressure(2, 1.0) - 1.0).abs() < 1e-9);
    }

    #[test]
    fn tablet_subtype_down_drag_up_flow() {
        let mut t = PressureTracker::default();
        let down = t.on_left_mouse_down(true, 0.15, 10.0).unwrap();
        assert_eq!(down.source, PressureSource::Tablet);
        assert!(down.down);
        assert!((down.pressure.unwrap() - 0.15).abs() < 1e-6);

        // Sub-epsilon drag change is suppressed.
        assert!(t.on_left_mouse_dragged(true, 0.151, 10.01).is_none());

        // Real pressure change emits immediately.
        let drag = t.on_left_mouse_dragged(true, 0.72, 10.02).unwrap();
        assert_eq!(drag.source, PressureSource::Tablet);
        assert!(drag.down);
        assert!((drag.pressure.unwrap() - 0.72).abs() < 1e-6);

        // Mouse up preserves the last tablet pressure with `down: false` for in-flight moves.
        let up = t.on_left_mouse_up().unwrap();
        assert_eq!(up.source, PressureSource::Tablet);
        assert!(!up.down);
        assert!((up.pressure.unwrap() - 0.72).abs() < 1e-6);

        // Next plain mouse click resets pressure to null.
        let mouse = t.on_left_mouse_down(false, 1.0, 12.0).unwrap();
        assert_eq!(mouse.source, PressureSource::Mouse);
        assert!(mouse.down);
        assert_eq!(mouse.pressure, None);
        // Plain mouse dragging emits nothing.
        assert!(t.on_left_mouse_dragged(false, 1.0, 12.01).is_none());
    }

    #[test]
    fn standalone_tablet_point_driver_is_preserved_across_mouse_down() {
        let mut t = PressureTracker::default();
        // Hovering tablet point with 0 pressure does not emit.
        assert!(t.on_standalone_tablet_point(0.0, 1.0).is_none());

        // Driver posts standalone TabletPoint right before LeftMouseDown (subtype = MouseEvent).
        let pt = t.on_standalone_tablet_point(0.31, 2.0).unwrap();
        assert_eq!(pt.source, PressureSource::Tablet);
        assert!(!pt.down);

        let down = t.on_left_mouse_down(false, 1.0, 2.01).unwrap();
        assert_eq!(down.source, PressureSource::Tablet);
        assert!(down.down);
        assert!((down.pressure.unwrap() - 0.31).abs() < 1e-6);

        // Plain LeftMouseDragged(1.0) from such a driver must NOT clobber standalone pressure.
        assert!(t.on_left_mouse_dragged(false, 1.0, 2.015).is_none());

        // Subsequent standalone tablet point updates pressure while dragging.
        let mid = t.on_standalone_tablet_point(0.84, 2.02).unwrap();
        assert_eq!(mid.source, PressureSource::Tablet);
        assert!(mid.down);
        assert!((mid.pressure.unwrap() - 0.84).abs() < 1e-6);
        assert!(t.on_left_mouse_dragged(false, 1.0, 2.025).is_none());
    }

    #[test]
    fn fractional_pressure_without_tablet_subtype_is_captured() {
        let mut t = PressureTracker::default();
        let down = t.on_left_mouse_down(false, 0.28, 5.0).unwrap();
        assert_eq!(down.source, PressureSource::Tablet);
        assert!((down.pressure.unwrap() - 0.28).abs() < 1e-6);

        // Reaching full 1.0 during the same tablet stroke stays in Tablet mode.
        let firm = t.on_left_mouse_dragged(false, 1.0, 5.02).unwrap();
        assert_eq!(firm.source, PressureSource::Tablet);
        assert!((firm.pressure.unwrap() - 1.0).abs() < 1e-6);
    }

    #[test]
    fn force_touch_pressure_events_drive_trackpad_source() {
        let mut t = PressureTracker::default();
        let down = t.on_left_mouse_down(false, 1.0, 3.0).unwrap();
        assert_eq!(down.source, PressureSource::Mouse);
        assert_eq!(down.pressure, None);

        let p1 = t.on_pressure_change(1, 0.5, 3.005).unwrap();
        assert_eq!(p1.source, PressureSource::Trackpad);
        assert!(p1.down);
        assert!((p1.pressure.unwrap() - 0.55).abs() < 1e-6);

        // Mouse drag while Force Touch is active does not overwrite Trackpad source.
        assert!(t.on_left_mouse_dragged(false, 1.0, 3.01).is_none());

        let p2 = t.on_pressure_change(2, 0.5, 3.02).unwrap();
        assert_eq!(p2.source, PressureSource::Trackpad);
        assert!((p2.pressure.unwrap() - 0.925).abs() < 1e-6);

        // Stage 0 marks release while preserving the last pressure for trailing moves.
        let rel = t.on_pressure_change(0, 0.0, 3.03).unwrap();
        assert_eq!(rel.source, PressureSource::Trackpad);
        assert!(!rel.down);
        assert!((rel.pressure.unwrap() - 0.925).abs() < 1e-6);

        // Subsequent LeftMouseUp deduplicates against the already-emitted `down: false`.
        assert!(t.on_left_mouse_up().is_none());
    }

    #[test]
    fn js_payload_formats_cleanly() {
        let with_p = PressureUpdate {
            pressure: Some(0.425),
            source: PressureSource::Tablet,
            down: true,
            seq: 7,
        };
        assert_eq!(
            with_p.to_js(),
            "window.__INKBOARD_NATIVE_PRESSURE__={pressure:0.4250,source:\"tablet\",down:true,seq:7,updatedAt:performance.now()};"
        );

        let cleared = PressureUpdate {
            pressure: None,
            source: PressureSource::Mouse,
            down: true,
            seq: 8,
        };
        assert_eq!(
            cleared.to_js(),
            "window.__INKBOARD_NATIVE_PRESSURE__={pressure:null,source:\"mouse\",down:true,seq:8,updatedAt:performance.now()};"
        );
    }
}
