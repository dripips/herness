//! Authenticated device messages. The relay has mailbox IDs
//! and opaque boxes. Pairing, permissions and replay policy live in the app.
use base64::{engine::general_purpose::URL_SAFE_NO_PAD as B64, Engine};
use crypto_box::{
    aead::{rand_core::RngCore, Aead, OsRng},
    Nonce, PublicKey, SalsaBox, SecretKey,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;
use zeroize::{Zeroize, Zeroizing};

#[path = "link_lan.rs"]
mod lan;
#[path = "link_login.rs"]
mod login;
#[path = "link_stream.rs"]
mod stream;
pub use lan::{configure as configure_lan, stop as stop_lan};
pub use stream::watch;

static SETTINGS: Mutex<()> = Mutex::new(());
const FILE: &str = "link.json";
const STORAGE: &str = "Не удалось открыть или сохранить ключи связи на этом устройстве.";
const ADDRESS: &str = "Укажи адрес HTTPS без логина, пути и параметров.";
const OFFLINE: &str = "Не удалось подключиться к серверу. Проверь адрес и соединение.";
const PROTOCOL: &str = "Сервер связи вернул неверный ответ.";
const RECIPIENT: &str = "Проверь идентификатор другого устройства.";
const LIMIT: &str = "Сообщение слишком большое для отправки.";
const PAGE_SIZE: usize = 16;
const MAX_BOX: usize = 131_072;
const MAX_SEQ: u64 = (1 << 53) - 1;
const DOMAIN: &str = "herness-link-v1";
type Result<T> = std::result::Result<T, String>;

fn random<const N: usize>() -> Result<[u8; N]> {
    let mut bytes = [0; N];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| "Нет доступа к системному генератору случайных чисел.")?;
    Ok(bytes)
}

#[derive(Serialize, Deserialize)]
struct Relay {
    url: String,
    token: String,
}
impl Drop for Relay {
    fn drop(&mut self) {
        self.token.zeroize();
    }
}

#[derive(Serialize, Deserialize)]
struct Device {
    secret: [u8; 32],
    relay: Option<Relay>,
}
impl Drop for Device {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

fn origin(raw: &str) -> Result<String> {
    if raw.len() > 1024
        || raw.contains(['@', '?', '#', '\\', '%'])
        || raw.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(ADDRESS.into());
    }
    let (_, authority) = raw
        .strip_suffix('/')
        .unwrap_or(raw)
        .split_once("://")
        .ok_or(ADDRESS)?;
    let url = url::Url::parse(raw).map_err(|_| ADDRESS)?;
    // URL parsers also accept abbreviated and decimal IP addresses. Cleartext
    // development traffic requires the literal loopback spelling.
    let local = authority == "127.0.0.1"
        || authority
            .strip_prefix("127.0.0.1:")
            .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    if authority.contains('/')
        || authority.ends_with(':')
        || !url.has_host()
        || url.port() == Some(0)
        || !url.username().is_empty()
        || url.password().is_some()
        || !(url.scheme() == "https" || (url.scheme() == "http" && local))
    {
        return Err(ADDRESS.into());
    }
    Ok(url.origin().ascii_serialization())
}

fn check_token(token: &str) -> Result<()> {
    if !(32..=128).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return Err(
            "Проверь токен сервера. Допустимы 32–128 латинских букв, цифр, знаков «-» и «_»."
                .into(),
        );
    }
    Ok(())
}

