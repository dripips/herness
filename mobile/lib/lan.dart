part of 'relay.dart';

/// DNS-SD only supplies a candidate address. Authentication always uses the
/// existing paired-device keys and session, never the advertised name or IP.
class LanEndpoint {
  final String device, host;
  final int port;
  final bool removed;
  const LanEndpoint({
    required this.device,
    required this.host,
    required this.port,
    this.removed = false,
  });
}

typedef LanDiscovery = Stream<LanEndpoint> Function(Set<String> devices);

bool _privateIPv4(String value) {
  final ip = InternetAddress.tryParse(value);
  if (ip == null ||
      ip.type != InternetAddressType.IPv4 ||
      ip.address != value) {
    return false;
  }
  final octets = ip.rawAddress;
  return octets[0] == 10 ||
      (octets[0] == 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] == 192 && octets[1] == 168) ||
      (octets[0] == 169 && octets[1] == 254);
}

const _lanChannel = EventChannel('app.herness/lan');

Stream<LanEndpoint> discoverHerness(Set<String> devices) async* {
  final byName = {for (final id in devices) 'h-${id.substring(0, 16)}': id};
  await for (final raw in _lanChannel.receiveBroadcastStream(
    byName.keys.toList(),
  )) {
    if (raw is! Map) continue;
    final id = byName[raw['name']];
    final host = raw['host'], port = raw['port'];
    if (id == null || host is! String || port is! int) continue;
    if (raw['removed'] != true && !_privateIPv4(host)) continue;
    yield LanEndpoint(
      device: id,
      host: host,
      port: port,
      removed: raw['removed'] == true,
    );
  }
}

/// One connection per device. A confirmed LAN path is an independent ordered
/// stream and must never advance the durable Relay cursor.
class LanTransport {
  LanTransport(
    this.relay,
    this.discovery,
    this.onRoute,
    this.onData,
    this.onNotice,
  );
  final Relay relay;
  final LanDiscovery discovery;
  final void Function(String, bool) onRoute;
  final void Function(String, Map<String, dynamic>) onData;
  final void Function(String) onNotice;

  final Map<String, _LanPeer> _peers = {};
  StreamSubscription<LanEndpoint>? _browser;
  Timer? _retry;
  int _epoch = 0;
  bool connected(String device) => _peers[device]?.ready == true;
  bool send(String device, Map<String, dynamic> data) =>
      _peers[device]?.send(data) ?? false;

  void sync(Map<String, String> sessions) {
    if (sessions.length == _peers.length &&
        _peers.entries.every((e) => sessions[e.key] == e.value.session)) {
      return;
    }
    for (final id in _peers.keys.toList()) {
      if (sessions[id] != _peers[id]!.session) _peers.remove(id)!.dispose();
    }
    for (final e in sessions.entries) {
      _peers.putIfAbsent(e.key, () => _LanPeer(this, e.key, e.value));
    }
    _browse();
  }

  void _browse() {
    final epoch = ++_epoch;
    _retry?.cancel();
    final pending = _browser?.cancel();
    _browser = null;
    if (_peers.isEmpty) return;
    void restart() {
      if (epoch != _epoch || _retry?.isActive == true) return;
      onNotice('Не удалось найти компьютеры. Проверь доступ к локальной сети.');
      _retry = Timer(const Duration(seconds: 30), _browse);
    }

    // A native event channel permits only one active discovery listener.
    unawaited(
      Future<void>(() async {
        await pending;
        if (epoch != _epoch) return;
        _browser = discovery(_peers.keys.toSet()).listen(
          (endpoint) {
            if (epoch != _epoch) return;
            _peers[endpoint.device]?.discovered(endpoint);
          },
          onError: (Object _) => restart(),
          onDone: restart,
          cancelOnError: true,
        );
      }).catchError((Object _) => restart()),
    );
  }

  void stop() {
    ++_epoch;
    _retry?.cancel();
    unawaited(_browser?.cancel());
    _browser = null;
    for (final peer in _peers.values) {
      peer.dispose();
    }
    _peers.clear();
  }
}

class _LanPeer {
  _LanPeer(this.owner, this.id, this.session);
  final LanTransport owner;
  final String id, session;
  final List<Uri> _addresses = [];
  int _attempt = 0, _epoch = 0, _sent = 0;
  String? _nonce;
  bool ready = false;
  WebSocket? _ws;
  HttpClient? _http;
  Timer? _deadline, _retry;
  Uri? _connecting;

