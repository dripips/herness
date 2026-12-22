import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/relay.dart';

const token = 'only-local-synthetic-mobile-token-00001';
typedef Json = Map<String, dynamic>;

class Mailbox {
  late final HttpServer server;
  final List<Json> rows = [];
  String get url => 'http://127.0.0.1:${server.port}';
  int calls = 0;
  int status = 200;
  Json? override;

  Future<void> start() async {
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    server.listen((req) async {
      calls++;
      final res = req.response;
      try {
        expect(req.method, 'POST');
        expect(req.headers.value('authorization'), 'Bearer $token');
        final data = jsonDecode(await utf8.decoder.bind(req).join()) as Json;
        final to = data['to'];
        expect(to, matches(RegExp('^[a-f0-9]{64}\$')));
        res.headers.contentType = ContentType.json;
        res.statusCode = status;
        if (status == 307) res.headers.set('location', '$url/v1/redirected');
        if (status != 200) return;
        if (override != null) {
          res.write(jsonEncode(override));
          return;
        }
        if (req.uri.path == '/v1/send') {
          expect(data.keys, unorderedEquals(['to', 'body']));
          final body = data['body'] as String;
          expect(body, matches(RegExp(r'^v1\.[a-f0-9]{64}\.[A-Za-z0-9_-]+$')));
          expect(body.length, lessThanOrEqualTo(131072));
          rows.add({...data, 'seq': rows.length + 1});
          res.write(jsonEncode({'seq': rows.length}));
        } else {
          expect(req.uri.path, '/v1/poll');
          expect(data.keys, unorderedEquals(['to', 'after']));
          final messages = rows
              .where((r) => r['to'] == to && r['seq'] > data['after'])
              .take(16)
              .map((r) => {'seq': r['seq'], 'body': r['body']})
              .toList();
          res.write(jsonEncode({'messages': messages.reversed.toList()}));
        }
      } finally {
        await res.close();
      }
    });
  }
}

Future<Relay> device(Mailbox box) async {
  FlutterSecureStorage.setMockInitialValues({});
  final d = Relay();
  await d.load();
  await d.connect('${box.url}/', token);
  return d;
}

