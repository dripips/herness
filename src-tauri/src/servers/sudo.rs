//! Single-use password input for a managed SSH invocation. A terminal
//! transcript or a model response can never request a credential.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use zeroize::Zeroizing;

const CLOSED: &str =
    "Разрешение sudo изменилось. Проверь профиль и доступ к паролю на этом компьютере.";
const FAILED: &str =
    "Не удалось выполнить команду sudo. Проверь права, пароль и поддержку sudo -S без терминала.";
const SIMPLE: &str = "Для автоподстановки введи одну команду sudo без параметров самого sudo. Для сценария используй sudo sh -c '…'.";

pub(super) fn slot(cwd: &str, profile: &Profile) -> Result<String> {
    profile.validate()?;
    let id = profile.sudo_id.as_ref().ok_or(CLOSED)?;
    let fields = (
        "herness-sudo-v1",
        cwd,
        &profile.protocol,
        &profile.host,
        profile.port,
        &profile.user,
        id,
    );
    Ok(revision(&serde_json::to_vec(&fields).map_err(|_| CLOSED)?))
}

fn resolve(profiles: Vec<Value>, id: &str, agent: bool) -> Result<Profile> {
    let mut matching = profiles.into_iter().filter(|v| v["sudoId"] == id);
    let p: Profile = serde_json::from_value(matching.next().ok_or(CLOSED)?).map_err(|_| CLOSED)?;
    p.validate()?;
    if matching.next().is_some()
        || !(if agent {
            p.agents && p.sudo_agents
        } else {
            p.sudo_terminal
        })
    {
        return Err(CLOSED.into());
    }
    Ok(p)
}

// Keep the original argument boundaries. In particular, never turn an
// unprivileged second command, pipeline or redirect into a privileged script.
pub(super) fn terminal_command(text: &str) -> Result<Option<&str>> {
    let text = text.trim();
    let mut words = text.splitn(2, char::is_whitespace);
    if !matches!(words.next(), Some("sudo" | "/usr/bin/sudo")) {
        return Ok(None);
    }
    let cmd = words.next().ok_or(SIMPLE)?.trim();
    if cmd.is_empty()
        || cmd.starts_with('-')
        || text.len() > 8192
        || cmd.contains(['\n', '\r', '\0'])
    {
        return Err(SIMPLE.into());
    }
    // A conservative POSIX subset with literal single quoted arguments.
    let mut quote = None;
    for c in cmd.chars() {
        match (quote, c) {
            (Some(q), ch) if q == ch => quote = None,
            (Some('\''), _) => (),
            (None, '\'' | '"') => quote = Some(c),
            (_, '$' | '`' | '\\') | (None, '|' | ';' | '&' | '<' | '>' | '(' | ')' | '#') => {
                return Err(SIMPLE.into())
            }
            _ => (),
        }
    }
    if quote.is_some() {
        return Err(SIMPLE.into());
    }
    Ok(Some(cmd))
}

pub(super) fn terminal(
    db: &Store,
    cwd: &str,
    requested: &Profile,
    command: &str,
) -> Result<String> {
    let id = requested.sudo_id.as_deref().ok_or(CLOSED)?;
    let p = resolve(db.server_profiles(cwd)?, id, false)?;
    if slot(cwd, requested)? != slot(cwd, &p)? {
        return Err(CLOSED.into());
    }
    invoke(&p, cwd, command, &AtomicBool::new(false))
}

pub(crate) fn agent_sudo(
    db: &Store,
    cwd: &str,
    id: &str,
    command: &str,
    cancel: &AtomicBool,
) -> Result<String> {
    let p = resolve(db.server_profiles(cwd)?, id, true)?;
    let shell = format!(
        "/bin/sh -c 'exec </dev/null; {}'",
        command.replace('\'', "'\\''")
    );
    invoke(&p, cwd, &shell, cancel)
}

fn invoke(p: &Profile, cwd: &str, command: &str, cancel: &AtomicBool) -> Result<String> {
    let key = slot(cwd, p)?;
    let mut random = [0; 16];
    OsRng.try_fill_bytes(&mut random).map_err(|_| FAILED)?;
    let marker = format!("Herness-{:032x}:", u128::from_le_bytes(random));
    let mut cmd = p.openssh(false, false);
    let dir = Scratch::new()?;
    cmd.current_dir(&dir.0)
        .arg(format!("/usr/bin/sudo -S -p '{marker}' -- {command}"));
    run_prompt(cmd, &marker, cancel, || {
        crate::sudo_store::get(&key)?.ok_or_else(|| CLOSED.into())
    })
}