// Windows uses the application data directory's inherited ACL and additionally
// protects the entire record with DPAPI for the current Windows user.
#[cfg(windows)]
fn dpapi(input: &mut [u8], protect: bool) -> Result<Zeroizing<Vec<u8>>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{Foundation::LocalFree, Security::Cryptography::*};
    let source = CRYPT_INTEGER_BLOB {
        cbData: input.len().try_into().map_err(|_| STORAGE)?,
        pbData: input.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: the source slice is live throughout the call. On success
    // Windows owns the output allocation until the matching LocalFree.
    unsafe {
        let ok = if protect {
            CryptProtectData(
                &source,
                null(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        } else {
            CryptUnprotectData(
                &source,
                null_mut(),
                null(),
                null(),
                null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out,
            )
        };
        if ok == 0 || out.pbData.is_null() {
            return Err(STORAGE.into());
        }
        let bytes = std::slice::from_raw_parts_mut(out.pbData, out.cbData as usize);
        let result = Zeroizing::new(bytes.to_vec());
        bytes.zeroize();
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

fn save(dir: &Path, device: &Device) -> Result<()> {
    let bytes = Zeroizing::new(serde_json::to_vec(device).map_err(|_| STORAGE)?);
    #[cfg(windows)]
    let bytes = {
        let mut plain = bytes;
        serde_json::to_vec(&B64.encode(dpapi(&mut plain, true)?.as_slice())).map_err(|_| STORAGE)?
    };
    let tmp = dir.join(format!(".link-{}.tmp", B64.encode(random::<16>()?)));
    let mut opts = File::options();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(&tmp).map_err(|_| STORAGE)?;
    let written = file.write_all(&bytes).and_then(|_| file.sync_all());
    drop(file);
    if written
        .and_then(|_| fs::rename(&tmp, dir.join(FILE)))
        .is_err()
    {
        let _ = fs::remove_file(tmp);
        return Err(STORAGE.into());
    }
    Ok(())
}

fn load(dir: &Path) -> Result<Device> {
    // Also cover concurrent first-use calls in this process. The application
    // holds its own cross-process workspace lock for the lifetime of the app.
    static INIT: Mutex<()> = Mutex::new(());
    let _guard = INIT.lock().map_err(|_| STORAGE)?;
    let mut opts = File::options();
    opts.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = match opts.open(dir.join(FILE)) {
        Ok(file) => file,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let device = Device {
                secret: random()?,
                relay: None,
            };
            save(dir, &device)?;
            return Ok(device);
        }
        Err(_) => return Err(STORAGE.into()),
    };
    let meta = file.metadata().map_err(|_| STORAGE)?;
    if !meta.is_file() || meta.len() > 16_384 {
        return Err(STORAGE.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 || meta.nlink() != 1 {
            return Err(STORAGE.into());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if meta.file_attributes()
            & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
            != 0
        {
            return Err(STORAGE.into());
        }
    }
    let mut bytes = Zeroizing::new(Vec::new());
    file.take(16_384)
        .read_to_end(&mut bytes)
        .map_err(|_| STORAGE)?;
    #[cfg(windows)]
    let bytes = {
        let encoded: String = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
        dpapi(&mut B64.decode(encoded).map_err(|_| STORAGE)?, false)?
    };
    let device: Device = serde_json::from_slice(&bytes).map_err(|_| STORAGE)?;
    if let Some(relay) = &device.relay {
        if origin(&relay.url)? != relay.url {
            return Err(STORAGE.into());
        }
        check_token(&relay.token)?;
    }
    Ok(device)
}

impl Device {
    fn id(&self) -> String {
        SecretKey::from(self.secret)
            .public_key()
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    fn info(&self) -> Value {
        json!({"id":self.id(),"url":self.relay.as_ref().map_or("",|r|r.url.as_str()),"configured":self.relay.is_some()})
    }

    fn channel(&self, peer: &str) -> Option<SalsaBox> {
        if peer.len() != 64
            || !peer
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
        {
            return None;
        }
        let mut key = [0u8; 32];
        for (i, b) in key.iter_mut().enumerate() {
            *b = u8::from_str_radix(&peer[2 * i..2 * i + 2], 16).ok()?;
        }
        let own = SecretKey::from(self.secret);
        if key == own.public_key().to_bytes() || key[31] & 0x80 != 0 {
            return None;
        }
        // Check the peer key using the library's contributory-behavior API
        // before passing it to the infallible SalsaBox constructor.
        let shared = x25519_dalek::StaticSecret::from(self.secret)
            .diffie_hellman(&x25519_dalek::PublicKey::from(key));
        if !shared.was_contributory() {
            return None;
        }
        Some(SalsaBox::new(&PublicKey::from(key), &own))
    }

    fn seal(&self, to: &str, data: &Value) -> Result<String> {
        let channel = self.channel(to).ok_or(RECIPIENT)?;
        let from = self.id();
        // Both directions use the same device pair. Authenticate the protocol
        // and both ordered identities *inside* the encrypted payload.
        let plain =
            Zeroizing::new(serde_json::to_vec(&(DOMAIN, &from, to, data)).map_err(|_| LIMIT)?);
        if plain.len() > MAX_BOX * 3 / 4 {
            return Err(LIMIT.into());
        }
        let nonce = Nonce::from(random::<24>()?);
        let encrypted = channel
            .encrypt(&nonce, plain.as_slice())
            .map_err(|_| LIMIT)?;
        let mut packet = nonce.to_vec();
        packet.extend(encrypted);
        let body = format!("v1.{from}.{}", B64.encode(packet));
        if body.len() > MAX_BOX {
            return Err(LIMIT.into());
        }
        Ok(body)
    }

    fn open(&self, body: &str) -> Option<(String, Value)> {
        if body.len() > MAX_BOX {
            return None;
        }
        let (sender, encoded) = body.strip_prefix("v1.")?.split_once('.')?;
        let packet = B64.decode(encoded).ok()?;
        let (nonce, ciphertext) = packet.split_at_checked(24)?;
        let channel = self.channel(sender)?;
        let plain = Zeroizing::new(channel.decrypt(Nonce::from_slice(nonce), ciphertext).ok()?);
        let (domain, from, to, data): (String, String, String, Value) =
            serde_json::from_slice(&plain).ok()?;
        (domain == DOMAIN && from == sender && to == self.id()).then_some((from, data))
    }
}

#[derive(Deserialize)]
struct Receipt {
    seq: u64,
}

#[derive(Deserialize)]
struct Message {
    seq: u64,
    #[serde(default)]
    body: Value,
}

#[derive(Deserialize)]
struct Page {
    messages: Vec<Message>,
}

fn client() -> &'static ureq::Agent {
    static CLIENT: LazyLock<ureq::Agent> = LazyLock::new(|| {
        // The ring provider supports our Windows gnullvm cross-build. It
        // does not negotiate hybrid post-quantum TLS key exchanges.
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let tls = ureq::tls::TlsConfig::builder()
            .unversioned_rustls_crypto_provider(provider.into())
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build();
        ureq::Agent::config_builder()
            .tls_config(tls)
            .proxy(None)
            .max_redirects(0)
            .http_status_as_error(false)
            .timeout_global(Some(Duration::from_secs(8)))
            .build()
            .into()
    });
    &CLIENT
}

impl Relay {
    fn post<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        data: Value,
        limit: u64,
    ) -> Result<T> {
        self.post_with_lifetime(path, data, limit, false)
    }
    fn post_with_lifetime<T: serde::de::DeserializeOwned>(
        &self,
        path: &str,
        data: Value,
        limit: u64,
        presence: bool,
    ) -> Result<T> {
        let mut auth = ureq::http::HeaderValue::from_str(&format!("Bearer {}", self.token))
            .map_err(|_| STORAGE)?;
        auth.set_sensitive(true);
        let mut request = client()
            .post(format!("{}{path}", self.url))
            .header("Authorization", auth)
            .header("Content-Type", "application/json");
        if presence {
            request = request.header("X-Herness-Lifetime", "presence");
        }
        let mut response = request
            .send(data.to_string().as_bytes())
            .map_err(|_| OFFLINE)?;
        match response.status().as_u16() {
            200 => {}
            401 | 403 => return Err("Сервер отклонил токен доступа.".into()),
            413 => return Err(LIMIT.into()),
            429 | 503 => return Err("Сервер занят. Повтори попытку позже.".into()),
            507 => return Err("Очередь сообщений на сервере заполнена.".into()),
            _ => return Err(PROTOCOL.into()),
        }
        let bytes = response
            .body_mut()
            .with_config()
            .limit(limit)
            .read_to_vec()
            .map_err(|_| PROTOCOL)?;
        serde_json::from_slice(&bytes).map_err(|_| PROTOCOL.into())
    }

    fn poll(&self, id: &str, after: u64) -> Result<Page> {
        // Even a malformed ASCII message may require JSON escaping.
        let mut page: Page = self.post(
            "/v1/poll",
            json!({"to":id,"after":after}),
            (PAGE_SIZE * MAX_BOX * 2 + 4096) as u64,
        )?;
        if page.messages.len() > PAGE_SIZE
            || page
                .messages
                .iter()
                .any(|m| !(1..=MAX_SEQ).contains(&m.seq))
        {
            return Err(PROTOCOL.into());
        }
        page.messages.sort_by_key(|m| m.seq);
        Ok(page)
    }
}

fn receive(device: &Device, page: Page, mut cursor: u64) -> Value {
    let start = cursor;
    let full = page.messages.len() == PAGE_SIZE;
    let mut messages = Vec::new();
    for msg in page.messages {
        if msg.seq <= cursor {
            continue;
        }
        // A corrupt message must not block later deliveries or prevent paging.
        cursor = msg.seq;
        if let Some((from, data)) = msg
            .body
            .as_str()
            .and_then(|b| device.open(b))
            .filter(|(_, data)| data.get("lanNonce").is_none() && data.get("lanSeq").is_none())
        {
            messages.push(json!({"seq":msg.seq,"from":from,"data":data}));
        }
    }
    let mut data = json!({"messages":messages,"cursor":cursor});
    // Sequence numbers are global. A large gap can come from other inboxes
    // and does not imply a full page that needs a follow-up HTTP request.
    if !full && cursor - start >= PAGE_SIZE as u64 {
        data["more"] = Value::Bool(false);
    }
    data
}

// Test a newly installed server independently of the current identity and pairs.
pub(crate) fn verify_setup(url: &str, token: &str) -> Result<()> {
    let url = origin(url)?;
    if !url.starts_with("https://") {
        return Err(ADDRESS.into());
    }
    check_token(token)?;
    let inbox = random::<32>()?
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    let relay = Relay {
        url,
        token: token.to_owned(),
    };
    relay
        .poll(&inbox, 0)
        .map_err(|_| "Проверь DNS, доступность HTTPS на порту 443 и сертификат сервера.")?;
    stream::probe(&relay, &inbox)
        .map_err(|_| "HTTPS работает. Проверь передачу WebSocket на /v1/events.".into())
}

pub fn call(dir: &Path, req: Value) -> Result<Value> {
    const DISCONNECTED: &str = "Сначала подключи сервер связи.";
    const INVALID: &str = "Проверь параметры сообщения.";
    let op = req["op"].as_str().ok_or(INVALID)?;
    // Serialize setting changes including the online check. Regular sends
    // and polls do not hold this lock while waiting for the network.
    let _change = matches!(op, "configure" | "login" | "reauth" | "clear")
        .then(|| SETTINGS.lock().map_err(|_| STORAGE))
        .transpose()?;
    let mut device = load(dir)?;
    match op {
        "info" => Ok(device.info()),
        "configure" | "login" | "reauth" => {
            let url = origin(req["url"].as_str().ok_or(ADDRESS)?)?;
            if op == "reauth" && device.relay.as_ref().is_none_or(|r| r.url != url) {
                return Err("Для продления входа нужен текущий адрес Relay.".into());
            }
            let token = if op == "configure" {
                let token = req["token"].as_str().unwrap_or_default();
                check_token(token)?;
                token.to_owned()
            } else {
                login::authenticate(&url, &device.id(), &req)?
            };
            let relay = Relay { url, token };
            relay.poll(&device.id(), 0)?;
            device.relay = Some(relay);
            save(dir, &device)?;
            if op != "reauth" {
                lan::stop()?;
            }
            stream::stop()?;
            Ok(device.info())
        }
        "clear" => {
            device.relay = None;
            save(dir, &device)?;
            lan::stop()?;
            stream::stop()?;
            Ok(device.info())
        }
        "send" => {
            let relay = device.relay.as_ref().ok_or(DISCONNECTED)?;
            let to = req["to"].as_str().ok_or(RECIPIENT)?;
            let data = req.get("data").ok_or(INVALID)?;
            if lan::try_send(&device, to, data)? {
                return Ok(json!({"lan":true}));
            }
            let body = device.seal(to, data)?;
            let receipt: Receipt = relay.post_with_lifetime(
                "/v1/send",
                json!({"to":to,"body":body}),
                4096,
                req["data"]["type"] == "hello"
                    || req["data"]["type"] == "deskResult"
                        && req["data"]["action"]
                            .as_str()
                            .is_some_and(|s| s.starts_with("pty")),
            )?;
            if !(1..=MAX_SEQ).contains(&receipt.seq) {
                return Err(PROTOCOL.into());
            }
            Ok(json!({"seq":receipt.seq}))
        }
        "poll" => {
            let relay = device.relay.as_ref().ok_or(DISCONNECTED)?;
            let after = req["after"]
                .as_u64()
                .filter(|n| *n <= MAX_SEQ)
                .ok_or(INVALID)?;
            let page = stream::poll(relay, &device.id(), after)?;
            Ok(receive(&device, page, after))
        }
        _ => Err(INVALID.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader};
    use std::path::PathBuf;

    const TOKEN: &str = "local-test-token_not-for-production-12345";

    struct Temp(PathBuf);
    impl Temp {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!(
                "herness-link-{}",
                B64.encode(random::<16>().unwrap())
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
        fn request(&self, req: Value) -> Value {
            call(&self.0, req).unwrap()
        }
    }
    impl Drop for Temp {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    #[test]
    fn validates_exact_origin_and_token_before_any_request() {
        assert_eq!(
            origin("https://Example.org:443/").unwrap(),
            "https://example.org"
        );
        assert_eq!(
            origin("http://127.0.0.1:8787").unwrap(),
            "http://127.0.0.1:8787"
        );
        for bad in [
            "http://localhost",
            "http://127.1",
            "http://2130706433",
            "http://127.0.0.1.",
            "http://127.0.0.1:0",
            "http://127.0.0.1.example.org",
            "https://127.0.0.1:bad",
            "https://@example.org",
            "https://user:pw@example.org",
            "https://example.org/?token=test",
            "https://example.org/#x",
            "https://example.org/a/..",
            "https://example.org\\@test",
            "file:///tmp",
            "https:///test",
            "https://test\nhost",
        ] {
            assert!(origin(bad).is_err(), "{bad}");
        }
        for bad in [
            "test",
            &"x".repeat(129),
            &format!("{TOKEN}\r\nextra"),
            &format!("{TOKEN}="),
        ] {
            assert!(check_token(bad).is_err());
        }
        assert!(check_token(TOKEN).is_ok());
    }

    #[test]
    fn one_persistent_identity_and_no_credentials_in_info() {
        let tmp = Temp::new();
        let keys = std::thread::scope(|scope| {
            let jobs: Vec<_> = (0..5)
                .map(|_| scope.spawn(|| tmp.request(json!({"op":"info"}))))
                .collect();
            jobs.into_iter()
                .map(|j| j.join().unwrap())
                .collect::<Vec<_>>()
        });
        assert!(keys.iter().all(|v| v == &keys[0]));
        let id = keys[0]["id"].as_str().unwrap();
        assert_eq!(id.len(), 64);
        assert_eq!(keys[0], json!({"id":id,"url":"","configured":false}));
        assert_eq!(tmp.request(json!({"op":"clear"})), keys[0]);
        let file = tmp.0.join(FILE);
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            assert_eq!(file.metadata().unwrap().mode() & 0o777, 0o600);
        }
        fs::write(&file, b"broken").unwrap();
        assert!(call(&tmp.0, json!({"op":"info"})).is_err());
        assert_eq!(fs::read(file).unwrap(), b"broken");
    }

    #[cfg(unix)]
    #[test]
    fn private_state_refuses_file_aliases() {
        use std::os::unix::fs::symlink;
        let a = Temp::new();
        let b = Temp::new();
        load(&a.0).unwrap();
        symlink(a.0.join(FILE), b.0.join(FILE)).unwrap();
        assert!(load(&b.0).is_err());
        fs::remove_file(b.0.join(FILE)).unwrap();
        fs::hard_link(a.0.join(FILE), b.0.join(FILE)).unwrap();
        assert!(load(&b.0).is_err());
    }

    #[test]
    fn round_trip_binds_sender_recipient_and_protocol_and_skips_bad_entries() {
        let new_device = || Device {
            secret: random().unwrap(),
            relay: None,
        };
        let (a, b, c) = (new_device(), new_device(), new_device());
        let data = json!({"prompt":"Сверь оплату заказа","project":"payment-demo"});
        let body = a.seal(&b.id(), &data).unwrap();
        assert!(!body.contains("payment-demo"));
        assert_ne!(body, a.seal(&b.id(), &data).unwrap());
        assert_eq!(b.open(&body).unwrap(), (a.id(), data.clone()));
        assert!(a.open(&body).is_none());
        assert!(c.open(&body).is_none());
        assert!(a.open(&body.replace(&a.id(), &b.id())).is_none());
        assert!(b.open(&body.replace(&a.id(), &c.id())).is_none());
        assert!(b.open(&body.replacen("v1.", "v2.", 1)).is_none());
        for bad in [
            "00".repeat(32),
            a.id(),
            b.id().to_uppercase(),
            "../wrong".into(),
        ] {
            assert!(a.seal(&bad, &data).is_err());
        }
        assert!(a.seal(&b.id(), &json!("x".repeat(MAX_BOX))).is_err());
        let page = Page {
            messages: vec![
                Message {
                    seq: 5,
                    body: json!(body),
                },
                Message {
                    seq: 6,
                    body: json!("garbage"),
                },
                Message {
                    seq: 7,
                    body: json!(body),
                },
                Message {
                    seq: 8,
                    body: json!(&body[..body.len() - 3]),
                },
            ],
        };
        assert_eq!(
            receive(&b, page, 5),
            json!({"cursor":8,"messages":[{"seq":7,"from":a.id(),"data":data}]})
        );
    }

    #[test]
    fn refuses_redirect_and_does_not_replace_an_existing_connection() {
        use std::net::TcpListener;
        let tmp = Temp::new();
        let mut device = load(&tmp.0).unwrap();
        device.relay = Some(Relay {
            url: "https://original.invalid".into(),
            token: TOKEN.into(),
        });
        save(&tmp.0, &device).unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let destination = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = destination.local_addr().unwrap();
        let responder = std::thread::spawn(move || {
            let (mut client, _) = listener.accept().unwrap();
            client
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut reader = BufReader::new(&client);
            let mut line = String::new();
            let mut length = 0;
            loop {
                line.clear();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                if let Some(size) = line.to_lowercase().strip_prefix("content-length:") {
                    length = size.trim().parse::<usize>().unwrap();
                }
            }
            reader.read_exact(&mut vec![0; length]).unwrap();
            write!(client,"HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{address}/redirect\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").unwrap();
        });
        let error = call(&tmp.0, json!({"op":"configure","url":url,"token":TOKEN})).unwrap_err();
        responder.join().unwrap();
        assert!(!error.contains(TOKEN));
        destination.set_nonblocking(true).unwrap();
        assert_eq!(
            destination.accept().unwrap_err().kind(),
            std::io::ErrorKind::WouldBlock
        );
        assert_eq!(tmp.request(json!({"op":"info"})), device.info());
    }

    #[test]
    #[ignore = "uses the repository's Node.js relay on 127.0.0.1 with an in-memory database"]
    fn two_clients_against_the_local_node_relay() {
        use std::process::{Child, Command, Stdio};
        struct Server(Child);
        impl Drop for Server {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }
        let source = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join(file!())
            .canonicalize()
            .unwrap();
        let script = source.parent().unwrap().join("../../relay/server.mjs");
        let mut server = Server(
            Command::new("node")
                .arg(script)
                .env_remove("NODE_OPTIONS")
                .env("HERNESS_TOKEN", TOKEN)
                .env("HERNESS_DB", ":memory:")
                .env("HERNESS_PORT", "0")
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap(),
        );
        let mut url = String::new();
        BufReader::new(server.0.stdout.take().unwrap())
            .read_line(&mut url)
            .unwrap();
        let url = url.trim();
        assert!(url.starts_with("http://127.0.0.1:"));
        let (a, b) = (Temp::new(), Temp::new());
        let config = json!({"op":"configure","url":url,"token":TOKEN});
        let sender = a.request(config.clone());
        // A setup probe must not replace a configured connection or the
        // active stream. Only the fixture itself can use HTTP loopback.
        assert!(verify_setup(url, TOKEN).is_err());
        let target = Relay {
            url: url.into(),
            token: TOKEN.into(),
        };
        let inbox = "1".repeat(64);
        target.poll(&inbox, 0).unwrap();
        stream::probe(&target, &inbox).unwrap();
        let receiver = b.request(config);
        assert_ne!(sender["id"], receiver["id"]);
        assert_eq!(
            sender,
            json!({"id":sender["id"],"url":url,"configured":true})
        );
        assert!(call(
            &b.0,
            json!({"op":"configure","url":url,"token":"z".repeat(32)})
        )
        .is_err());
        let poll = |after: u64| b.request(json!({"op":"poll","after":after}));
        let data = json!({"name":"Заказ","body":"hello"});
        let receipt = a.request(json!({"op":"send","to":receiver["id"],"data":data}));
        assert_eq!(receipt, json!({"seq":1}));
        let relay = Relay {
            url: url.into(),
            token: TOKEN.into(),
        };
        let page = relay.poll(receiver["id"].as_str().unwrap(), 0).unwrap();
        assert!(!page.messages[0].body.to_string().contains("hello"));
        let _: Receipt = relay
            .post("/v1/send", json!({"to":receiver["id"],"body":"bad"}), 4096)
            .unwrap();
        assert_eq!(
            poll(0),
            json!({"cursor":2,"messages":[{"seq":1,"from":sender["id"],"data":data}]})
        );
        assert_eq!(poll(2), json!({"cursor":2,"messages":[]}));
        b.request(json!({"op":"send","to":sender["id"],"data":"Готово"}));
        let reply = a.request(json!({"op":"poll","after":0}));
        assert_eq!(
            reply,
            json!({"cursor":3,"messages":[{"seq":3,"from":receiver["id"],"data":"Готово"}]})
        );
        assert_eq!(
            a.request(json!({"op":"clear"})),
            json!({"id":sender["id"],"url":"","configured":false})
        );
        assert!(call(&a.0, json!({"op":"poll","after":0})).is_err());
    }
}