void main() {
  final failure = throwsA(isA<RelayException>());
  late Mailbox box;
  setUp(() async {
    box = Mailbox();
    await box.start();
  });

  test(
    'A lost send receipt is distinct from a rejected request or poll',
    () async {
      final phone = await device(box), peer = await device(box);
      Matcher rejected(bool uncertain) => throwsA(
        isA<RelayException>().having(
          (e) => e.uncertain,
          'uncertain',
          uncertain,
        ),
      );
      for (final status in [401, 413, 429, 502, 503, 507]) {
        box.status = status;
        final before = box.calls;
        await expectLater(
          phone.send(peer.id, {'action': 'send'}),
          rejected(status == 502 || status == 503),
        );
        await expectLater(phone.poll(0), rejected(false));
        expect(box.calls, before + 2);
      }
      box.status = 200;
      box.override = {'seq': 0};
      await expectLater(
        phone.send(peer.id, {'action': 'stop'}),
        rejected(true),
      );
    },
  );

  test(
    'One identity, persisted cursor and peers, safe disconnect and restart',
    () async {
      final d = await device(box);
      expect(d.address, box.url);
      d.saved = {
        'cursor': 8,
        'peers': ['test'],
      };
      await d.save();
      await d.connect(box.url, token);
      final next = Relay();
      await next.load();
      expect(next.id, d.id);
      expect(next.saved, d.saved);
      expect(next.address, d.address);
      await next.clear();
      await next.load();
      expect(next.id, d.id);
      expect(next.address, isEmpty);
      expect(next.saved, isEmpty);
      await expectLater(next.poll(0), failure);
      final corrupt = {'herness.relay.v1': 'broken'};
      FlutterSecureStorage.setMockInitialValues(corrupt);
      await expectLater(next.load(), failure);
      expect(corrupt.values.single, 'broken');
    },
  );

  test(
    'Address, token and page validation and no redirect or settings rollback',
    () async {
      final d = await device(box);
      final before = box.calls;
      for (final url in [
        'http://localhost',
        'http://127.1',
        'http://2130706433',
        'http://127.0.0.1:0',
        'https://',
        'https://u@localhost',
        'https://localhost/a/..',
        'https://localhost?x',
        'https://localhost/#a',
        'https://localhost:90000',
        'https://localhost:',
        'https://a%40localhost',
      ]) {
        await expectLater(d.connect(url, token), failure);
      }
      await expectLater(d.connect(box.url, 'short'), failure);
      await expectLater(d.connect(box.url, '$token\n'), failure);
      await expectLater(d.poll(-1), failure);
      expect(box.calls, before);
      box.status = 307;
      await expectLater(d.connect(box.url, token), failure);
      expect(box.calls, before + 1);
      expect(d.address, box.url);
      box.status = 401;
      await expectLater(d.poll(0), failure);
      box.status = 200;
      for (final payload in [
        {
          'messages': [
            {'seq': 0},
          ],
        },
        {
          'messages': [
            {'seq': 9007199254740992},
          ],
        },
        {
          'messages': List.filled(17, {'seq': 10}),
        },
        {'messages': false},
      ]) {
        box.override = payload;
        await expectLater(d.poll(0), failure);
      }
      final other = Mailbox();
      await other.start();
      d.saved = {'cursor': 2};
      other.status = 403;
      await expectLater(d.connect(other.url, token), failure);
      expect(d.address, box.url);
      expect(d.saved['cursor'], 2);
      other.status = 200;
      await d.connect(other.url, token);
      expect(d.saved, isEmpty);
    },
  );

  test('Invalid packets advance cursor. Valid packets are bound to ordered device IDs', () async {
    final a = await device(box), b = await device(box);
    final data = {'v': 1, 'kind': 'message', 'text': 'Синтетическое письмо 🧪'};
    final before = box.calls;
    for (final invalid in [a.id, '00' * 32, 'F0' * 32, 'ff' * 32, 'unknown']) {
      await expectLater(a.send(invalid, data), failure);
    }
    await expectLater(a.send(b.id, {'text': 'a' * 131072}), failure);
    expect(box.calls, before);
    await a.send(b.id, data);
    final body = box.rows.single['body'] as String;
    expect(body, isNot(contains('Синтетическое')));
    box.rows.addAll([
      {'seq': 2, 'to': b.id, 'body': 'bad'},
      {'seq': 3, 'to': b.id, 'body': body.substring(0, body.length - 2)},
      {'seq': 4, 'to': b.id, 'body': null},
      {'seq': 5, 'to': a.id, 'body': body},
    ]);
    await a.send(b.id, data);
    expect(box.rows.last['body'], isNot(body));
    expect(await b.poll(0), [
      {'seq': 1, 'from': a.id, 'data': data},
      {'seq': 2},
      {'seq': 3},
      {'seq': 4},
      {'seq': 6, 'from': a.id, 'data': data},
    ]);
    expect(await a.poll(0), [
      {'seq': 5},
    ]);
    expect(await b.poll(6), isEmpty);
    box.override = {
      'messages': [
        {'seq': 1},
        {'seq': 4},
        {'seq': 4},
        {'seq': 3},
      ],
    };
    expect(await b.poll(1), [
      {'seq': 3},
      {'seq': 4},
    ]);
  });

  // Build tests/link-bridge.rs with node tests/link-harness.mjs --build.
  // Set HERNESS_LINK_BRIDGE to that local executable for the interop run.
  final bridge = Platform.environment['HERNESS_LINK_BRIDGE'];
  test(
    'Fresh phone and Rust desktop exchange both directions over loopback',
    () async {
      final dir = await Directory.systemTemp.createTemp('herness-mobile-test-');
      addTearDown(() => dir.delete(recursive: true));
      final process = await Process.start(bridge!, [dir.path]);
      final reader = StreamIterator(
        process.stdout.transform(utf8.decoder).transform(const LineSplitter()),
      );
      addTearDown(() async {
        await process.stdin.close();
        await reader.cancel();
        await process.exitCode;
      });
      Future<Json> desktop(Json request) async {
        process.stdin.writeln(jsonEncode(request));
        await process.stdin.flush();
        expect(await reader.moveNext(), isTrue);
        final reply = jsonDecode(reader.current);
        expect(reply['ok'], isTrue, reason: reply['error']);
        return reply['value'] as Json;
      }

      final phone = await device(box);
      final pc = await desktop({
        'op': 'configure',
        'url': box.url,
        'token': token,
      });
      final id = pc['id'] as String;
      expect(id, isNot(phone.id));
      final question = {
        'v': 1,
        'kind': 'prompt',
        'text': 'Какие проекты? 🐦',
        'session': 'fixture',
      };
      await phone.send(id, question);
      final inbox = await desktop({'op': 'poll', 'after': 0});
      expect(inbox['messages'], [
        {'seq': 1, 'from': phone.id, 'data': question},
      ]);
      final answer = {
        'v': 1,
        'kind': 'result',
        'text': 'Проверка с компьютера 🏡',
        'session': 'fixture',
      };
      await desktop({'op': 'send', 'to': phone.id, 'data': answer});
      expect(await phone.poll(0), [
        {'seq': 2, 'from': id, 'data': answer},
      ]);
      expect(await phone.poll(2), isEmpty);
    },
    skip: bridge == null
        ? 'Set HERNESS_LINK_BRIDGE to the Rust test bridge'
        : false,
  );
}
