//! Global shortcuts, remappable at runtime from the settings window.

use std::collections::HashMap;
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Action name -> the key combination currently bound to it.
#[derive(Default)]
pub struct Bindings(Mutex<HashMap<String, Shortcut>>);

pub const DEFAULTS: [(&str, &str); 5] = [
    ("summon", "Control+Alt+KeyE"),
    ("fizzy", "Control+Alt+KeyR"),
    ("drain", "Control+Alt+KeyD"),
    ("clear", "Control+Alt+KeyC"),
    ("panic", "Control+Alt+KeyH"),
];

pub fn plugin() -> tauri::plugin::TauriPlugin<tauri::Wry> {
    tauri_plugin_global_shortcut::Builder::new()
        .with_handler(|app, shortcut, event| {
            let action = app
                .state::<Bindings>()
                .0
                .lock()
                .unwrap()
                .iter()
                .find(|(_, bound)| *bound == shortcut)
                .map(|(action, _)| action.clone());
            let Some(action) = action else { return };
            let pressed = event.state() == ShortcutState::Pressed;
            match action.as_str() {
                "panic" if pressed => crate::toggle_panic(app),
                "panic" => {}
                // Summoning repeats while held, so it needs both edges.
                "summon" | "fizzy" => {
                    let _ = app.emit(&action, pressed);
                }
                other if pressed => {
                    let _ = app.emit(other, ());
                }
                _ => {}
            }
        })
        .build()
}

/// Replace every binding. Returns, per action that could not be bound, why:
/// an unparseable combination or one another app already holds.
#[tauri::command]
pub fn set_shortcuts(
    app: AppHandle,
    bindings: State<Bindings>,
    shortcuts: HashMap<String, String>,
) -> HashMap<String, String> {
    let mut failed = HashMap::new();
    let mut bound = bindings.0.lock().unwrap();
    let _ = app.global_shortcut().unregister_all();
    bound.clear();
    for (action, keys) in shortcuts {
        if keys.is_empty() {
            continue;
        }
        match keys.parse::<Shortcut>() {
            Err(e) => {
                failed.insert(action, e.to_string());
            }
            Ok(shortcut) => {
                if bound.values().any(|other| *other == shortcut) {
                    failed.insert(action, "이미 다른 동작에 쓰이는 조합".into());
                } else if let Err(e) = app.global_shortcut().register(shortcut) {
                    failed.insert(action, e.to_string());
                } else {
                    bound.insert(action, shortcut);
                }
            }
        }
    }
    failed
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn default_bindings_parse_and_are_distinct() {
        let parsed: Vec<Shortcut> = DEFAULTS.iter().map(|(_, keys)| keys.parse().unwrap()).collect();
        for (i, a) in parsed.iter().enumerate() {
            for b in &parsed[i + 1..] {
                assert_ne!(a, b);
            }
        }
    }

    #[test]
    fn recorded_combinations_parse() {
        for keys in ["Shift+Super+KeyK", "Control+Shift+F5", "Alt+Space", "Control+Alt+Digit1"] {
            assert!(keys.parse::<Shortcut>().is_ok(), "{keys}");
        }
        assert!("Control+Alt+Nope".parse::<Shortcut>().is_err());
    }
}
