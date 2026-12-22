// Mobile counterpart of src-tauri/src/link.rs. Pairing, sessions and replay
// policy belong to the caller. The server sees only a mailbox ID and a box.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/services.dart' show EventChannel;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:pinenacl/tweetnacl.dart' show TweetNaCl;
import 'package:pinenacl/x25519.dart';

part 'lan.dart';

typedef _Json = Map<String, dynamic>;

class RelayException implements Exception {
  final String message;
  final bool uncertain;
  final bool signInRequired;
  const RelayException(
    this.message, {
    this.uncertain = false,
    this.signInRequired = false,
  });
  @override
  String toString() => message;
}

const _domain = 'herness-link-v1';
const _limit = 131072;
const _maxSeq = 9007199254740991;
const _timeout = Duration(seconds: 8);
const _storageError = RelayException(
  'Не удалось открыть или сохранить ключи связи на телефоне.',
);
const _protocol = RelayException('Сервер связи вернул неверный ответ.');
const _noReceipt = RelayException(
  'Сервер не подтвердил отправку сообщения.',
  uncertain: true,
);
const _recipient = RelayException('Проверь идентификатор другого устройства.');
const _disconnected = RelayException('Сначала подключи сервер связи.');
const _expired = RelayException(
  'Сеанс завершён. Открой настройки Relay и войди снова.',
  signInRequired: true,
);
const _tooLarge = RelayException('Сообщение слишком большое для отправки.');
const _hex = Base16Encoder.instance;

String _origin(String raw) {
  const invalid = RelayException(
    'Укажи адрес HTTPS без логина, пути и параметров.',
  );
  if (raw.length > 1024 || raw.contains(RegExp(r'[\s\x00-\x1f\x7f@?#%\\]'))) {
    throw invalid;
  }
  final match = RegExp(
    r'^https?://([^/]+)/?$',
    caseSensitive: false,
  ).firstMatch(raw);
  if (match == null) throw invalid;
  final authority = match.group(1)!;
  final local = RegExp(r'^127\.0\.0\.1(:[0-9]+)?$').hasMatch(authority);
  try {
    final uri = Uri.parse(raw);
    if (uri.host.isEmpty ||
        uri.userInfo.isNotEmpty ||
        authority.endsWith(':') ||
        uri.port < 1 ||
        uri.port > 65535 ||
        (uri.scheme != 'https' && !local)) {
      throw invalid;
    }
    return uri.origin;
  } on FormatException {
    throw invalid;
  }
}

void _validateToken(String token) {
  if (token.length < 32 ||
      token.length > 128 ||
      token.contains(RegExp(r'[^A-Za-z0-9_-]'))) {
    throw const RelayException(
      'Проверь токен сервера. Допустимы 32–128 латинских букв, цифр, знаков «-» и «_».',
    );
  }
}

bool _sequence(dynamic value) => value is int && value >= 1 && value <= _maxSeq;
String _encode(List<int> bytes) => base64Url.encode(bytes).replaceAll('=', '');

class Relay {
  static const _record = 'herness.relay.v1';
  static const _storage = FlutterSecureStorage(
    iOptions: IOSOptions(
      accessibility: KeychainAccessibility.unlocked_this_device,
    ),
    aOptions: AndroidOptions(encryptedSharedPreferences: true),
  );

  PrivateKey? _key;
  String _address = '', _token = '';
  String _login = '';
  int? _expires;
  String get loginName => _login;
  String get address => _address;
  String get id => _key == null ? '' : _hex.encode(_key!.publicKey);
  Map<String, dynamic> saved = {};

  // Serialize configuration changes and writes. A failed operation must not
  // block later attempts or publish a half-saved server configuration.
  Future<void> _tail = Future.value();
  Future<void> _serialize(Future<void> Function() action) {
    final next = _tail.then((_) => action());
    _tail = next.catchError((Object _) {});
    return next;
  }

  Future<void> load() => _serialize(() async {
    try {
      final raw = await _storage.read(key: _record);
      if (raw == null) {
        final key = PrivateKey.generate();
        await _write(key, '', '', {});
        _key = key;
        _address = _token = '';
        _login = '';
        _expires = null;
        saved = {};
        return;
      }
      final data = jsonDecode(raw) as _Json;
      final key = PrivateKey(
        base64Url.decode(base64Url.normalize(data['secret'] as String)),
      );
      final url = data['url'] as String;
      final token = data['token'] as String;
      final state = data['saved'] as _Json;
      if (url.isNotEmpty) {
        if (_origin(url) != url) throw _storageError;
        _validateToken(token);
      } else if (token.isNotEmpty) {
        throw _storageError;
      }
      _key = key;
      _address = url;
      _token = token;
      _login = data['login'] as String? ?? '';
      _expires = data['expires'] as int?;
      saved = state;
    } catch (_) {
      // Never replace an unreadable identity or expose its encoded bytes.
      throw _storageError;
    }
  });

