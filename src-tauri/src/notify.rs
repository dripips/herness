use tauri_plugin_notification::NotificationExt;

// Keep the lock screen free of task names, prompts, paths and command output.
fn notification_body(kind: &str) -> Result<&'static str, String> {
    match kind {
        "done" => Ok("Ответ готов."),
        "error" => Ok("Произошла ошибка. Откройте Herness для подробностей."),
        "question" => Ok("Агент ждёт вашего ответа."),
        "approval" => Ok("Агент запрашивает разрешение на действие."),
        "test" => Ok("Тестовое уведомление Herness."),
        _ => Err("Неизвестный тип уведомления.".into()),
    }
}

/// Called only after checking the user's opt-in. Success means queued, not delivered.
pub fn desktop_notify(app: &tauri::AppHandle, kind: &str) -> Result<(), String> {
    let body = notification_body(kind)?;
    app.notification()
        .builder()
        .title("Herness")
        .body(body)
        .show()
        .map_err(|_| "Не удалось передать уведомление системе.".to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fixed_text_for_supported_events() {
        for (kind, body) in [
            ("done", "Ответ готов."),
            (
                "error",
                "Произошла ошибка. Откройте Herness для подробностей.",
            ),
            ("question", "Агент ждёт вашего ответа."),
            ("approval", "Агент запрашивает разрешение на действие."),
            ("test", "Тестовое уведомление Herness."),
        ] {
            assert_eq!(notification_body(kind).unwrap(), body);
        }
    }

    #[test]
    fn rejects_unknown_events_without_echoing_input() {
        for kind in [
            "",
            "done: project",
            "error\n/private/path",
            "test ",
            "APPROVAL",
        ] {
            assert_eq!(
                notification_body(kind).unwrap_err(),
                "Неизвестный тип уведомления."
            );
        }
    }
}
