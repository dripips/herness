//! Install the bundled relay on a dedicated host. The webview can request a
//! preflight and approve its short-lived plan, never supply shell commands.
use crate::{link, servers::Profile, Activity, Result};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use crypto_box::aead::{rand_core::RngCore, OsRng};
use serde::Deserialize;
use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{ipc::Channel, Manager};
use zeroize::Zeroizing;

const CHECK: &str = include_str!("../../relay/install/check.sh");
const INSTALL: &str = include_str!("../../relay/install/install.sh");
const ARCHIVE: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/relay.tar"));
const VERSION: &str = env!("CARGO_PKG_VERSION");
const INVALID: &str =
    "Укажи публичный IPv4 или домен сервера без пути. Проверь пользователя и порт SSH.";
const STALE: &str = "Проверь сервер заново. Предыдущая проверка больше не действует.";
const INTERRUPTED: &str =
    "Нет подтверждения от сервера. Проверь связь и состояние Relay перед повтором.";
const TTL: Duration = Duration::from_secs(600);

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
pub(crate) enum Request {
    Terms,
    Check {
        host: String,
        user: String,
        port: u16,
    },
    Install {
        plan: String,
        accepted: bool,
    },
    Verify {
        plan: String,
    },
}

struct Target {
    host: String,
    user: String,
    port: u16,
}

fn public_ipv4(ip: std::net::Ipv4Addr) -> bool {
    let [a, b, c, _] = ip.octets();
    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_documentation()
        || a == 0
        || a >= 224
        || matches!(
            (a, b, c),
            (100, 64..=127, _) | (192, 0, 0) | (192, 88, 99) | (198, 18..=19, _)
        ))
}

fn valid_host(host: &str) -> bool {
    if host.len() > 253 || !host.is_ascii() {
        return false;
    }
    if let Ok(ip) = host.parse::<std::net::Ipv4Addr>() {
        return public_ipv4(ip);
    }
    let Some((_, tld)) = host.rsplit_once('.') else {
        return false;
    };
    tld.len() >= 2
        && tld.bytes().all(|b| b.is_ascii_lowercase())
        && !matches!(
            tld,
            "local" | "localhost" | "internal" | "onion" | "test" | "example" | "invalid" | "arpa"
        )
        && host.split('.').all(|s| {
            (1..=63).contains(&s.len())
                && !s.starts_with('-')
                && !s.ends_with('-')
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        })
}

impl Target {
    fn new(host: String, user: String, port: u16) -> Result<Self> {
        let input = host.trim().to_ascii_lowercase();
        let host = input.strip_prefix("https://").unwrap_or(&input);
        let host = host.strip_suffix('/').unwrap_or(host);
        if !valid_host(host)
            || port == 0
            || !(1..=64).contains(&user.len())
            || !(user.as_bytes()[0].is_ascii_alphabetic() || user.starts_with('_'))
            || !user
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
        {
            return Err(INVALID.into());
        }
        Ok(Self {
            host: host.to_owned(),
            user,
            port,
        })
    }
    fn url(&self) -> String {
        format!("https://{}", self.host)
    }
    fn ssh(&self) -> Command {
        let mut ssh = Profile::openssh_base(false);
        ssh.args([
            "-T",
            "-oPreferredAuthentications=publickey",
            "-oPasswordAuthentication=no",
            "-oKbdInteractiveAuthentication=no",
            "-oServerAliveInterval=15",
            "-oServerAliveCountMax=3",
            "-oRemoteCommand=none",
            "-oEscapeChar=none",
            "-p",
        ])
        .arg(self.port.to_string())
        .arg(format!("{}@{}", self.user, self.host))
        .arg(if self.user == "root" {
            "exec /bin/bash --noprofile --norc -s"
        } else {
            "exec sudo -n -- /bin/bash --noprofile --norc -s"
        });
        ssh
    }
    fn script(&self, token: Option<&str>) -> Zeroizing<String> {
        // Only validated ASCII labels are interpolated. Credentials and
        // source files travel on stdin, never argv, env or a temporary file.
        let mut text = Zeroizing::new(format!(
            "set +x +v +a\nhn_host='{}'\nhn_version='{VERSION}'\n{}\n",
            self.host,
            CHECK.replace("\r\n", "\n")
        ));
        if let Some(key) = token {
            text.push_str("hn_token='");
            text.push_str(key);
            text.push_str("'\nhn_payload='");
            STANDARD.encode_string(ARCHIVE, &mut text);
            text.push_str("'\n");
            text.push_str(&INSTALL.replace("\r\n", "\n"));
            text.push('\n');
        }
        text
    }
}

