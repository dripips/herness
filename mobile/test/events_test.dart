import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

Future<void> until(bool Function() check, {String? reason}) async {
  final watch = Stopwatch()..start();
  while (!check() && watch.elapsedMilliseconds < 4200) {
    await Future<void>.delayed(const Duration(milliseconds: 15));
  }
  expect(check(), isTrue, reason: reason);
}

void main() {
  late HttpServer host;
  late String origin;
  late Companion client;
  late List<WebSocket> sockets;
  late List<int> cursors;
  final messages = <Json>[];
  String? desktop;
  bool deliver = true;
  Completer<void>? hold;
  int loginStatus = 200, pollStatus = 200, challengeStatus = 200;
  final token = 't' * 43;
  const password = '  fixture secret   ';
  setUp(() async {
    FlutterSecureStorage.setMockInitialValues({});
    host = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    origin = 'http://127.0.0.1:${host.port}';
    sockets = [];
    cursors = [];
    messages.clear();
    desktop = null;
    deliver = true;
    loginStatus = pollStatus = challengeStatus = 200;
    hold = null;
    client = Companion(Relay());
    await client.start();
    host.listen((req) async {
      final path = req.uri.path;
      final auth = req.headers.value('authorization');
      if (path == '/v1/events') {
        expect(auth, 'Bearer $token');
        expect(req.headers.value('x-herness-inbox'), client.id);
        expect(req.headers.value('x-herness-delivery'), 'message');
        expect(req.uri.query, isEmpty);
        final ws = await WebSocketTransformer.upgrade(req);
        sockets.add(ws);
        ws.listen((_) {
          fail('Events are one-way');
        });
        ws.add(
          desktop == null
              ? '{"type":"ready"}'
              : '{"type":"ready","delivery":"message"}',
        );
        return;
      }
      final data = jsonDecode(await utf8.decoder.bind(req).join());
      final res = req.response;
      res.headers.contentType = ContentType.json;
      if (path == '/v1/challenge') {
        expect(data, isEmpty);
        expect(auth, isNull);
        res.statusCode = challengeStatus;
        res.write('{"challenge":"test-signed-ticket"}');
      } else if (path == '/v1/login') {
        expect(auth, isNull);
        expect(data, {
          'login': 'operator',
          'password': password,
          'challenge': 'test-signed-ticket',
        });
        res.statusCode = loginStatus;
        res.write(jsonEncode({'token': token, 'expires': now() + 60000}));
      } else if (desktop != null && path == '/v1/send') {
        expect(auth, 'Bearer $token');
        if (data['to'] == client.id) {
          final frame = <String, dynamic>{
            'seq': messages.length + 1,
            'body': data['body'],
          };
          messages.add(frame);
          if (deliver) {
            sockets.last.add(jsonEncode({'type': 'message', ...frame}));
          }
        } else {
          expect(data['to'], desktop);
        }
        res.write(
          jsonEncode({
            'seq': data['to'] == client.id
                ? messages.length
                : messages.length + 1,
          }),
        );
      } else if (desktop != null &&
          path == '/v1/poll' &&
          data['to'] == desktop) {
        res.write('{"messages":[]}');
      } else {
        expect(path, '/v1/poll');
        expect(auth, 'Bearer $token');
        expect(data['to'], client.id);
        cursors.add(data['after']);
        res.statusCode = pollStatus;
        final paused = hold;
        // Freeze the read before pausing so a later WS frame is the only
        // immediate copy of a message that arrives during this HTTP request.
        final page = messages.where((m) => m['seq'] > data['after']).toList();
        if (paused != null) await paused.future;
        res.write(
          desktop != null
              ? jsonEncode({'messages': page})
              : paused == null
              ? '{"messages":[]}'
              : '{"messages":[{"seq":5,"body":"invalid envelope"}]}',
        );
      }
      await res.close();
    });
    addTearDown(() async {
      client.dispose();
      if (hold != null && !hold!.isCompleted) hold!.complete();
      await Future.wait(sockets.map((s) => s.close()));
      await host.close(force: true);
    });
  });
  test('Direct encrypted frames need no poll, survive an overlapping read, and catch up once after disconnect', () async {
    FlutterSecureStorage.setMockInitialValues({});
    final peer = Relay();
    addTearDown(peer.releaseHttp);
    await peer.load();
    desktop = peer.id;
    await peer.connect(origin, token);
    final session = nonce(), key = nonce();
    await client.configure(origin, token);
    await until(() => client.realtime);
    await client.tick();
    client.relay.saved['devices'] = [
      {'id': peer.id, 'session': session, 'name': 'Mac'},
    ];
    int stamp = now();
    Future<void> send(String name) => peer.send(client.id, {
      'v': 1,
      'at': ++stamp,
      'type': 'hello',
      'session': session,
      'lease': nonce(),
      'platform': 'macOS',
      'projects': [
        {'key': key, 'name': name, 'companion': true, 'access': 'read'},
      ],
    });
    bool showing(String name) => client.grant(peer.id, key)?['name'] == name;
    final baseline = cursors.length;
    await send('First');
    await until(() => showing('First'));
    expect(client.relay.saved['cursor'], 1);
    expect(cursors, hasLength(baseline));

    hold = Completer<void>();
    final pending = client.tick();
    await until(() => cursors.length == baseline + 1);
    await send('During read');
    hold!.complete();
    hold = null;
    await pending;
    await until(() => showing('During read'));
    expect(client.relay.saved['cursor'], 2);
    expect(cursors, hasLength(baseline + 1));

    await sockets.single.close();
    await until(() => !client.realtime && cursors.length > baseline + 1);
    deliver = false;
    await send('While away');
    await until(
      () => sockets.length == 2 && client.realtime && showing('While away'),
    );
    expect(cursors.last, 2);
    expect(client.relay.saved['cursor'], 3);
    final restored = cursors.length;
    await send('Next');
    final packet = messages.last;
    sockets.last.add(jsonEncode({'type': 'message', ...packet, 'seq': 3}));
    await Future<void>.delayed(const Duration(milliseconds: 60));
    expect(
      showing('While away'),
      isTrue,
      reason: 'Replayed sequence must not be applied',
    );
    sockets.last.add(jsonEncode({'type': 'message', ...packet}));
    await until(() => showing('Next'));
    expect(client.relay.saved['cursor'], 4);
    expect(cursors, hasLength(restored));
  });
  test('Connect once, read on notification, drain changed while polling, restore after background', () async {
    await client.signIn(origin, 'operator', password);
    await until(() => client.realtime);
    await client.tick();
    final count = cursors.length;
    expect(sockets, hasLength(1));
    await Future<void>.delayed(const Duration(milliseconds: 2200));
    expect(cursors, hasLength(count), reason: 'No two-second loop while live');
    hold = Completer();
    sockets.first.add('{"type":"changed"}');
    await until(() => cursors.length == count + 1);
    sockets.first.add('{"type":"changed"}');
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(cursors, hasLength(count + 1));
    hold!.complete();
    hold = null;
    await until(() => cursors.length == count + 2);
    expect(cursors.last, 5);
    client.visible(false);
    await until(() => sockets.first.readyState == WebSocket.closed);
    expect(client.realtime, isFalse);
    client.visible(true);
    await until(() => sockets.length == 2 && client.realtime);
    expect(cursors.last, 5);
    await sockets.last.close();
    await until(() => !client.realtime);
    await until(() => sockets.length == 3 && client.realtime);
    await client.reset();
    expect(client.realtime, isFalse);
    await until(() => sockets.last.readyState == WebSocket.closed);
  });
  test('Same-origin login refresh preserves pairing. No password persisted or sent to legacy endpoints', () async {
    await client.configure(origin, token);
    await until(() => client.realtime);
    final original = client.id;
    client.relay.saved['cursor'] = 42;
    client.relay.saved['devices'] = [
      {'id': 'a' * 64, 'session': 'b' * 32, 'name': 'Mac'},
    ];
    await client.relay.save();
    client.visible(false);
    await client.signIn(origin, 'operator', password);
    final stored = await const FlutterSecureStorage().readAll();
    expect(stored.values.join(), isNot(contains(password)));
    final restored = Relay();
    await restored.load();
    expect(restored.id, original);
    expect(restored.loginName, 'operator');
    expect(restored.saved['cursor'], 42);
    expect(restored.saved['devices'].single['name'], 'Mac');
    client.relay.saved.remove('devices');
    client.visible(true);
    await until(() => client.realtime);
    pollStatus = 401;
    await client.tick();
    expect(client.signInRequired, true);
    expect(client.realtime, false);
    pollStatus = 200;
    await client.signIn(origin, 'operator', password);
    expect(client.signInRequired, false);
    expect(client.relay.saved['cursor'], 42);
  });
  test('No session saved on refused password, blocked challenge, legacy endpoint or cleartext LAN address', () async {
    final problem = throwsA(isA<RelayException>());
    loginStatus = 401;
    await expectLater(client.signIn(origin, 'operator', password), problem);
    challengeStatus = 429;
    await expectLater(client.signIn(origin, 'operator', password), problem);
    challengeStatus = 404;
    await expectLater(client.signIn(origin, 'operator', password), problem);
    await expectLater(
      client.signIn('http://192.168.10.2', 'operator', password),
      problem,
    );
    expect(client.address, isEmpty);
    expect(cursors, isEmpty);
    expect(sockets, isEmpty);
  });
}
