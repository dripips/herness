import 'dart:async';
import 'dart:io';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

import 'relay_test.dart' show Mailbox, device;

final session = '3' * 32, key = '8' * 32, second = 'c' * 64;
Json presence([String name = 'Mac']) => {
  'type': 'hello',
  'name': name,
  'platform': 'macOS',
  'v': 1,
  'at': now(),
  'lease': '1' * 32,
  'session': session,
  'projects': [
    {'key': key, 'name': 'App', 'companion': true},
  ],
};

class _Phone extends Relay {
  final String desktop;
  _Phone(this.desktop);
  bool expired = false;
  final sent = <Json>[], inbox = <Json>[];
  @override
  String get address => 'https://relay.invalid';
  @override
  Future<void> load() async {
    await super.load();
    saved = {
      'devices': [
        {'id': desktop, 'name': 'Mac', 'session': session},
      ],
      'cursor': 12,
    };
  }

  @override
  Future<void> save() async {}
  @override
  Stream<Json?> events() => const Stream.empty();
  @override
  Future<void> send(String to, Json data) async {
    sent.add({'to': to, ...data});
  }

  @override
  Future<List<Json>> poll(int after) async {
    if (expired) throw const RelayException('Expired', signInRequired: true);
    return inbox.where((m) => m['seq'] > after).toList();
  }
}

Future<void> until(bool Function() check) async {
  final timer = Stopwatch()..start();
  while (!check() && timer.elapsed.inSeconds < 3) {
    await Future<void>.delayed(const Duration(milliseconds: 10));
  }
  expect(check(), isTrue);
}