fn message(code: &str) -> &'static str {
    match code {
        "host" => INVALID,
        "root" => "Для установки нужен root или пользователь с правом sudo без запроса пароля.",
        "os" => "Нужен отдельный сервер с Debian или Ubuntu.",
        "systemd" => "На сервере нужен работающий systemd.",
        "tools" => "На сервере нужны apt-get, tar, awk, coreutils и flock.",
        "busy" => "Установка на сервере уже выполняется. Дождись её завершения.",
        "existing" => "На сервере уже есть файлы или служба Relay. Установка остановлена.",
        "ports" => "Нужны свободные порты 80, 443 и 8787. Проверь службы на сервере.",
        "payload" => "Не удалось распаковать Relay. Проверь свободное место на сервере.",
        "docker" => "Проверь доступ к пакетам и образам, запуск и автозапуск Docker.",
        "build" => "Не удалось собрать Relay. Проверь место на диске и доступ к Docker Hub и npm.",
        "tls" => "Не удалось получить сертификат. Проверь адрес, DNS и доступ извне к порту 80.",
        "start" => "Не удалось запустить Relay, nginx или автопродление сертификата.",
        "verify" => "Проверка HTTPS или WebSocket на сервере не прошла.",
        "rollback" => {
            "Автоматическая очистка не завершена. Проверь службу и каталоги Herness на сервере."
        }
        _ => INTERRUPTED,
    }
}

// SSH can print arbitrary banners and remote diagnostics. Only recognized
// conditions and progress labels may cross the IPC boundary.
fn connection_error(diagnostic: &[u8]) -> &'static str {
    let text = String::from_utf8_lossy(diagnostic).to_ascii_lowercase();
    if text.contains("host identification has changed") || text.contains("offending ") {
        "Ключ сервера изменился. Сверь отпечаток с владельцем сервера перед подключением."
    } else if text.contains("host key verification") || text.contains("host key is known") {
        "Ключ хоста пока не подтверждён. Подключись через OpenSSH, сверь его отпечаток с данными провайдера и повтори проверку."
    } else if text.contains("permission denied") {
        "Сервер отклонил вход по ключу. Проверь пользователя, ключ и агент OpenSSH."
    } else if text.contains("sudo:") {
        message("root")
    } else {
        "Не удалось подключиться по SSH. Проверь адрес, порт и доступ по ключу."
    }
}

#[derive(PartialEq, Debug)]
enum Outcome {
    Ready,
    Existing,
    Done,
    Uncertain,
}