  void discovered(LanEndpoint endpoint) {
    if (endpoint.removed) {
      _addresses.clear();
      _retry?.cancel();
      if (!ready) _disconnect();
      return;
    }
    if (endpoint.port <= 0 ||
        endpoint.port > 65535 ||
        (!_privateIPv4(endpoint.host) && endpoint.host != '127.0.0.1')) {
      return;
    }
    final uri = Uri(
      scheme: 'http',
      host: endpoint.host,
      port: endpoint.port,
      path: '/herness',
    );
    if (!_addresses.contains(uri)) {
      if (_addresses.length >= 6) _addresses.removeAt(0);
      _addresses.add(uri);
    }
    if (_connecting == null && _retry?.isActive != true) unawaited(_open());
  }

  bool send(_Json data) {
    if (!ready || data['session'] != session) return false;
    final encoded = owner.relay._seal(id, {
      ...data,
      'lanNonce': _nonce,
      'lanSeq': _sent + 1,
    });
    try {
      _ws!.add(encoded);
      _sent++;
      return true;
    } catch (_) {
      _disconnect();
      throw const RelayException(
        'Связь по локальной сети прервалась.',
        uncertain: true,
      );
    }
  }

  void _disconnect({bool notify = true}) {
    ++_epoch;
    final wasReady = ready;
    ready = false;
    _nonce = null;
    _sent = 0;
    _deadline?.cancel();
    _http?.close(force: true);
    _http = null;
    unawaited(_ws?.close());
    _ws = null;
    _connecting = null;
    _retry?.cancel();
    if (_addresses.isNotEmpty) {
      _attempt++;
      _retry = Timer(
        Duration(
          seconds: _attempt < _addresses.length
              ? 1
              : _attempt < 3
              ? 3
              : 12,
        ),
        _open,
      );
    }
    if (wasReady && notify) owner.onRoute(id, false);
  }

  void dispose() {
    _addresses.clear();
    _disconnect(notify: false);
  }

  Future<void> _open() async {
    if (_connecting != null || _addresses.isEmpty) return;
    final epoch = ++_epoch;
    final uri = _connecting = _addresses[_attempt % _addresses.length];
    final http = _http = HttpClient()
      ..connectionTimeout = const Duration(seconds: 3)
      ..findProxy = (url) {
        if (url != uri) throw _protocol;
        return 'DIRECT';
      };
    void stop() {
      if (epoch == _epoch) _disconnect();
    }

    _deadline = Timer(const Duration(seconds: 5), stop);
    try {
      final socket = await WebSocket.connect(
        uri.replace(scheme: 'ws').toString(),
        compression: CompressionOptions.compressionOff,
        customClient: http,
        maxPayloadLength: _limit,
      );
      if (epoch != _epoch) {
        await socket.close();
        return;
      }
      _ws = socket;
      socket.pingInterval = const Duration(seconds: 5);
      final challenge = _hex.encode(TweetNaCl.randombytes(16));
      var received = 0;
      void step(String type) => socket.add(
        owner.relay._seal(id, {
          'type': type,
          'session': session,
          'challenge': challenge,
          if (_nonce != null) 'nonce': _nonce,
          'v': 1,
          'at': DateTime.now().millisecondsSinceEpoch,
        }),
      );
      void expectPresence() {
        _deadline?.cancel();
        _deadline = Timer(const Duration(seconds: 38), stop);
      }

      socket.listen(
        (body) {
          if (epoch != _epoch) return;
          try {
            if (body is! String || !body.startsWith('v1.$id.')) return stop();
            final frame = owner.relay._open(0, body);
            final data = frame['data'];
            if (frame['from'] != id ||
                data is! _Json ||
                data['session'] != session ||
                data['v'] != 1) {
              return stop();
            }
            if (ready) {
              if (data.remove('lanNonce') != _nonce ||
                  data['lanSeq'] is! int ||
                  data.remove('lanSeq') != ++received) {
                return stop();
              }
              if (data['type'] == 'hello') expectPresence();
              owner.onData(id, data);
              return;
            }
            final at = data['at'];
            if (data['challenge'] != challenge ||
                at is! int ||
                (DateTime.now().millisecondsSinceEpoch - at).abs() > 40000) {
              return stop();
            }
            if (_nonce == null) {
              final n = data['nonce'];
              if (data['type'] != 'lanChallenge' ||
                  n is! String ||
                  !RegExp(r'^[a-f0-9]{32}$').hasMatch(n)) {
                return stop();
              }
              _nonce = n;
              step('lanConfirm');
            } else {
              if (data['type'] != 'lanReady' || data['nonce'] != _nonce) {
                return stop();
              }
              ready = true;
              _attempt = 0;
              expectPresence();
              owner.onRoute(id, true);
            }
          } catch (_) {
            stop();
          }
        },
        onError: (Object _) => stop(),
        onDone: stop,
        cancelOnError: true,
      );
      step('lanHello');
    } catch (_) {
      stop();
    }
  }
}