  Future<void> _write(
    PrivateKey? key,
    String url,
    String token,
    _Json state, {
    String login = '',
    int? expires,
  }) async {
    if (key == null) throw _storageError;
    try {
      await _storage.write(
        key: _record,
        value: jsonEncode({
          'secret': _encode(key),
          'url': url,
          'token': token,
          if (login.isNotEmpty) 'login': login,
          'expires': ?expires,
          'saved': state,
        }),
      );
    } catch (_) {
      throw _storageError;
    }
  }

  Future<void> save() => _serialize(
    () =>
        _write(_key, address, _token, saved, login: _login, expires: _expires),
  );

  Future<void> connect(String url, String token) => _serialize(() async {
    if (_key == null) throw _storageError;
    await _configure(_origin(url), token);
  });

  Future<void> signIn(String url, String login, String password) =>
      _serialize(() async {
        if (_key == null) throw _storageError;
        final origin = _origin(url);
        if (login.isEmpty ||
            login.length > 128 ||
            password.isEmpty ||
            utf8.encode(password).length > 1024) {
          throw const RelayException('Проверь логин и пароль от Relay.');
        }
        final challenge = (await _post(
          origin,
          '',
          'challenge',
          {},
          4096,
        ))['challenge'];
        if (challenge is! String ||
            challenge.isEmpty ||
            challenge.length > 2048) {
          throw _protocol;
        }
        final result = await _post(origin, '', 'login', {
          'challenge': challenge,
          'login': login,
          'password': password,
        }, 4096);
        final token = result['token'], expires = result['expires'];
        if (token is! String ||
            expires is! int ||
            expires <= DateTime.now().millisecondsSinceEpoch) {
          throw _protocol;
        }
        await _configure(origin, token, login: login, expires: expires);
      });

  Future<void> _configure(
    String origin,
    String token, {
    String login = '',
    int? expires,
  }) async {
    _validateToken(token);
    await _page(origin, token, 0);
    final state = origin == address ? saved : <String, dynamic>{};
    await _write(_key, origin, token, state, login: login, expires: expires);
    _address = origin;
    _token = token;
    _login = login;
    _expires = expires;
    saved = state;
  }

  Future<void> clear() => _serialize(() async {
    await _write(_key, '', '', {});
    _address = _token = '';
    _login = '';
    _expires = null;
    saved = {};
  });

  void _connected() {
    if (address.isEmpty) throw _disconnected;
    if (_expires != null &&
        _expires! <= DateTime.now().millisecondsSinceEpoch) {
      throw _expired;
    }
  }

  // Null means "catch up through SQLite" (ready, or a legacy changed event).
  // Keep the frame opaque until the ordered cursor writer can consume it.
  Stream<Map<String, dynamic>?> events() {
    if (_key == null || _address.isEmpty) return const Stream.empty();
    final endpoint = Uri.parse('$_address/v1/events');
    final token = _token, inbox = id;
    final http = HttpClient()
      ..connectionTimeout = _timeout
      ..findProxy = (uri) {
        if (uri != endpoint) throw _protocol;
        return 'DIRECT';
      };
    WebSocket? socket;
    Timer? deadline;
    late final StreamController<_Json?> notices;
    void stop() {
      deadline?.cancel();
      http.close(force: true);
      unawaited(socket?.close());
      if (!notices.isClosed) unawaited(notices.close());
    }

    Future<void> open() async {
      try {
        _connected();
        deadline = Timer(_timeout, stop);
        final ws = await WebSocket.connect(
          endpoint
              .replace(scheme: endpoint.scheme == 'https' ? 'wss' : 'ws')
              .toString(),
          headers: {
            HttpHeaders.authorizationHeader: 'Bearer $token',
            'X-Herness-Inbox': inbox,
            'X-Herness-Delivery': 'message',
          },
          compression: CompressionOptions.compressionOff,
          customClient: http,
        );
        if (notices.isClosed) {
          await ws.close();
          return;
        }
        socket = ws;
        ws.pingInterval = const Duration(seconds: 30);
        var ready = false, delivery = false;
        ws.listen(
          (message) {
            if (notices.isClosed) return;
            if (message is! String || message.length > 2 * _limit + 1024) {
              stop();
              return;
            }
            try {
              final item = jsonDecode(message);
              if (item is! _Json) return stop();
              if (!ready && item['type'] == 'ready') {
                ready = true;
                delivery = item['delivery'] == 'message';
                deadline?.cancel();
                notices.add(null);
              } else if (ready && item['type'] == 'changed') {
                notices.add(null);
              } else if (delivery &&
                  item['type'] == 'message' &&
                  _sequence(item['seq']) &&
                  item['body'] is String &&
                  (item['body'] as String).length <= _limit) {
                notices.add(item);
              } else {
                stop();
              }
            } on FormatException {
              stop();
            }
          },
          onDone: stop,
          onError: (Object _) => stop(),
          cancelOnError: true,
        );
      } catch (_) {
        stop();
      }
    }

    notices = StreamController<_Json?>(onListen: open, onCancel: stop);
    return notices.stream;
  }

