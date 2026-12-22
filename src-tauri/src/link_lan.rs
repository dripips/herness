//! Optional path between already paired devices. DNS-SD only advertises a
//! public identifier. A matching discovery result is never itself a grant.
use super::{json, load, random, Device, Result, Value, MAX_BOX, OFFLINE, SETTINGS, STORAGE};
use if_addrs::{IfAddr, Interface};
use mdns_sd::{IfKind, IfPredicate, ServiceDaemon, ServiceInfo};
use std::collections::HashMap;
use std::io::{self, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, TcpListener, TcpStream};
use std::path::Path;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tungstenite::handshake::server::{ErrorResponse, Request, Response};
use tungstenite::{protocol::WebSocketConfig, Message, WebSocket};

const UNAVAILABLE: &str = "Локальная сеть недоступна. Проверь разрешения Herness.";
const UNCERTAIN: &str = "Локальная связь прервалась. Проверь результат на устройстве.";
const MAX_CONNECTIONS: usize = 32;
const HANDSHAKE: Duration = Duration::from_secs(5);
const TIMEOUT: Duration = Duration::from_secs(45);
type Notify = dyn Fn(Value) -> bool + Send + Sync;
type Pending = (String, mpsc::Sender<bool>);

struct Route {
    socket: TcpStream,
    nonce: String,
    serial: u64,
    queue: mpsc::SyncSender<Pending>,
}

struct Server {
    device: Device,
    allowed: HashMap<String, String>,
    notify: Box<Notify>,
    routes: Mutex<HashMap<String, Route>>,
    stopped: AtomicBool,
    workers: AtomicUsize,
}

struct Registration {
    server: Arc<Server>,
    finished: mpsc::Receiver<()>,
}

static SERVER: Mutex<Option<Registration>> = Mutex::new(None);

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn valid_key(value: &str) -> bool {
    value.len() == 32
        && value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn local(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(ip) if ip.is_private() || ip.is_link_local())
}

fn eligible(iface: &Interface) -> bool {
    !iface.is_p2p() && local(iface.ip())
}

// Reject routed and public peers before upgrading HTTP. A change of Wi-Fi
// address does not require restarting Herness or re-pairing the phone.
fn same_link(stream: &TcpStream) -> bool {
    let (Ok(own), Ok(peer)) = (stream.local_addr(), stream.peer_addr()) else {
        return false;
    };
    let IpAddr::V4(peer) = peer.ip() else {
        return false;
    };
    if !local(own.ip()) || !local(peer.into()) {
        return false;
    }
    if_addrs::get_if_addrs().is_ok_and(|list| {
        list.iter().any(|iface| {
            if !eligible(iface) || iface.ip() != own.ip() {
                return false;
            }
            let IfAddr::V4(addr) = &iface.addr else {
                return false;
            };
            let mask = u32::from(addr.netmask);
            mask != 0 && (u32::from(addr.ip) & mask) == (u32::from(peer) & mask)
        })
    })
}

pub fn stop() -> Result<()> {
    let active = SERVER.lock().map_err(|_| STORAGE)?.take();
    if let Some(Registration { server, finished }) = active {
        server.stopped.store(true, Ordering::Release);
        let mut routes = server.routes.lock().map_err(|_| STORAGE)?;
        for (_, route) in routes.drain() {
            let _ = route.socket.shutdown(Shutdown::Both);
        }
        drop(routes);
        // Let the listener close and DNS-SD send a goodbye before process exit.
        let _ = finished.recv_timeout(Duration::from_millis(400));
    }
    Ok(())
}

