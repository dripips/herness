import 'dart:async';
import 'dart:io';
import 'dart:math';

import 'package:flutter/foundation.dart';

import 'relay.dart';

typedef Json = Map<String, dynamic>;
List<Json> rows(dynamic value) =>
    value is List ? value.whereType<Json>().toList() : [];
String word(dynamic value) => value is String ? value : '';
int now() => DateTime.now().millisecondsSinceEpoch;
bool fresh(dynamic at, int duration) =>
    at is int && at >= now() - duration && at <= now() + 5000;
bool idOk(dynamic v, int length) =>
    v is String && v.length == length && RegExp(r'^[a-f0-9]+$').hasMatch(v);
String nonce() {
  final r = Random.secure();
  return List.generate(
    16,
    (_) => r.nextInt(256).toRadixString(16).padLeft(2, '0'),
  ).join();
}

class _Request {
  final String device, session, key, action;
  final result = Completer<Json>();
  final bool local;
  _Request(this.device, this.session, this.key, this.action, this.local);
}

class Companion extends ChangeNotifier {
  final Relay relay;
  Companion(this.relay, {LanDiscovery? discovery}) {
    if (discovery != null || Platform.isIOS || Platform.isAndroid) {
      _lan = LanTransport(
        relay,
        discovery ?? discoverHerness,
        _onRoute,
        _onDirect,
        (notice) {
          lanNotice = notice;
          _notify();
        },
      );
    }
  }

  LanTransport? _lan;
  String lanNotice = '';
  int _lastDirectHello = 0;
  bool get searchLan => relay.saved['searchLan'] != false;
  bool local(String device) => _lan?.connected(device) == true;
  bool realtimeFor(String device) => local(device) || realtime;
  bool get _allLocal =>
      _lan != null &&
      pending == null &&
      devices.isNotEmpty &&
      devices.every((p) => local(word(p['id']))) &&
      _waiting.values.every((r) => r.local);

  Future<void> setSearchLan(bool enabled) async {
    if (searchLan == enabled) return;
    relay.saved['searchLan'] = enabled;
    try {
      await relay.save();
    } catch (_) {
      relay.saved['searchLan'] = !enabled;
      rethrow;
    }
    if (_closed) return;
    lanNotice = '';
    _syncLan();
    _notify();
  }

  void _syncLan() {
    if (_lan == null || _closed || !_active) return;
    final before = devices.map((p) => word(p['id'])).where(local).toList();
    _lan!.sync({
      if (searchLan)
        for (final p in devices)
          if (idOk(p['id'], 64) && idOk(p['session'], 32))
            word(p['id']): word(p['session']),
    });
    for (final id in before) {
      if (!local(id)) _onRoute(id, false);
    }
    _routeRelay();
  }

  void _routeRelay() {
    if (_allLocal) {
      // Suspend internet traffic when every peer is local. Outstanding
      // external requests retain their original return path until settled.
      if (_events != null || _retry != null || _inFlight != null) _stopEvents();
    } else {
      _listen();
    }
  }

  // Once handed to a LAN socket, an edit can have succeeded even if the
  // response was lost. Never enqueue it again when switching back to Relay.
  void _endLanRequests([String? device]) {
    for (final req in _waiting.values) {
      if (req.local &&
          (device == null || req.device == device) &&
          !req.result.isCompleted) {
        req.result.completeError(
          'Локальное соединение потеряно. Проверь результат перед повторной отправкой.',
        );
      }
    }
  }

  void _stopLan() {
    _lan?.stop();
    _endLanRequests();
  }

  void _onRoute(String device, bool direct) {
    final p = peer(device);
    if (_closed || !_active || p == null) return;
    if (direct) {
      lanNotice = '';
      if (!fresh(_lastDirectHello, 15000)) _lastDirectHello = now();
      unawaited(_hello(p, force: true).catchError((Object _) {}));
    } else {
      _endLanRequests(device);
      if (!signInRequired) {
        // The regular heartbeat is already due on a long-lived LAN session.
        // Redirect it immediately, without sending a second pulse on tick.
        if (fresh(_lastHello, 15000)) {
          unawaited(_hello(p, force: true).catchError((Object _) {}));
        }
        unawaited(tick());
      }
    }
    _routeRelay();
    _notify();
  }

  void _onDirect(String device, Json data) {
    if (_closed || !_active || !local(device)) return;
    if (!const {'hello', 'deskResult', 'revoke'}.contains(data['type'])) return;
    _receive(device, data);
    if (data['type'] == 'revoke') {
      unawaited(
        relay.save().catchError((Object e) {
          lanNotice = e.toString();
          _notify();
        }),
      );
    }
    _notify();
  }