  Box _channel(String peer) {
    if (peer.length != 64 || peer.contains(RegExp('[^a-f0-9]')) || peer == id) {
      throw _recipient;
    }
    final bytes = _hex.decode(peer);
    if (bytes.last & 0x80 != 0) throw _recipient;
    final key = _key!;
    // Match the native contributory-behavior check before constructing Box.
    final shared = TweetNaCl.crypto_scalarmult(
      Uint8List(32),
      key.asTypedList,
      bytes,
    );
    final valid = shared.fold<int>(0, (value, b) => value | b) != 0;
    shared.fillRange(0, shared.length, 0);
    if (!valid) throw _recipient;
    return Box(myPrivateKey: key, theirPublicKey: PublicKey(bytes));
  }

  String _seal(String to, _Json data) {
    final box = _channel(to);
    final plain = utf8.encode(jsonEncode([_domain, id, to, data]));
    if (plain.length > _limit * 3 ~/ 4) throw _tooLarge;
    final body = 'v1.$id.${_encode(box.encrypt(plain))}';
    if (body.length > _limit) throw _tooLarge;
    return body;
  }

  _Json _open(int seq, dynamic body) {
    final skipped = <String, dynamic>{'seq': seq};
    if (body is! String ||
        body.length > _limit ||
        !body.startsWith('v1.') ||
        body.length < 68 ||
        body[67] != '.') {
      return skipped;
    }
    try {
      final from = body.substring(3, 67);
      final raw = body.substring(68);
      if (raw.contains(RegExp('[^A-Za-z0-9_-]'))) return skipped;
      final packet = base64Url.decode(base64Url.normalize(raw));
      if (packet.length < 40 || _encode(packet) != raw) return skipped;
      final plain = _channel(from).decrypt(EncryptedMessage.fromList(packet));
      final parts = jsonDecode(utf8.decode(plain));
      if (parts is List &&
          parts.length == 4 &&
          parts[0] == _domain &&
          parts[1] == from &&
          parts[2] == id &&
          parts[3] is _Json) {
        return {'seq': seq, 'from': from, 'data': parts[3]};
      }
    } catch (_) {
      // Still advance past a malformed, unauthenticated or misrouted packet.
    }
    return skipped;
  }

  Map<String, dynamic> openFrame(Map<String, dynamic> item) =>
      _open(item['seq'] as int, item['body']);

  // Keep HTTPS warm across sends, catch-up reads and presence renewals.
  // Never reuse a connection after a change of endpoint or foreground session.
  HttpClient? _pool;
  String? _poolOrigin;
  void releaseHttp() {
    _pool?.close();
    _pool = null;
    _poolOrigin = null;
  }

  Future<void> send(String to, Map<String, dynamic> data) async {
    _connected();
    final body = _seal(to, data);
    final receipt = await _post(
      address,
      _token,
      'send',
      {'to': to, 'body': body},
      4096,
      transient:
          data['type'] == 'desk' &&
          data['action'] is String &&
          (data['action'] as String).startsWith('pty'),
    );
    if (!_sequence(receipt['seq'])) throw _noReceipt;
  }