fn transcript(reader: impl Read, notify: impl Fn(&'static str)) -> (bool, bool, Option<String>) {
    let mut ready = false;
    let mut done = false;
    let mut failure = None;
    for line in BufReader::new(reader.take(32768))
        .lines()
        .map_while(std::result::Result::ok)
    {
        match line.as_str() {
            "HN:ready" => ready = true,
            "HN:docker" => notify("docker"),
            "HN:build" => notify("build"),
            "HN:tls" => notify("tls"),
            "HN:start" => notify("start"),
            "HN:done" => done = true,
            _ => {
                if let Some(code) = line.strip_prefix("HN:error:") {
                    failure = Some(code.to_owned());
                }
            }
        }
    }
    (ready, done, failure)
}

fn execute(
    mut ssh: Command,
    script: Zeroizing<String>,
    install: bool,
    timeout: Duration,
    notify: impl Fn(&'static str) + Send,
) -> Result<Outcome> {
    let mut child = ssh
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| "Не удалось запустить системный OpenSSH. Проверь установку клиента.")?;
    let mut input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let deadline = Instant::now() + timeout;
    std::thread::scope(|s| {
        let writer = s.spawn(move || input.write_all(script.as_bytes()).is_ok());
        let progress = s.spawn(move || transcript(output, notify));
        let errors = s.spawn(move || {
            let mut buf = Zeroizing::new(Vec::new());
            let _ = stderr.take(16384).read_to_end(&mut buf);
            buf
        });
        let success = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status.success(),
                Ok(None) if Instant::now() < deadline => {
                    std::thread::sleep(Duration::from_millis(70))
                }
                _ => {
                    let _ = child.kill();
                    let _ = child.wait();
                    break false;
                }
            }
        };
        let sent = writer.join().map_err(|_| INTERRUPTED)?;
        let (ready, done, failure) = progress.join().map_err(|_| INTERRUPTED)?;
        let diagnostic = errors.join().map_err(|_| INTERRUPTED)?;
        if let Some(code) = failure {
            if !install && code == "existing" {
                return Ok(Outcome::Existing);
            }
            return Err(message(&code).into());
        }
        if success && sent && ready && (!install || done) {
            return Ok(if install {
                Outcome::Done
            } else {
                Outcome::Ready
            });
        }
        if install && ready {
            return Ok(Outcome::Uncertain);
        }
        Err(connection_error(&diagnostic).into())
    })
}

fn run(target: &Target, key: Option<&str>, notify: &Progress) -> Result<Outcome> {
    notify("ssh");
    let limit = Duration::from_secs(if key.is_some() { 1200 } else { 35 });
    execute(
        target.ssh(),
        target.script(key),
        key.is_some(),
        limit,
        notify,
    )
}

type Progress<'a> = dyn Fn(&'static str) + Sync + 'a;
#[derive(Default)]
pub(crate) struct Setup(Mutex<Option<Plan>>);
struct Plan {
    target: Target,
    id: String,
    created: Instant,
    retry_key: Option<Zeroizing<String>>,
}

impl Setup {
    pub(crate) fn busy(&self) -> bool {
        matches!(self.0.try_lock(), Err(std::sync::TryLockError::WouldBlock))
    }
    fn operate(
        &self,
        req: Request,
        notify: &Progress,
        remote: impl FnOnce(&Target, Option<&str>, &Progress) -> Result<Outcome>,
        probe: impl FnOnce(&str, &str) -> Result<()>,
    ) -> Result<Value> {
        let mut state = self
            .0
            .try_lock()
            .map_err(|_| "Дождись завершения текущей проверки или установки.")?;
        let (id, install) = match req {
            Request::Terms => {
                return crate::forge::open_in_browser("https://letsencrypt.org/repository/")
            }
            Request::Check { host, user, port } => {
                *state = None;
                let target = Target::new(host, user, port)?;
                let url = target.url();
                match remote(&target, None, notify)? {
                    Outcome::Existing => return Ok(json!({"status":"existing","url":url})),
                    Outcome::Ready => (),
                    _ => return Err(INTERRUPTED.into()),
                }
                let mut bytes = [0u8; 16];
                OsRng
                    .try_fill_bytes(&mut bytes)
                    .map_err(|_| "Не удалось создать план.")?;
                let id = format!("{:032x}", u128::from_be_bytes(bytes));
                let reply = json!({"status":"ready","url":url,"plan":id});
                *state = Some(Plan {
                    target,
                    id,
                    created: Instant::now(),
                    retry_key: None,
                });
                return Ok(reply);
            }
            Request::Install {
                plan,
                accepted: true,
            } => (plan, true),
            Request::Install {
                accepted: false, ..
            } => return Err("Подтверди условия выдачи сертификата.".into()),
            Request::Verify { plan } => (plan, false),
        };
        if state
            .as_ref()
            .is_none_or(|p| p.id != id || p.retry_key.is_some() == install)
        {
            return Err(STALE.into());
        }
        let mut plan = state.take().ok_or(STALE)?;
        if plan.created.elapsed() > TTL {
            return Err(STALE.into());
        }
        let url = plan.target.url();
        let mut reply = json!({"url":url});
        let key = if let Some(token) = plan.retry_key.take() {
            token
        } else {
            let mut bytes = Zeroizing::new([0u8; 32]);
            OsRng
                .try_fill_bytes(&mut *bytes)
                .map_err(|_| "Не удалось создать ключ Relay.")?;
            let key = Zeroizing::new(URL_SAFE_NO_PAD.encode(&*bytes));
            let result = remote(&plan.target, Some(&key), notify)?;
            if !matches!(result, Outcome::Done | Outcome::Uncertain) {
                return Err(INTERRUPTED.into());
            }
            reply["token"] = json!(key.as_str());
            plan.created = Instant::now();
            key
        };
        notify("verify");
        if let Err(problem) = probe(&url, &key) {
            reply["status"] = json!("unverified");
            reply["warning"] = json!(problem);
            plan.retry_key = Some(key);
            *state = Some(plan);
        } else {
            reply["status"] = json!("installed");
        }
        Ok(reply)
    }
}