  final Map<String, Json> presence = {};
  final Map<String, _Request> _waiting = {};
  final Map<String, String> _states = {};
  final announcements = StreamController<String>.broadcast();
  Timer? timer;
  Timer? _retry, _burst;
  StreamSubscription<Json?>? _events;
  final List<Json> _frames = [];
  bool _catchUp = true;
  ({String device, String session, String key, String? task, String id})?
  _watch;
  Json? _snapshot;
  int? _snapshotRev;

  Json? snapshot(String device, String key, String? task) {
    final w = _watch;
    if (w == null ||
        w.device != device ||
        w.key != key ||
        w.task != task ||
        !online(device) ||
        w.session != peer(device)?['session'] ||
        grant(device, key) == null ||
        !_active ||
        _closed ||
        (signInRequired && !local(device))) {
      return null;
    }
    return _snapshot;
  }

  void unwatch(String device, String key, String? task) {
    final w = _watch;
    if (w == null || w.device != device || w.key != key || w.task != task) {
      return;
    }
    _clearWatch();
    // Bound a stale subscription even if this best-effort notice is lost.
    if (_active && !_closed && online(device)) {
      unawaited(_hello(peer(device)!).catchError((Object _) {}));
    }
  }

  void _clearWatch() {
    _watch = null;
    _snapshot = null;
    _snapshotRev = null;
  }

  Future<void>? _inFlight;
  bool _pendingRead = false, _active = true, _closed = false, ready = false;
  bool realtime = false, signInRequired = false;
  int _lastHello = 0, _lastRead = 0, _backoff = 2, _generation = 0;
  String _relayFailure = '';
  String get failure => _allLocal ? '' : _relayFailure;
  set failure(String value) => _relayFailure = value;
  String get address => relay.address;
  String get id => relay.id;
  List<Json> get devices => rows(relay.saved['devices']);
  Json? get pending => relay.saved['pending'] as Json?;
  Json? peer(String device) =>
      devices.where((p) => p['id'] == device).firstOrNull;
  bool online(String device) =>
      fresh(presence[device]?['at'], 40000) &&
      (local(device) || (!signInRequired && failure.isEmpty));
  List<Json> projects(String device) =>
      rows(presence[device]?['projects'])
          .where((p) => p['companion'] == true)
          .toList();
  Json? grant(String device, String key) =>
      projects(device).where((p) => p['key'] == key).firstOrNull;
  void _notify() {
    if (!_closed) notifyListeners();
  }

  void _cancelRevoked() {
    final w = _watch;
    if (w != null &&
        (_closed ||
            peer(w.device)?['session'] != w.session ||
            grant(w.device, w.key) == null)) {
      _clearWatch();
    }
    for (final req in _waiting.values) {
      if (!req.result.isCompleted &&
          (_closed ||
              peer(req.device)?['session'] != req.session ||
              grant(req.device, req.key) == null)) {
        req.result.completeError('Нет связи или доступ отозван.');
      }
    }
  }

  Future<void> start() async {
    try {
      await relay.load();
    } catch (e) {
      failure = e.toString();
    }
    if (_closed) return;
    ready = true;
    timer = Timer.periodic(const Duration(seconds: 2), (_) {
      if (!_active || _closed) return;
      if (!fresh(_lastDirectHello, 15000)) {
        _lastDirectHello = now();
        for (final p in devices) {
          if (local(word(p['id']))) {
            unawaited(_hello(p).catchError((Object _) {}));
          }
        }
      }
      if (_allLocal || signInRequired || address.isEmpty || _inFlight != null) {
        return;
      }
      final interval = failure.isNotEmpty
          ? 4000
          : realtime
          ? 60000
          : _waiting.isNotEmpty || pending != null
          ? 2000
          : 10000;
      if (!fresh(_lastRead, interval - 100)) {
        unawaited(tick());
      } else if (!fresh(_lastHello, 15000)) {
        unawaited(_drain());
      }
    });
    _syncLan();
    _listen();
    _notify();
    await tick();
  }

  void _stopEvents() {
    ++_generation;
    _frames.clear();
    _catchUp = true;
    if (!_active || _watch == null || !local(_watch!.device)) {
      _snapshot = null;
      _snapshotRev = null;
    }
    relay.releaseHttp();
    _retry?.cancel();
    _retry = null;
    _burst?.cancel();
    _burst = null;
    unawaited(_events?.cancel());
    _events = null;
    _backoff = 2;
    realtime = false;
  }

