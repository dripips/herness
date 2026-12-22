// Run from the repository root with node tests/lan-relay.mjs.
import 'dart:async';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

import 'dual_relay.dart' show server;

void main() {
  test(
    'Flutter ↔ Rust LAN WebSocket, Relay outage, uncertain save and fallback',
    () async {
      FlutterSecureStorage.setMockInitialValues({});
      final settings = await server('bootstrap');
      final code = settings['code'] as String;
      final id = code.split('.')[1];
      final discovery = StreamController<LanEndpoint>.broadcast();
      addTearDown(discovery.close);
      final relay = Relay();
      final client = Companion(
        relay,
        discovery: (ids) {
          expect(ids, {id});
          return discovery.stream;
        },
      );
      addTearDown(client.dispose);

      Future<void> waitFor(bool Function() check, String description) async {
        final time = Stopwatch()..start();
        while (!check() && time.elapsed.inSeconds < 5) {
          await Future<void>.delayed(const Duration(milliseconds: 20));
        }
        expect(
          check(),
          isTrue,
          reason: '$description · ${client.failure} ${client.lanNotice}',
        );
      }

      await client.start();
      await client.configure(settings['url'], settings['token']);
      await client.join(code);
      await server('accept');
      await waitFor(
        () => client.realtime && client.online(id) && discovery.hasListener,
        'pair',
      );
      final key = client.projects(id).single['key'] as String;
      final port = (await server('lan'))['port'] as int;
      discovery.add(LanEndpoint(device: id, host: '127.0.0.1', port: port));
      await waitFor(
        () => client.local(id) && !client.realtime,
        'authenticated local path',
      );
      await server('presence');
      await waitFor(
        () => client.presence[id]?['path'] == 'lan',
        'presence through local path',
      );

      final cursor = relay.saved['cursor'];
      await server('offline');
      final tasks = client.call(id, key, 'tasks', {});
      await server('localTasks');
      expect((await tasks)['path'], 'lan');
      expect(relay.saved['cursor'], cursor);
      await server('online');

      final save = expectLater(
        client.call(id, key, 'wsSave', {}),
        throwsA(contains('Проверь результат')),
      );
      await server('drop');
      await save.timeout(const Duration(seconds: 3));
      await waitFor(
        () => !client.local(id) && client.realtime,
        'Relay fallback',
      );
      final after = client.call(id, key, 'tasks', {});
      await server('relayTasks');
      expect((await after)['path'], 'relay');
      expect(relay.saved['cursor'], greaterThan(cursor as int));
      expect(client.peer(id), isNotNull);
    },
  );
}