#[tauri::command]
pub(crate) async fn relay_setup(
    app: tauri::AppHandle,
    req: Request,
    events: Channel<String>,
) -> Result<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let activity = app.state::<Activity>();
        let _guard = activity.local_permission()?;
        app.state::<Setup>().operate(
            req,
            &|stage| {
                let _ = events.send(stage.to_owned());
            },
            run,
            link::verify_setup,
        )
    })
    .await
    .map_err(|_| INTERRUPTED)?
}

#[cfg(test)]
mod tests {
    use super::*;
    fn check() -> Request {
        Request::Check {
            host: "relay.example.com".into(),
            user: "service".into(),
            port: 2222,
        }
    }
    fn fake_plan(setup: &Setup) -> String {
        let v = setup
            .operate(
                check(),
                &|_| {},
                |t, key, _| {
                    assert_eq!(t.url(), "https://relay.example.com");
                    assert!(key.is_none());
                    assert!(setup.busy());
                    Ok(Outcome::Ready)
                },
                |_, _| panic!(),
            )
            .unwrap();
        assert_eq!(v["status"], "ready");
        assert!(v.get("token").is_none());
        v["plan"].as_str().unwrap().into()
    }
    fn install(id: &str) -> Request {
        Request::Install {
            plan: id.into(),
            accepted: true,
        }
    }

    #[test]
    fn only_a_literal_endpoint_and_the_fixed_installer_can_be_submitted() {
        let valid = Target::new(" HTTPS://Example.Com/ ".into(), "deploy".into(), 2222).unwrap();
        assert_eq!(valid.host, "example.com");
        assert!(valid_host("1.2.3.4"));
        for host in [
            "-v.foo",
            "0.0.0.0",
            "10.0.0.1",
            "127.1",
            "1.2.3.256",
            "127.0.0.1",
            "example.com:22",
            "foo.com/a",
            "bad\nname.com",
            "x.local",
            "user@a.com",
            "a..com",
            "https://user@example.com",
            "https://example.com?next=1",
            "xn--.com",
            "-oProxyCommand=x.example.com",
        ] {
            assert!(Target::new(host.into(), "root".into(), 22).is_err());
        }
        for user in ["", "-v", "x;y", "x\ny", "a b", "a@b"] {
            assert!(Target::new("a.io".into(), user.into(), 22).is_err());
        }
        for req in [
            json!({"op":"install","plan":"x","accepted":true,"command":"noop"}),
            json!({"op":"install","plan":"x","accepted":true,"host":"other.example.com"}),
            json!({"op":"check","host":"a.io","port":2222,"user":"deploy","password":"ignored"}),
        ] {
            assert!(serde_json::from_value::<Request>(req).is_err());
        }
        let ssh = valid.ssh();
        let args = ssh
            .get_args()
            .map(|s| s.to_str().unwrap())
            .collect::<Vec<_>>();
        assert!(args.contains(&"-oBatchMode=yes") && args.contains(&"-oStrictHostKeyChecking=yes"));
        assert_eq!(args[args.len() - 2], "deploy@example.com");
        assert!(args.last().unwrap().starts_with("exec sudo -n"));
        assert!(!valid.script(None).contains("hn_token="));
        assert!(ARCHIVE.len() < 360_000);
        let fixture = "a".repeat(43);
        assert!(valid.script(Some(&fixture)).contains(&fixture));
        assert!(!args.iter().any(|arg| arg.contains(&fixture)));
    }