pub fn configure(
    dir: &Path,
    peers: Value,
    bind: Ipv4Addr,
    notify: impl Fn(Value) -> bool + Send + Sync + 'static,
) -> Result<Value> {
    let _change = SETTINGS.lock().map_err(|_| STORAGE)?;
    stop()?;
    let list = peers
        .as_array()
        .filter(|l| l.len() <= MAX_CONNECTIONS)
        .ok_or(UNAVAILABLE)?;
    if list.is_empty() {
        return Ok(json!({"enabled":false}));
    }
    let mut device = load(dir)?;
    // The local worker never needs an external server address or bearer.
    device.relay.take().ok_or(OFFLINE)?;
    let mut allowed = HashMap::new();
    for peer in list {
        let id = peer["id"].as_str().ok_or(UNAVAILABLE)?;
        let session = peer["session"]
            .as_str()
            .filter(|s| valid_key(s))
            .ok_or(UNAVAILABLE)?;
        if device.channel(id).is_none()
            || allowed.insert(id.to_owned(), session.to_owned()).is_some()
        {
            return Err(UNAVAILABLE.into());
        }
    }
    // The test bridge supplies localhost at compile time. No IPC caller can
    // change the desktop's bind address or relax its same-subnet check.
    let listener = TcpListener::bind((bind, 0)).map_err(|_| UNAVAILABLE)?;
    listener.set_nonblocking(true).map_err(|_| UNAVAILABLE)?;
    let port = listener.local_addr().map_err(|_| UNAVAILABLE)?.port();
    let service = if bind.is_loopback() {
        None
    } else {
        Some(Advertisement::start(&device.id(), port).map_err(|_| UNAVAILABLE)?)
    };
    let server = Arc::new(Server {
        device,
        allowed,
        notify: Box::new(notify),
        routes: Mutex::default(),
        stopped: AtomicBool::new(false),
        workers: AtomicUsize::new(0),
    });
    let runner = server.clone();
    let (done, finished) = mpsc::channel();
    thread::Builder::new()
        .name("lan-discovery".into())
        .spawn(move || {
            runner.listen(listener, bind.is_loopback());
            drop(service);
            let _ = done.send(());
        })
        .map_err(|_| UNAVAILABLE)?;
    *SERVER.lock().map_err(|_| STORAGE)? = Some(Registration { server, finished });
    Ok(json!({"enabled":true,"port":port}))
}

struct Advertisement(ServiceDaemon, String);
impl Advertisement {
    fn start(id: &str, port: u16) -> mdns_sd::Result<Self> {
        let name = format!("h-{}", &id[..16]);
        let properties = [("id", id), ("v", "1")];
        let mut info = ServiceInfo::new(
            "_herness._tcp.local.",
            &name,
            &format!("{name}.local."),
            (),
            port,
            &properties[..],
        )?
        .enable_addr_auto();
        info.set_interfaces(vec![IfKind::Predicate(IfPredicate::new(eligible))]);
        let ad = Self(ServiceDaemon::new()?, info.get_fullname().to_owned());
        ad.0.disable_interface(IfKind::Predicate(IfPredicate::new(|iface| {
            !eligible(iface)
        })))?;
        ad.0.set_ip_check_interval(5)?;
        ad.0.register(info)?;
        Ok(ad)
    }
}
impl Drop for Advertisement {
    fn drop(&mut self) {
        if let Ok(ack) = self.0.unregister(&self.1) {
            let _ = ack.recv_timeout(Duration::from_millis(200));
        }
        let _ = self.0.shutdown();
    }
}

impl Server {
    fn listen(self: Arc<Self>, listener: TcpListener, loopback: bool) {
        while !self.stopped.load(Ordering::Acquire) {
            match listener.accept() {
                Ok((stream, peer)) => {
                    if self.workers.load(Ordering::Relaxed) >= self.allowed.len() + 6 {
                        continue;
                    }
                    let in_scope = if loopback {
                        peer.ip().is_loopback()
                    } else {
                        same_link(&stream)
                    };
                    if !in_scope {
                        continue;
                    }
                    self.workers.fetch_add(1, Ordering::Relaxed);
                    let server = self.clone();
                    if thread::Builder::new()
                        .name("lan-socket".into())
                        .spawn(move || {
                            let _ = server.connection(stream);
                            server.workers.fetch_sub(1, Ordering::Relaxed);
                        })
                        .is_err()
                    {
                        self.workers.fetch_sub(1, Ordering::Relaxed);
                    }
                }
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(80))
                }
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    self.stopped.store(true, Ordering::Release);
                    (self.notify)(json!({"type":"error","message":UNAVAILABLE}));
                }
            }
        }
    }
}