  void _listen() {
    if (timer?.isActive != true ||
        _allLocal ||
        _closed ||
        !_active ||
        signInRequired ||
        address.isEmpty ||
        _events != null) {
      return;
    }
    _retry?.cancel();
    _retry = null;
    final stamp = _generation;
    _events = relay.events().listen(
      (frame) {
        if (stamp != _generation) return;
        final ready = !realtime;
        realtime = true;
        _backoff = 2;
        if (frame != null) {
          if (_frames.length >= 32) {
            // Recover overflow from SQLite. Never jump past a missing frame.
            _frames.clear();
            unawaited(tick());
          } else {
            _frames.add(frame);
            if (!_catchUp || _inFlight == null) unawaited(_drain());
          }
          return;
        }
        // Reconcile on ready immediately. During concurrent operations let a
        // single read drain a burst of results. Never extend the deadline.
        if (ready || _waiting.length <= 1) {
          unawaited(tick());
        } else {
          _burst ??= Timer(const Duration(milliseconds: 20), () {
            _burst = null;
            unawaited(tick());
          });
        }
      },
      onDone: () {
        if (stamp != _generation) return;
        _events = null;
        _burst?.cancel();
        _burst = null;
        final wasLive = realtime;
        realtime = false;
        _catchUp = true;
        _frames.clear();
        _notify();
        _retry = Timer(Duration(seconds: _backoff), _listen);
        _backoff = min(60, _backoff * 2);
        if (wasLive) unawaited(tick());
      },
    );
  }

  void visible(bool value) {
    if (_active == value) return;
    _active = value;
    if (value) {
      _lastHello = 0;
      _syncLan();
      _listen();
      unawaited(tick());
    } else {
      _stopLan();
      _stopEvents();
    }
  }

  Future<void> configure(String url, String token) =>
      _configure(relay.connect(url.trim(), token.trim()));

  Future<void> signIn(String url, String login, String password) =>
      _configure(relay.signIn(url.trim(), login.trim(), password));

  Future<void> _configure(Future<void> connection) async {
    final old = address;
    await connection;
    _stopLan();
    _stopEvents();
    _lastHello = 0;
    signInRequired = false;
    if (address != old) {
      presence.clear();
      _states.clear();
      _cancelRevoked();
    }
    failure = '';
    _syncLan();
    _listen();
    _notify();
    await tick();
  }

  Future<void> reset() async {
    await relay.clear();
    _stopLan();
    _stopEvents();
    signInRequired = false;
    presence.clear();
    _states.clear();
    _cancelRevoked();
    failure = '';
    _notify();
  }

  Future<void> join(String code) async {
    final parts = code.trim().split('.');
    if (parts.length != 4 ||
        parts.first != 'HN1' ||
        !idOk(parts[1], 64) ||
        !idOk(parts[2], 32) ||
        !fresh(int.tryParse(parts[3]), 600000) ||
        parts[1] == id ||
        peer(parts[1]) != null) {
      throw 'Нужно действующее приглашение с нового компьютера.';
    }
    relay.saved['pending'] = {
      'id': parts[1],
      'nonce': parts[2],
      'at': int.parse(parts[3]),
    };
    await relay.save();
    _routeRelay();
    _notify();
    await _send(parts[1], {
      'type': 'join',
      'nonce': parts[2],
      'name': Platform.isIOS ? 'iPhone' : 'Телефон',
    });
  }

  Future<void> cancelPair() async {
    relay.saved.remove('pending');
    await relay.save();
    _routeRelay();
    _notify();
  }

  Future<void> forget(String device) async {
    final p = peer(device);
    if (p == null) return;
    relay.saved['devices'] = devices.where((e) => e['id'] != device).toList();
    presence.remove(device);
    _cancelRevoked();
    await relay.save();
    _notify();
    try {
      await _send(device, {'type': 'revoke', 'session': p['session']});
    } catch (_) {}
    _syncLan();
  }

  Future<void> _send(String device, Json data) async {
    final message = {...data, 'v': 1, 'at': now()};
    if (_lan?.send(device, message) != true) await relay.send(device, message);
  }

  Future<void> _hello(Json peer, {bool force = false}) async {
    final w = _watch;
    await _send(peer['id'], {
      'type': 'hello',
      'watch':
          w != null && w.device == peer['id'] && w.session == peer['session']
          ? {'key': w.key, 'task': w.task, 'id': w.id}
          : null,
      if (force || !fresh(presence[peer['id']]?['at'], 40000))
        'requestPresence': true,
      'control': 1,
      'session': peer['session'],
      'lease': nonce(),
      'projects': [],
      'platform': Platform.isIOS ? 'iOS' : 'Android',
      'name': Platform.isIOS ? 'iPhone' : 'Телефон',
      'version': '0.7.8',
      'ready': true,
    });
  }