  Future<List<_Json>> _page(String url, String token, int after) async {
    if (after < 0 || after > _maxSeq) throw _protocol;
    final result = await _post(url, token, 'poll', {
      'to': id,
      'after': after,
    }, 16 * _limit * 2 + 4096);
    final rows = result['messages'];
    if (rows is! List ||
        rows.length > 16 ||
        rows.any((m) => m is! _Json || !_sequence(m['seq']))) {
      throw _protocol;
    }
    final ordered = rows.cast<_Json>().toList();
    ordered.sort((a, b) => (a['seq'] as int).compareTo(b['seq'] as int));
    return ordered;
  }

  Future<List<Map<String, dynamic>>> poll(int after) async {
    _connected();
    final origin = address, token = _token;
    final rows = await _page(origin, token, after);
    if (origin != address || token != _token) return [];
    final messages = <_Json>[];
    for (final row in rows) {
      final seq = row['seq'] as int;
      if (seq <= after) continue;
      messages.add(_open(seq, row['body']));
      after = seq;
    }
    return messages;
  }

  Future<_Json> _post(
    String url,
    String token,
    String path,
    _Json data,
    int limit, {
    bool transient = false,
  }) async {
    if (url != _poolOrigin) releaseHttp();
    _poolOrigin = url;
    final client = _pool ??= HttpClient()
      ..connectionTimeout = _timeout
      ..idleTimeout = const Duration(seconds: 45)
      ..maxConnectionsPerHost = 8
      ..findProxy = (_) => 'DIRECT';
    HttpClientRequest? connection;
    HttpClientResponse? incoming;
    var reusable = false;
    var awaitingReceipt = false;
    Future<_Json> request() async {
      final req = connection = await client.postUrl(Uri.parse('$url/v1/$path'));
      req.followRedirects = false;
      req.headers.contentType = ContentType.json;
      // PTY frames are only useful to an active session. Use the existing
      // short-lived queue so idle reads don't accumulate for an hour.
      if (transient) req.headers.set('X-Herness-Lifetime', 'presence');
      if (token.isNotEmpty) {
        req.headers.set(HttpHeaders.authorizationHeader, 'Bearer $token');
      }
      req.add(utf8.encode(jsonEncode(data)));
      awaitingReceipt = path == 'send';
      final response = incoming = await req.close();
      if (awaitingReceipt &&
          response.statusCode >= 500 &&
          response.statusCode != 507) {
        throw _noReceipt;
      }
      if (path == 'challenge' &&
          const {401, 403, 404}.contains(response.statusCode)) {
        throw const RelayException(
          'Этот Relay не поддерживает вход по паролю. Выбери «Ключ сервера».',
        );
      }
      if (token.isEmpty && response.statusCode == 429) {
        throw const RelayException(
          'Вход временно ограничен. Подожди и попробуй позже.',
        );
      }
      switch (response.statusCode) {
        case 200:
          break;
        case 401:
        case 403:
          if (path == 'login') {
            throw const RelayException('Проверь логин и пароль от Relay.');
          }
          if (token == _token && _login.isNotEmpty) throw _expired;
          throw const RelayException(
            'Сервер отклонил ключ. Проверь настройки Relay.',
            signInRequired: true,
          );
        case 413:
          throw _tooLarge;
        case 429:
        case 503:
          throw const RelayException('Сервер занят. Повтори попытку позже.');
        case 507:
          throw const RelayException('Очередь сообщений на сервере заполнена.');
        default:
          throw _protocol;
      }
      if (response.contentLength > limit) throw _protocol;
      final bytes = BytesBuilder(copy: false);
      await for (final chunk in response) {
        if (bytes.length + chunk.length > limit) throw _protocol;
        bytes.add(chunk);
      }
      final result = jsonDecode(utf8.decode(bytes.takeBytes()));
      if (result is! _Json) throw _protocol;
      reusable = true;
      return result;
    }

    try {
      return await request().timeout(_timeout);
    } on RelayException catch (e) {
      if (awaitingReceipt && identical(e, _protocol)) throw _noReceipt;
      rethrow;
    } on FormatException {
      if (awaitingReceipt) throw _noReceipt;
      throw _protocol;
    } catch (_) {
      if (awaitingReceipt) throw _noReceipt;
      throw const RelayException(
        'Не удалось подключиться к серверу. Проверь адрес и соединение.',
      );
    } finally {
      if (!reusable) {
        connection?.abort();
        // Cancel only this response, never a concurrent command on the pool.
        if (incoming != null) {
          try {
            await incoming!.listen(null, onError: (Object _) {}).cancel();
          } catch (_) {}
        }
        if (identical(_pool, client)) releaseHttp();
      }
    }
  }
}