// Write once. A failed enqueue is definitely unsent and may use Relay. Once
// handed to the socket, an unacknowledged mutation has an unknown outcome.
pub(super) fn try_send(device: &Device, to: &str, data: &Value) -> Result<bool> {
    let Some(server) = SERVER
        .lock()
        .map_err(|_| STORAGE)?
        .as_ref()
        .map(|r| r.server.clone())
    else {
        return Ok(false);
    };
    if server.stopped.load(Ordering::Acquire) || device.id() != server.device.id() {
        return Ok(false);
    }
    let Some(session) = server.allowed.get(to) else {
        return Ok(false);
    };
    if data["session"].as_str() != Some(session) {
        return Ok(false);
    }
    server.write(to, data)
}

impl Server {
    fn write(&self, to: &str, data: &Value) -> Result<bool> {
        let (ack, result) = mpsc::channel();
        {
            let mut routes = self.routes.lock().map_err(|_| STORAGE)?;
            let Some(route) = routes.get_mut(to) else {
                return Ok(false);
            };
            let mut payload = data.clone();
            payload["lanNonce"] = json!(route.nonce);
            payload["lanSeq"] = json!(route.serial + 1);
            let body = self.device.seal(to, &payload)?;
            if route.queue.try_send((body, ack)).is_err() {
                let _ = route.socket.shutdown(Shutdown::Both);
                return Ok(false);
            }
            route.serial += 1;
        }
        match result.recv_timeout(Duration::from_secs(3)) {
            Ok(true) => Ok(true),
            _ => Err(UNCERTAIN.into()),
        }
    }
}

type ConnectionResult<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Socket = WebSocket<DeadlineStream>;

// A partial HTTP upgrade or slow sequence of fragments must not keep an
// unauthenticated worker alive indefinitely.
struct DeadlineStream(TcpStream, Option<Instant>);
impl Read for DeadlineStream {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if let Some(deadline) = self.1 {
            let left = deadline
                .checked_duration_since(Instant::now())
                .ok_or(io::ErrorKind::TimedOut)?;
            self.0.set_read_timeout(Some(left))?;
        }
        self.0.read(buf)
    }
}
impl Write for DeadlineStream {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0.write(buf)
    }
    fn flush(&mut self) -> io::Result<()> {
        self.0.flush()
    }
}

fn upgrade(stream: TcpStream) -> ConnectionResult<Socket> {
    stream.set_nonblocking(false)?;
    stream.set_nodelay(true)?;
    stream.set_write_timeout(Some(Duration::from_secs(2)))?;
    let config = WebSocketConfig::default()
        .read_buffer_size(4096)
        .write_buffer_size(4096)
        .max_write_buffer_size(2 * MAX_BOX)
        .max_frame_size(Some(MAX_BOX))
        .max_message_size(Some(MAX_BOX));
    let ws = tungstenite::accept_hdr_with_config(
        DeadlineStream(stream, Some(Instant::now() + HANDSHAKE)),
        |req: &Request, response: Response| {
            if req.uri().path_and_query().map(|p| p.as_str()) == Some("/herness")
                && !req.headers().contains_key("origin")
            {
                Ok(response)
            } else {
                let mut error = ErrorResponse::new(None);
                *error.status_mut() = tungstenite::http::StatusCode::FORBIDDEN;
                Err(error)
            }
        },
        Some(config),
    )
    .map_err(|_| OFFLINE)?;
    Ok(ws)
}

