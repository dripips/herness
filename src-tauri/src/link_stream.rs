// One native watcher per desktop process. Keep credentials, TLS and socket
// lifetime outside the webview. A new subscription invalidates even a dial
// still waiting on DNS. No redirect is followed with the bearer header.
use super::*;
use rustls_platform_verifier::BuilderVerifierExt;
use std::collections::VecDeque;
use std::net::{Shutdown, TcpStream, ToSocketAddrs};
use std::sync::Arc;
use std::time::Instant;
use tungstenite::{client::IntoClientRequest, protocol::WebSocketConfig, Message as Frame};

const FRAME_LIMIT: usize = 2 * MAX_BOX + 1024;
const BUFFER_LIMIT: usize = 32;

// A connection only delivers *new* envelopes. The HTTP cursor must have
// caught up through a short page before any pushed sequence can be used.
// A wake-up without a payload also puts the inbox back in catch-up mode.
struct Inbox {
    owner: String,
    url: String,
    epoch: u64,
    floor: Option<u64>,
    latest: u64,
    oldest: Instant,
    pending: VecDeque<Message>,
}

impl Inbox {
    fn new(owner: &str, url: &str) -> Self {
        Self {
            owner: owner.to_owned(),
            url: url.to_owned(),
            epoch: 0,
            floor: None,
            latest: 0,
            oldest: Instant::now(),
            pending: VecDeque::new(),
        }
    }

    fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.floor = None;
        self.pending.clear();
    }

    fn push(&mut self, seq: u64, body: String) -> bool {
        if seq == self.latest || self.floor.is_some_and(|floor| seq <= floor) {
            return false;
        }
        // Direct delivery is ordered. Recover from an unexpected reorder or
        // a slow consumer by falling back to SQLite instead of dropping a gap.
        if seq < self.latest || self.pending.len() >= BUFFER_LIMIT {
            self.invalidate();
        }
        self.latest = seq;
        if self.pending.is_empty() {
            self.oldest = Instant::now();
        }
        self.pending.push_back(Message {
            seq,
            body: Value::String(body),
        });
        true
    }

    fn sync(&mut self, after: u64, page: &Page) {
        if page.messages.len() == PAGE_SIZE {
            self.floor = None;
            return;
        }
        let cursor = page.messages.last().map_or(after, |m| after.max(m.seq));
        self.pending.retain(|m| m.seq > cursor);
        self.floor = Some(cursor);
    }

    fn take(&mut self, after: u64) -> Option<Page> {
        if after < self.floor? || self.oldest.elapsed() > Duration::from_secs(30) {
            self.invalidate();
            return None;
        }
        self.pending.retain(|m| m.seq > after);
        let count = PAGE_SIZE.min(self.pending.len());
        if count == 0 {
            return None;
        }
        let messages: Vec<_> = self.pending.drain(..count).collect();
        self.floor = messages.last().map(|m| m.seq);
        Some(Page { messages })
    }
}

