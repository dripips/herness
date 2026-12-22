use super::*;

// The only persistent credential returned to the native link store is the
// expiring bearer. Neither the bearer nor the verifier is returned to the UI.
fn post(url: &str, path: &str, data: &[u8]) -> Result<Value> {
    let mut res = client()
        .post(format!("{url}/v1/{path}"))
        .header("Content-Type", "application/json")
        .send(data)
        .map_err(|_| OFFLINE)?;
    match res.status().as_u16() {
        200 => {}
        429 => return Err("Слишком много попыток. Попробуй позже.".into()),
        401 | 404 if path == "challenge" => {
            return Err("Вход по паролю не настроен. Используй ключ или обнови Relay.".into())
        }
        401 | 403 => return Err("Вход не выполнен. Проверь логин и пароль.".into()),
        _ => return Err(PROTOCOL.into()),
    }
    let bytes = Zeroizing::new(
        res.body_mut()
            .with_config()
            .limit(4096)
            .read_to_vec()
            .map_err(|_| PROTOCOL)?,
    );
    serde_json::from_slice(&bytes).map_err(|_| PROTOCOL.into())
}

pub(super) fn authenticate(url: &str, _id: &str, req: &Value) -> Result<String> {
    let login = req["login"].as_str().unwrap_or("").trim();
    let password = req["password"].as_str().unwrap_or("");
    if login.is_empty() || login.len() > 64 || password.is_empty() || password.len() > 1024 {
        return Err("Проверь логин и пароль.".into());
    }
    let reply = post(url, "challenge", b"{}")?;
    let challenge = reply["challenge"]
        .as_str()
        .filter(|v| !v.is_empty() && v.len() <= 256)
        .ok_or(PROTOCOL)?;
    #[derive(Serialize)]
    struct Credentials<'a> {
        challenge: &'a str,
        login: &'a str,
        password: &'a str,
    }
    let json = Zeroizing::new(
        serde_json::to_vec(&Credentials {
            challenge,
            login,
            password,
        })
        .map_err(|_| PROTOCOL)?,
    );
    let mut result = post(url, "login", &json)?;
    match result["token"].take() {
        Value::String(token) => {
            check_token(&token)?;
            Ok(token)
        }
        _ => Err(PROTOCOL.into()),
    }
}