    #[test]
    fn approval_expires_and_cannot_switch_servers_or_install_twice() {
        let setup = Setup::default();
        let old = fake_plan(&setup);
        let id = fake_plan(&setup);
        let rejected = |r| {
            setup
                .operate(r, &|_| {}, |_, _, _| panic!(), |_, _| panic!())
                .is_err()
        };
        assert!(rejected(install(&old)));
        assert!(rejected(Request::Install {
            plan: id.clone(),
            accepted: false
        }));
        assert!(rejected(Request::Verify { plan: id.clone() }));
        setup.0.lock().unwrap().as_mut().unwrap().created -= TTL;
        assert!(rejected(install(&id)));
        let id = fake_plan(&setup);
        let result = setup
            .operate(
                install(&id),
                &|_| {},
                |t, key, _| {
                    assert_eq!(t.port, 2222);
                    assert_eq!(key.unwrap().len(), 43);
                    Ok(Outcome::Done)
                },
                |url, _| {
                    assert_eq!(url, "https://relay.example.com");
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(result["status"], "installed");
        assert!(!result["token"].is_null());
        assert!(rejected(install(&id)));
    }

    #[test]
    fn existing_is_read_only_and_retry_never_runs_ssh() {
        let setup = Setup::default();
        let existing = setup
            .operate(
                check(),
                &|_| {},
                |_, key, _| {
                    assert!(key.is_none());
                    Ok(Outcome::Existing)
                },
                |_, _| panic!(),
            )
            .unwrap();
        assert_eq!(existing["status"], "existing");
        assert!(existing.get("plan").is_none());
        let id = fake_plan(&setup);
        let result = setup
            .operate(
                install(&id),
                &|_| {},
                |_, _, _| Ok(Outcome::Uncertain),
                |_, _| Err("DNS".into()),
            )
            .unwrap();
        assert_eq!(result["status"], "unverified");
        assert_eq!(result["warning"], "DNS");
        assert!(setup
            .operate(install(&id), &|_| {}, |_, _, _| panic!(), |_, _| panic!())
            .is_err());
        let retry = setup
            .operate(
                Request::Verify { plan: id },
                &|_| {},
                |_, _, _| panic!(),
                |url, key| {
                    assert_eq!(url, "https://relay.example.com");
                    assert!(key == result["token"]);
                    Ok(())
                },
            )
            .unwrap();
        assert_eq!(retry["status"], "installed");
        assert!(retry.get("token").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn stdin_transport_filters_remote_output_and_handles_disconnects() {
        let target = Target::new("example.com".into(), "root".into(), 22).unwrap();
        let events = Mutex::new(Vec::new());
        let run = |cmd: &str| {
            let mut ssh = Command::new("/bin/sh");
            ssh.args(["-c", cmd]);
            execute(
                ssh,
                target.script(Some(&"b".repeat(43))),
                true,
                Duration::from_secs(3),
                |s| events.lock().unwrap().push(s),
            )
        };
        assert_eq!(run("cat >/dev/null; echo HN:ready; echo HN:build; echo HN:tls; echo 'private fixture'; echo HN:done").unwrap(),Outcome::Done);
        assert_eq!(*events.lock().unwrap(), ["build", "tls"]);
        assert_eq!(
            run("cat >/dev/null; echo HN:ready; exit 255").unwrap(),
            Outcome::Uncertain
        );
        assert_eq!(
            run("cat >/dev/null; echo HN:error:tls; exit 1").unwrap_err(),
            message("tls")
        );
        assert!(!run("echo 'private fixture' >&2; exit 1")
            .unwrap_err()
            .contains("fixture"));
        assert!(run("cat >/dev/null; echo HN:done").is_err());
    }
}