// Snapshot both socket and inbox epoch around a network request. A late
// response must never enable a new subscription or undo an invalidation.
pub(super) fn poll(relay: &Relay, owner: &str, after: u64) -> Result<Page> {
    let identity = |inbox: &&mut Inbox| inbox.owner == owner && inbox.url == relay.url;
    let stamp = {
        let mut live = LISTENER.lock().map_err(|_| OFFLINE)?;
        let generation = live.generation;
        if let Some(inbox) = live.inbox.as_mut().filter(identity) {
            if let Some(page) = inbox.take(after) {
                return Ok(page);
            }
            Some((generation, inbox.epoch))
        } else {
            None
        }
    };
    let page = relay.poll(owner, after)?;
    if let Some((generation, epoch)) = stamp {
        let mut live = LISTENER.lock().map_err(|_| OFFLINE)?;
        if generation == live.generation {
            if let Some(inbox) = live.inbox.as_mut().filter(|i| i.epoch == epoch) {
                inbox.sync(after, &page);
            }
        }
    }
    Ok(page)
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum Event {
    Ready { delivery: Option<String> },
    Changed,
    Message { seq: u64, body: String },
}

struct Listener {
    generation: u64,
    socket: Option<TcpStream>,
    inbox: Option<Inbox>,
}
static LISTENER: Mutex<Listener> = Mutex::new(Listener {
    generation: 0,
    socket: None,
    inbox: None,
});

pub(super) fn stop() -> Result<u64> {
    let mut live = LISTENER.lock().map_err(|_| OFFLINE)?;
    if let Some(socket) = live.socket.take() {
        let _ = socket.shutdown(Shutdown::Both);
    }
    live.inbox = None;
    live.generation = live.generation.wrapping_add(1);
    Ok(live.generation)
}

pub fn watch(dir: &Path, notify: impl Fn(&'static str) -> bool + Send + 'static) -> Result<Value> {
    let _change = SETTINGS.lock().map_err(|_| STORAGE)?;
    let mut device = load(dir)?;
    let relay = device.relay.take().ok_or(OFFLINE)?;
    let inbox = device.id();
    let generation = stop()?;
    std::thread::Builder::new()
        .name("relay-events".into())
        .spawn(move || {
            let _ = connect(&relay, &inbox, generation, &notify);
            if let Ok(mut live) = LISTENER.lock() {
                if live.generation == generation {
                    live.socket.take();
                    live.inbox = None;
                    drop(live);
                    notify("offline");
                }
            }
        })
        .map_err(|_| OFFLINE)?;
    Ok(Value::Null)
}

type StreamResult = std::result::Result<(), Box<dyn std::error::Error>>;

type Socket = tungstenite::WebSocket<Box<dyn Duplex>>;

fn dial(
    relay: &Relay,
    id: &str,
    generation: Option<u64>,
) -> std::result::Result<(Socket, TcpStream), Box<dyn std::error::Error>> {
    let url = url::Url::parse(&relay.url)?;
    let host = url.host_str().ok_or(ADDRESS)?.trim_matches(['[', ']']);
    let port = url.port_or_known_default().ok_or(ADDRESS)?;
    let timeout = Duration::from_secs(8);
    let deadline = std::time::Instant::now() + timeout;
    let stream = (host, port)
        .to_socket_addrs()?
        .take(8)
        .find_map(|addr| {
            let remaining = deadline.checked_duration_since(std::time::Instant::now())?;
            TcpStream::connect_timeout(&addr, remaining.min(Duration::from_secs(3))).ok()
        })
        .ok_or(OFFLINE)?;
    stream.set_read_timeout(Some(timeout))?;
    stream.set_write_timeout(Some(timeout))?;
    stream.set_nodelay(true)?;
    let control = stream.try_clone()?;
    if let Some(generation) = generation {
        let mut live = LISTENER.lock().map_err(|_| OFFLINE)?;
        if live.generation != generation {
            return Err(OFFLINE.into());
        }
        live.socket = Some(stream.try_clone()?);
    }

    let mut request = format!("ws{}/v1/events", &relay.url[4..]).into_client_request()?;
    let mut auth = tungstenite::http::HeaderValue::from_str(&format!("Bearer {}", relay.token))?;
    auth.set_sensitive(true);
    request.headers_mut().insert("Authorization", auth);
    request.headers_mut().insert("X-Herness-Inbox", id.parse()?);
    request
        .headers_mut()
        .insert("X-Herness-Delivery", "message".parse()?);
    let config = WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_message_size(Some(FRAME_LIMIT))
        .max_frame_size(Some(FRAME_LIMIT));
    let io: Box<dyn Duplex> = if url.scheme() == "https" {
        #[allow(deprecated)]
        let provider = rustls::crypto::ring::default_provider();
        let tls = rustls::ClientConfig::builder_with_provider(provider.into())
            .with_safe_default_protocol_versions()?
            .with_platform_verifier()?
            .with_no_client_auth();
        let name = rustls::pki_types::ServerName::try_from(host.to_owned())?;
        let conn = rustls::ClientConnection::new(Arc::new(tls), name)?;
        Box::new(rustls::StreamOwned::new(conn, stream))
    } else {
        // origin() only accepts HTTP on literal 127.0.0.1.
        Box::new(stream)
    };
    let (socket, _) =
        tungstenite::client::client_with_config(request, io, Some(config)).map_err(|_| OFFLINE)?;
    Ok((socket, control))
}

// The installer checks a disposable inbox without replacing the live watcher.
pub(super) fn probe(relay: &Relay, inbox: &str) -> StreamResult {
    let (mut socket, _) = dial(relay, inbox, None)?;
    let Frame::Text(payload) = socket.read()? else {
        return Err(PROTOCOL.into());
    };
    let Event::Ready {
        delivery: Some(method),
    } = serde_json::from_str(&payload)?
    else {
        return Err(PROTOCOL.into());
    };
    if method != "message" {
        return Err(PROTOCOL.into());
    }
    let _ = socket.close(None);
    Ok(())
}

fn connect(
    relay: &Relay,
    id: &str,
    generation: u64,
    notify: impl Fn(&'static str) -> bool,
) -> StreamResult {
    let (mut socket, control) = dial(relay, id, Some(generation))?;
    let mut ready = false;
    loop {
        match socket.read()? {
            Frame::Text(payload) => {
                let event: Event = serde_json::from_str(&payload)?;
                let mut live = LISTENER.lock().map_err(|_| OFFLINE)?;
                if live.generation != generation {
                    return Ok(());
                }
                let status = match event {
                    Event::Ready { delivery } if !ready => {
                        ready = true;
                        // The server pings every 25s. Detect a black-holed route.
                        control.set_read_timeout(Some(Duration::from_secs(55)))?;
                        if delivery.as_deref() == Some("message") {
                            live.inbox = Some(Inbox::new(id, &relay.url));
                        }
                        "ready"
                    }
                    Event::Changed if ready => {
                        if let Some(inbox) = &mut live.inbox {
                            inbox.invalidate();
                        }
                        "changed"
                    }
                    Event::Message { seq, body } if ready => {
                        let inbox = live.inbox.as_mut().ok_or(PROTOCOL)?;
                        if !(1..=MAX_SEQ).contains(&seq)
                            || !(1..=MAX_BOX).contains(&body.len())
                            || !body.bytes().all(|b| (0x20..=0x7e).contains(&b))
                        {
                            return Err(PROTOCOL.into());
                        }
                        if !inbox.push(seq, body) {
                            continue;
                        }
                        "changed"
                    }
                    _ => return Err(PROTOCOL.into()),
                };
                drop(live);
                if !notify(status) {
                    return Ok(());
                }
            }
            Frame::Ping(_) => socket.flush()?,
            Frame::Pong(_) => {}
            _ => return Ok(()),
        }
    }
}

trait Duplex: Read + Write {}
impl<T: Read + Write> Duplex for T {}