  Future<void> tick() {
    _burst?.cancel();
    _burst = null;
    if (_closed || !_active || _allLocal || signInRequired || address.isEmpty) {
      return Future.value();
    }
    _pendingRead = true;
    return _drain();
  }

  // Keep exactly one cursor writer. If a changed event arrives while the
  // current page is in flight, perform one trailing read instead of losing it.
  Future<void> _drain() => _inFlight ??= _run();

  Future<void> _run() async {
    try {
      do {
        final read = _pendingRead;
        _pendingRead = false;
        await _sync(read);
      } while ((_pendingRead || (!_catchUp && _frames.isNotEmpty)) &&
          _active &&
          !_closed &&
          !signInRequired &&
          !_allLocal &&
          address.isNotEmpty);
    } finally {
      _inFlight = null;
      _notify();
    }
  }

  Future<void> _sync(bool read) async {
    final generation = _generation;
    try {
      // Catch up after a foreground transition without a 2s pause for
      // every page of old heartbeats. Keep each burst bounded.
      final state = relay.saved;
      if (read) {
        _catchUp = true;
        _lastRead = now();
      }
      final reconcile = read || (_catchUp && _frames.isNotEmpty);
      for (
        var page = 0;
        (reconcile || _frames.isNotEmpty) && page < 16;
        page++
      ) {
        final cursor = state['cursor'] as int? ?? 0;
        final List<Json> entries;
        if (reconcile) {
          entries = await relay.poll(cursor);
          if (generation != _generation || !identical(state, relay.saved)) {
            return;
          }
          if (entries.length < 16) _catchUp = false;
        } else {
          final batch = List<Json>.of(_frames);
          _frames.clear();
          entries = [
            for (final item in batch)
              if (item['seq'] > cursor) relay.openFrame(item),
          ];
        }
        if (generation != _generation || !identical(state, relay.saved)) return;
        var highest = cursor;
        for (final entry in entries) {
          if (entry['seq'] is! int || entry['seq'] <= highest) continue;
          highest = entry['seq'];
          if (entry['data'] is Json && idOk(entry['from'], 64)) {
            final data = entry['data'] as Json;
            if (data.containsKey('lanSeq') || data.containsKey('lanNonce')) {
              continue;
            }
            _receive(entry['from'], data);
          }
        }
        if (highest <= cursor) break;
        state['cursor'] = highest;
        if (!reconcile) {
          failure = '';
          _notify();
        }
        await relay.save();
        if (generation != _generation || !identical(state, relay.saved)) return;
        if (!reconcile || entries.length < 16) break;
        if (page == 15) _pendingRead = true;
      }
      if (pending != null && !fresh(pending?['at'], 600000)) await cancelPair();
      if (now() - _lastHello >= 15000) {
        _lastHello = now();
        for (final device in devices) {
          if (generation != _generation) return;
          if (!local(word(device['id']))) await _hello(device);
        }
      }
      if (read && generation == _generation) failure = '';
    } catch (e) {
      if (generation != _generation) return;
      _catchUp = true;
      failure = e.toString();
      if (e is RelayException && e.signInRequired) {
        signInRequired = true;
        _stopEvents();
      }
    }
  }