void main() {
  late Relay desktop;
  late _Phone phone;
  late Companion client;
  late StreamController<LanEndpoint> discovery;
  late LanEndpoint endpoint;
  late WebSocket socket;
  late String lastPresence;
  late List<Json> frames;
  late int opens;
  late bool reject;
  setUp(() async {
    final box = Mailbox();
    await box.start();
    desktop = await device(box);
    addTearDown(desktop.releaseHttp);
    FlutterSecureStorage.setMockInitialValues({});
    phone = _Phone(desktop.id);
    discovery = StreamController<LanEndpoint>.broadcast();
    addTearDown(discovery.close);
    client = Companion(
      phone,
      discovery: (ids) {
        expect(ids, contains(desktop.id));
        return discovery.stream;
      },
    );
    addTearDown(client.dispose);
    final server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    addTearDown(() => server.close(force: true));
    endpoint = LanEndpoint(
      device: desktop.id,
      host: '127.0.0.1',
      port: server.port,
    );
    frames = [];
    opens = 0;
    reject = false;
    server.listen((req) async {
      opens++;
      expect(req.uri.path, '/herness');
      expect(req.headers.value('authorization'), isNull);
      final ws = socket = await WebSocketTransformer.upgrade(req);
      final salt = nonce();
      int seq = 0, incoming = 0;
      // Use the existing fixture mailbox to construct a real desktop box.
      Future<String> reply(Json data, {bool direct = false}) async {
        await desktop.send(phone.id, {
          'v': 1,
          'at': now(),
          'session': session,
          ...data,
          if (direct) 'lanNonce': salt,
          if (direct) 'lanSeq': ++seq,
        });
        final sealed = box.rows.removeLast()['body'] as String;
        ws.add(sealed);
        return sealed;
      }

      await for (final raw in ws) {
        final frame = desktop.openFrame({'seq': 1, 'body': raw});
        expect(frame['from'], phone.id);
        final data = frame['data'] as Json;
        expect(data['session'], session);
        frames.add(data);
        if (data['type'] == 'lanHello') {
          await reply({
            'type': 'lanChallenge',
            'challenge': reject ? nonce() : data['challenge'],
            'nonce': salt,
          });
        } else if (data['type'] == 'lanConfirm') {
          expect(data['nonce'], salt);
          await reply({
            'type': 'lanReady',
            'challenge': data['challenge'],
            'nonce': salt,
          });
        } else {
          expect(data['lanNonce'], salt);
          expect(data['lanSeq'], ++incoming);
          if (data['type'] == 'hello') {
            lastPresence = await reply(presence(), direct: true);
          } else if (data['type'] == 'desk') {
            await reply({
              ...data,
              'type': 'deskResult',
              'data': {'ok': true},
            }, direct: true);
          }
        }
      }
    });
  });
  Future<void> connect() async {
    await until(() => discovery.hasListener);
    final previous = client.presence[desktop.id];
    discovery.add(endpoint);
    // On a re-connect the previous presence may still be fresh. Wait for
    // the new desktop response before tearing down the fixture mailbox.
    await until(
      () =>
          client.local(desktop.id) &&
          client.online(desktop.id) &&
          !identical(client.presence[desktop.id], previous),
    );
  }

  test(
    'A paired desktop works offline after external sign-in expires',
    () async {
      phone.expired = true;
      await client.start();
      expect(client.signInRequired, isTrue);
      await connect();
      expect(client.realtimeFor(desktop.id), isTrue);
      expect(client.realtime, isFalse);
      expect(client.failure, isEmpty);
      expect((await client.call(desktop.id, key, 'tasks', {}))['ok'], isTrue);
      expect(phone.sent, isEmpty);
      expect(phone.saved['cursor'], 12);
      expect(client.presence[desktop.id]!.containsKey('lanSeq'), isFalse);
      socket.add(lastPresence);
      await until(() => !client.local(desktop.id));
      expect(client.online(desktop.id), isFalse);
      expect(client.peer(desktop.id), isNotNull);
    },
  );
  test(
    'Unpaired service ignored and wrong challenge never promotes LAN',
    () async {
      reject = true;
      await client.start();
      await until(() => discovery.hasListener);
      discovery.add(
        LanEndpoint(device: second, host: endpoint.host, port: endpoint.port),
      );
      discovery.add(endpoint);
      await until(() => frames.isNotEmpty);
      await socket.done.timeout(const Duration(seconds: 2));
      expect(opens, 1);
      expect(frames.single['type'], 'lanHello');
      expect(client.local(desktop.id), isFalse);
    },
  );
  test(
    'Background and opt-out stop discovery and foreground reauthenticates',
    () async {
      await client.start();
      await connect();
      client.visible(false);
      expect(client.local(desktop.id), isFalse);
      await until(() => !discovery.hasListener);
      client.visible(true);
      await connect();
      expect(
        frames
            .where((m) => m['type'] == 'lanHello')
            .map((m) => m['challenge'])
            .toSet(),
        hasLength(2),
      );
      await client.setSearchLan(false);
      expect(client.local(desktop.id), isFalse);
      await until(() => !discovery.hasListener);
      expect(phone.saved['searchLan'], isFalse);
      await client.setSearchLan(true);
      await connect();
      expect(opens, 3);
    },
  );
  test('A remote device uses Relay beside a local device and LAN envelopes cannot enter the inbox', () async {
    await client.start();
    (phone.saved['devices'] as List).add({
      'id': second,
      'session': session,
      'name': 'Other',
    });
    phone.inbox.addAll([
      {'from': second, 'seq': 13, 'data': presence('Other')},
      {
        'from': desktop.id,
        'seq': 14,
        'data': {...presence('Rejected'), 'lanNonce': nonce(), 'lanSeq': 1},
      },
    ]);
    await client.tick();
    expect(client.online(desktop.id), isFalse);
    await connect();
    expect(client.online(second), isTrue);
    expect(client.local(second), isFalse);
    final req = client.call(second, key, 'tasks', {});
    final outbound = phone.sent.last;
    expect(outbound['to'], second);
    phone.inbox.add({
      'from': second,
      'seq': 15,
      'data': {
        ...outbound,
        'type': 'deskResult',
        'data': {'ok': true},
      },
    });
    await client.tick();
    expect((await req)['ok'], isTrue);
    expect((await client.call(desktop.id, key, 'tasks', {}))['ok'], isTrue);
    expect(phone.sent.where((r) => r['type'] == 'desk'), hasLength(1));
  });
}
