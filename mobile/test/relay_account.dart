// Run from mobile with flutter test test/relay_account.dart in a full checkout.
// Only loopback, ephemeral identities and a generated local account are used.
import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

void main() {
  test(
    'Signed account flow and event-driven encrypted receipt on the Node Relay',
    () async {
      final folder = await Directory.systemTemp.createTemp('hn-flutter-');
      addTearDown(() => folder.delete(recursive: true));
      final process = await Process.start(
        'node',
        [
          '--input-type=module',
          '-e',
          r'''
import {makeAccount} from './auth.mjs'
import {start} from './server.mjs'
import {writeFileSync} from 'node:fs'
import {createInterface} from 'node:readline'
const lines=createInterface({input:process.stdin})
for await (const secret of lines){
  const accountFile=process.argv[1]
  writeFileSync(accountFile,JSON.stringify(await makeAccount('phone',secret)),{mode:0o600,flag:'wx'})
  const relay=await start({port:0,accountFile,dbPath:':memory:'})
  process.once('SIGTERM',()=>relay.close())
  console.log(relay.url)
  break
}
''',
          '${folder.path}/account.json',
        ],
        workingDirectory: '../relay',
        includeParentEnvironment: false,
        environment: {'PATH': Platform.environment['PATH']!},
      );
      addTearDown(() async {
        process.kill();
        await process.exitCode.timeout(const Duration(seconds: 4));
      });
      final password = nonce();
      process.stdin.writeln(password);
      await process.stdin.close();
      final url = await process.stdout
          .transform(utf8.decoder)
          .transform(const LineSplitter())
          .first
          .timeout(const Duration(seconds: 5));
      expect(Uri.parse(url).host, '127.0.0.1');
      FlutterSecureStorage.setMockInitialValues({});
      final client = Companion(Relay());
      addTearDown(client.dispose);
      await client.start();
      await client.signIn(url, 'phone', password);
      final ready = Completer<void>();
      final received = Completer<void>();
      void observe() {
        if (client.realtime && !ready.isCompleted) ready.complete();
        if (client.relay.saved['cursor'] == 1 && !received.isCompleted) {
          received.complete();
        }
      }

      client.addListener(observe);
      observe();
      await ready.future.timeout(const Duration(seconds: 2));
      FlutterSecureStorage.setMockInitialValues({});
      final other = Relay();
      await other.load();
      await other.signIn(url, 'phone', password);
      final contents = {'v': 1, 'type': 'check', 'at': now(), 'value': nonce()};
      final watch = Stopwatch()..start();
      await other.send(client.id, contents);
      await received.future.timeout(const Duration(seconds: 2));
      watch.stop();
      expect((await client.relay.poll(0)).single['data'], contents);
      expect(client.realtime, isTrue);
      expect(client.failure, isEmpty);
      debugPrint(
        'Local event and inbox read in ${watch.elapsedMilliseconds} ms',
      );
    },
  );
}