  void _receive(String from, Json m) {
    // Revocation is irreversible within this pairing session. A device
    // waking after more than a minute must still apply a delayed revoke.
    final ttl = m['type'] == 'revoke' ? 3600000 : 60000;
    if (m['v'] != 1 || !fresh(m['at'], ttl)) return;
    final other = peer(from);
    if (m['type'] == 'paired' &&
        other == null &&
        pending?['id'] == from &&
        pending?['nonce'] == m['nonce'] &&
        fresh(pending?['at'], 600000) &&
        idOk(m['session'], 32) &&
        word(m['name']).isNotEmpty) {
      relay.saved['devices'] = [
        ...devices,
        {'id': from, 'session': m['session'], 'name': m['name']},
      ];
      relay.saved.remove('pending');
      _lastHello = 0;
      _syncLan();
      return;
    }
    if (other == null || other['session'] != m['session']) return;
    if (m['type'] == 'revoke') {
      relay.saved['devices'] = devices.where((e) => e['id'] != from).toList();
      presence.remove(from);
      _cancelRevoked();
      _syncLan();
      return;
    }
    if (m['type'] == 'hello' &&
        idOk(m['lease'], 32) &&
        fresh(m['at'], 40000) &&
        (presence[from]?['at'] ?? 0) < m['at'] &&
        m['projects'] is List &&
        ['macOS', 'Windows'].contains(m['platform'])) {
      presence[from] = m;
      _cancelRevoked();
      final w = _watch;
      if (w != null && w.device == from) {
        final update = m['snapshot'];
        final data = update is Json ? update['data'] : null;
        if (update is Json &&
            update['id'] == w.id &&
            update['key'] == w.key &&
            update['rev'] is int &&
            data is Json &&
            (w.task == null
                ? data['tasks'] is List && data['total'] is int
                : data['task'] is Json &&
                      data['task']['id'] == w.task &&
                      data['messages'] is List)) {
          if (_snapshotRev != update['rev']) {
            _snapshotRev = update['rev'] as int;
            _snapshot = data;
          }
        } else {
          _snapshot = null;
          _snapshotRev = null;
        }
      }
      for (final g in projects(from)) {
        for (final task in rows(g['events'])) {
          final key = '$from/${g['key']}/${task['id']}';
          final state = word(task['state']), previous = _states[key];
          _states[key] = '$state/${task['rev']}';
          if (previous != null &&
              previous != _states[key] &&
              ['waiting', 'error', 'done'].contains(state)) {
            announcements.add(
              '${g['name']} · ${task['id']} · ${state == 'waiting'
                  ? 'Нужен ответ'
                  : state == 'done'
                  ? 'Готово'
                  : 'Ошибка'}',
            );
          }
        }
      }
    }
    if (m['type'] != 'deskResult') return;
    final req = _waiting[m['request']];
    if (req == null ||
        req.result.isCompleted ||
        req.device != from ||
        req.session != m['session'] ||
        req.key != m['key'] ||
        req.action != m['action'] ||
        grant(from, req.key) == null) {
      return;
    }
    if (m['data'] is Json) {
      req.result.complete(m['data']);
    } else {
      req.result.completeError(
        word(m['error']).isEmpty ? 'Не удалось получить ответ' : m['error'],
      );
    }
  }

  Future<Json> call(
    String device,
    String key,
    String action,
    Json params,
  ) async {
    final target = peer(device), hello = presence[device];
    if (_closed ||
        !_active ||
        target == null ||
        hello == null ||
        !online(device) ||
        grant(device, key) == null) {
      throw 'Нет связи или доступ отозван.';
    }
    final req = _Request(device, target['session'], key, action, local(device)),
        token = nonce();
    if (params['watch'] == true && (action == 'chat' || action == 'tasks')) {
      final task = action == 'chat' ? params['task'] as String? : null;
      final w = _watch;
      if (w == null ||
          w.device != device ||
          w.key != key ||
          w.task != task ||
          w.session != req.session) {
        _clearWatch();
        _watch = (
          device: device,
          key: key,
          session: req.session,
          task: task,
          id: nonce(),
        );
      }
      params = {...params, 'watch': _watch!.id};
    }
    _waiting[token] = req;
    // Do not automatically replay mutations after timeout.
    try {
      final future = req.result.future;
      unawaited(future.then<void>((_) {}, onError: (Object _) {}));
      try {
        await _send(device, {
          'type': 'desk',
          'session': req.session,
          'request': token,
          'lease': hello['lease'],
          'key': key,
          'action': action,
          'params': params,
        });
      } on RelayException catch (e) {
        // The relay can accept a command and lose its HTTP receipt. The
        // desktop may still confirm the action on the next polling cycles.
        if (!e.uncertain ||
            !const {
              'send',
              'answer',
              'stop',
              'merge',
              'wsSave',
              'termStart',
              'termStop',
              'ptyOpen',
              'ptyWrite',
              'ptyStop',
              'mediaUpload',
            }.contains(action)) {
          rethrow;
        }
        return await future.timeout(
          const Duration(seconds: 8),
          onTimeout: () => throw 'Действие могло выполниться. Проверь состояние на компьютере перед повторной отправкой.',
        );
      }
      return await future.timeout(
        const Duration(seconds: 35),
        onTimeout: () => throw 'Компьютер не ответил. Проверь состояние перед повторной отправкой.',
      );
    } finally {
      _waiting.remove(token);
      if (_allLocal) _routeRelay();
    }
  }

  @override
  void dispose() {
    _closed = true;
    _lan?.stop();
    _stopEvents();
    _cancelRevoked();
    timer?.cancel();
    announcements.close();
    super.dispose();
  }
}