fn run_prompt(
    mut cmd: Command,
    marker: &str,
    cancel: &AtomicBool,
    secret: impl FnOnce() -> Result<Zeroizing<Vec<u8>>>,
) -> Result<String> {
    if cancel.load(Ordering::Acquire) {
        return Err(CLOSED.into());
    }
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|_| FAILED)?;
    let mut input = child.stdin.take();
    let out = child.stdout.take().ok_or(FAILED)?;
    let mut err = child.stderr.take().ok_or(FAILED)?;
    let (send, output) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = send.send(client_output(out, false));
    });
    let (signal, prompt) = mpsc::channel();
    let expected = marker.as_bytes().to_owned();
    std::thread::spawn(move || {
        let mut b = [0];
        let exact = expected
            .iter()
            .all(|c| err.read_exact(&mut b).is_ok() && b[0] == *c);
        let _ = signal.send(exact);
        let _ = std::io::copy(&mut err, &mut std::io::sink());
    });
    let started = Instant::now();
    let mut password = None;
    let mut obtain = Some(secret);
    let result = (|| -> Result<String> {
        loop {
            if cancel.load(Ordering::Acquire) {
                return Err(CLOSED.into());
            }
            if started.elapsed() > Duration::from_secs(30) {
                return Err(LIMIT.into());
            }
            if let Some(status) = child.try_wait().map_err(|_| FAILED)? {
                if !status.success() {
                    return Err(FAILED.into());
                }
                break;
            }
            if input.is_some() {
                if let Ok(exact) = prompt.try_recv() {
                    let mut stream = input.take().ok_or(FAILED)?;
                    if exact {
                        let value = obtain.take().ok_or(FAILED)?()?;
                        if cancel.load(Ordering::Acquire)
                            || started.elapsed() > Duration::from_secs(30)
                        {
                            return Err(CLOSED.into());
                        }
                        stream
                            .write_all(&value)
                            .and_then(|_| stream.write_all(b"\n"))
                            .map_err(|_| FAILED)?;
                        password = Some(value);
                    }
                    // Dropping stdin here rejects repeats, unrelated prompts and MFA.
                }
            }
            std::thread::sleep(Duration::from_millis(12));
        }
        let bytes = Zeroizing::new(
            output
                .recv_timeout(Duration::from_secs(1))
                .map_err(|_| FAILED)?
                .map_err(|_| LIMIT)?,
        );
        if bytes.len() > MAX {
            return Err(LIMIT.into());
        }
        if let Some(value) = password {
            if bytes.windows(value.len()).any(|x| x == value.as_slice()) {
                return Err(FAILED.into());
            }
        }
        Ok(String::from_utf8_lossy(&bytes).into_owned())
    })();
    if result.is_err() {
        let _ = child.kill();
        let _ = child.wait();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn profile() -> Value {
        json!({"name":"Example","protocol":"ssh","host":"server.example","user":"dev","port":22,"dir":"/srv","agents":true,"sudoId":"a".repeat(32),"sudoTerminal":true})
    }
    #[test]
    fn only_a_single_explicit_sudo_command() {
        assert_eq!(terminal_command("id").unwrap(), None);
        assert_eq!(
            terminal_command("  sudo ls /srv ").unwrap(),
            Some("ls /srv")
        );
        assert!(terminal_command("sudo sh -c 'pwd && id'").is_ok());
        for cmd in [
            "sudo",
            "sudo -S ls",
            "sudo ls; id",
            "sudo ls | cat",
            "sudo $(cat)",
            "sudo ls\nid",
            "sudo 'broken",
        ] {
            assert!(terminal_command(cmd).is_err(), "{cmd}");
        }
    }
    #[test]
    fn credentials_and_permissions_are_project_and_profile_scoped() {
        let id = "a".repeat(32);
        let p = resolve(vec![profile()], &id, false).unwrap();
        assert!(resolve(vec![profile()], &id, true).is_err());
        assert!(resolve(vec![profile(), profile()], &id, false).is_err());
        assert!(resolve(vec![profile()], &"b".repeat(32), false).is_err());
        let key = slot("/a", &p).unwrap();
        assert_ne!(key, slot("/b", &p).unwrap());
        for (field, val) in [
            ("port", json!(222)),
            ("user", json!("root")),
            ("host", json!("other.test")),
        ] {
            let mut item = profile();
            item[field] = val;
            item["sudoAgents"] = json!(true);
            let changed = resolve(vec![item], &id, true).unwrap();
            assert_ne!(key, slot("/a", &changed).unwrap());
        }
    }
    #[cfg(unix)]
    #[test]
    fn only_reads_on_the_expected_stderr_request_and_writes_once() {
        let check = |script: &str, expected: bool| {
            let mut command = Command::new("/bin/sh");
            command.args(["-c", script]);
            let mut read = false;
            let response = run_prompt(command, "test-prompt:", &AtomicBool::new(false), || {
                read = true;
                Ok(Zeroizing::new(b"unit-only".to_vec()))
            });
            assert_eq!(read, expected);
            response
        };
        assert_eq!(check("printf test-prompt: >&2; read value; test \"$value\" = unit-only && ! read second && echo ok",true).unwrap(),"ok\n");
        assert_eq!(
            check("printf Password: >&2; ! read value && echo ignored", false).unwrap(),
            "ignored\n"
        );
        assert!(check("printf test-prompt: >&2; read value; echo \"$value\"", true).is_err());
        assert!(check("printf test-prompt:; echo done", false).is_ok());
        assert!(check("echo nopasswd", false).is_ok());
    }
}