impl Server {
    fn decode(&self, body: &str) -> Option<(String, Value)> {
        // Only previously paired senders can even enter the handshake.
        let (peer, _) = body.strip_prefix("v1.")?.split_once('.')?;
        let session = self.allowed.get(peer)?;
        let (from, data) = self.device.open(body)?;
        if data["session"].as_str() != Some(session)
            || data["v"] != 1
            || now().abs_diff(data["at"].as_u64()?) > 40_000
        {
            return None;
        }
        Some((from, data))
    }
    fn handshake(&self, ws: &mut Socket) -> ConnectionResult<(String, String)> {
        let first = ws.read()?;
        let Message::Text(body) = first else {
            return Err(OFFLINE.into());
        };
        let (id, hello) = self.decode(&body).ok_or(OFFLINE)?;
        let key = hello["challenge"]
            .as_str()
            .filter(|s| valid_key(s))
            .ok_or(OFFLINE)?;
        if hello["type"] != "lanHello" {
            return Err(OFFLINE.into());
        }
        let nonce: String = random::<16>()?.iter().map(|b| format!("{b:02x}")).collect();
        let reply = |kind: &str| {
            self.device.seal(
                &id,
                &json!({
                    "v": 1, "type": kind, "at": now(),
                    "session": hello["session"], "challenge": key, "nonce": nonce
                }),
            )
        };
        ws.send(Message::Text(reply("lanChallenge")?.into()))?;
        let Message::Text(body) = ws.read()? else {
            return Err(OFFLINE.into());
        };
        let (from, proof) = self.decode(&body).ok_or(OFFLINE)?;
        if from != id
            || proof["type"] != "lanConfirm"
            || proof["challenge"] != key
            || proof["nonce"] != nonce
            || self.stopped.load(Ordering::Acquire)
        {
            return Err(OFFLINE.into());
        }
        ws.send(Message::Text(reply("lanReady")?.into()))?;
        ws.get_mut().1 = None;
        ws.get_ref()
            .0
            .set_read_timeout(Some(Duration::from_millis(18)))?;
        Ok((id, nonce))
    }
    fn connection(&self, stream: TcpStream) -> ConnectionResult<()> {
        let mut ws = upgrade(stream)?;
        let (id, nonce) = self.handshake(&mut ws)?;
        let (queue, tx) = mpsc::sync_channel(16);
        let route = Route {
            socket: ws.get_ref().0.try_clone()?,
            nonce: nonce.clone(),
            serial: 0,
            queue,
        };
        let session = &self.allowed[&id];
        {
            let mut routes = self.routes.lock().map_err(|_| STORAGE)?;
            if self.stopped.load(Ordering::Acquire) {
                return Ok(());
            }
            if let Some(old) = routes.insert(id.clone(), route) {
                let _ = old.socket.shutdown(Shutdown::Both);
            }
            if !(self.notify)(json!({"type":"up","from":id,"session":session})) {
                routes.remove(&id);
                return Ok(());
            }
        }
        let result = self.exchange(&mut ws, &id, &nonce, tx);
        let mut routes = self.routes.lock().map_err(|_| STORAGE)?;
        if routes.get(&id).is_some_and(|route| route.nonce == nonce) {
            routes.remove(&id);
            (self.notify)(json!({"type":"down","from":id,"session":session}));
        }
        result
    }
    fn exchange(
        &self,
        ws: &mut Socket,
        id: &str,
        nonce: &str,
        mail: mpsc::Receiver<Pending>,
    ) -> ConnectionResult<()> {
        let mut ping = Instant::now();
        let mut received = ping;
        let mut serial = 0u64;
        while !self.stopped.load(Ordering::Acquire) && received.elapsed() < TIMEOUT {
            for (body, ack) in mail.try_iter().take(16) {
                let sent = ws.send(Message::Text(body.into()));
                let _ = ack.send(sent.is_ok());
                sent?;
            }
            if ping.elapsed() >= Duration::from_secs(15) {
                ws.send(Message::Ping(Default::default()))?;
                ping = Instant::now();
            }
            match ws.read() {
                Err(tungstenite::Error::Io(e))
                    if matches!(
                        e.kind(),
                        io::ErrorKind::TimedOut | io::ErrorKind::WouldBlock
                    ) =>
                {
                    continue
                }
                Err(e) => return Err(e.into()),
                Ok(Message::Ping(_)) => ws.flush()?,
                Ok(Message::Pong(_)) => {}
                Ok(Message::Text(payload)) => {
                    let (from, mut data) = self.decode(&payload).ok_or(OFFLINE)?;
                    if from != id
                        || data["lanNonce"] != nonce
                        || data["lanSeq"].as_u64() != Some(serial + 1)
                    {
                        return Err(OFFLINE.into());
                    }
                    serial += 1;
                    let object = data.as_object_mut().ok_or(OFFLINE)?;
                    object.remove("lanNonce");
                    object.remove("lanSeq");
                    let routes = self.routes.lock().map_err(|_| STORAGE)?;
                    if routes.get(id).is_none_or(|r| r.nonce != nonce)
                        || !(self.notify)(json!({"type":"message","from":from,"data":data}))
                    {
                        return Ok(());
                    }
                }
                Ok(_) => break,
            }
            received = Instant::now();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::super::{receive, Message as Mail, Page};
    use super::*;
    fn device() -> Device {
        Device {
            secret: random().unwrap(),
            relay: None,
        }
    }

    #[test]
    fn lan_boxes_are_scoped_to_the_socket_not_the_mailbox() {
        let a = device();
        let body = device()
            .seal(&a.id(), &json!({"lanSeq":1,"lanNonce":"abc"}))
            .unwrap();
        let page = Page {
            messages: vec![Mail {
                seq: 5,
                body: json!(body),
            }],
        };
        let result = receive(&a, page, 4);
        assert_eq!(result, json!({"cursor":5,"messages":[]}));
    }

    #[test]
    fn paired_socket_roundtrip_and_replay_rejection() {
        let desktop = device();
        let phone = device();
        let target = desktop.id();
        let id = phone.id();
        let session = "0".repeat(32);
        let challenge = "1".repeat(32);
        let (notify, events) = mpsc::channel();
        let server = Arc::new(Server {
            device: desktop,
            allowed: HashMap::from([(id.clone(), session.clone())]),
            routes: Mutex::default(),
            workers: AtomicUsize::new(0),
            stopped: AtomicBool::new(false),
            notify: Box::new(move |event| notify.send(event).is_ok()),
        });
        let encode = |data: Value| phone.seal(&target, &data).unwrap();
        let decode = |frame: Message| phone.open(frame.to_text().unwrap()).unwrap().1;
        let next = || events.recv_timeout(Duration::from_secs(3)).unwrap();
        let handshake = |kind: &str| json!({"type":kind,"v":1,"at":now(),"session":session,"challenge":challenge});
        let mut wrong = handshake("lanHello");
        wrong["session"] = json!("9".repeat(32));
        assert!(server.decode(&encode(wrong)).is_none());
        assert!(server
            .decode(&device().seal(&target, &handshake("lanHello")).unwrap())
            .is_none());
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let host = server.clone();
        let worker = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            assert!(host.connection(stream).is_err());
        });
        let stream = TcpStream::connect(addr).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let (mut client, _) = tungstenite::client(format!("ws://{addr}/herness"), stream).unwrap();
        client
            .send(Message::Text(encode(handshake("lanHello")).into()))
            .unwrap();
        let response = decode(client.read().unwrap());
        assert_eq!(response["type"], "lanChallenge");
        assert_eq!(response["challenge"], challenge);
        assert!(!server.write(&id, &handshake("hello")).unwrap());
        let nonce = &response["nonce"];
        let mut confirm = handshake("lanConfirm");
        confirm["nonce"] = nonce.clone();
        client.send(Message::Text(encode(confirm).into())).unwrap();
        assert_eq!(decode(client.read().unwrap())["type"], "lanReady");
        assert_eq!(next()["type"], "up");
        thread::sleep(Duration::from_millis(55));
        assert!(server.write(&id, &handshake("hello")).unwrap());
        let delivered = decode(client.read().unwrap());
        assert_eq!(delivered["lanSeq"], 1);
        assert_eq!(&delivered["lanNonce"], nonce);
        let body = encode(json!({
            "v": 1, "at": now(), "type": "desk", "session": session,
            "lanSeq": 1, "lanNonce": nonce
        }));
        let packet = Message::Text(body.into());
        client.send(packet.clone()).unwrap();
        let event = next();
        assert_eq!(event["from"], id);
        assert_eq!(event["data"]["type"], "desk");
        assert!(event["data"].get("lanNonce").is_none());
        client.send(packet).unwrap();
        assert_eq!(next()["type"], "down");
        worker.join().unwrap();
        assert!(!server.write(&id, &handshake("hello")).unwrap());
    }
}
