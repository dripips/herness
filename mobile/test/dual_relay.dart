// Запускается вместе с двумя настольными клиентами через npm run test:relay-mobile.
import 'dart:async';
import 'dart:io';
import 'dart:convert';

import 'package:flutter/foundation.dart' show debugPrint;
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:herness_mobile/chat_media.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

Future<Json> server(
  String op, [
  int pc = 0,
  String? text,
  String id = 'BS-001',
]) async {
  final uri = Uri.parse(Platform.environment['HERNESS_TEST_ORIGIN']!);
  if (uri.host != '127.0.0.1') throw StateError('Only loopback');
  final c = HttpClient()..findProxy = (_) => 'DIRECT';
  try {
    final r = await c.postUrl(uri);
    r.followRedirects = false;
    r.add(
      utf8.encode(jsonEncode({'op': op, 'pc': pc, 'text': text, 'id': id})),
    );
    final res = await r.close();
    expect(res.statusCode, 200, reason: op);
    return jsonDecode(await utf8.decoder.bind(res).join());
  } finally {
    c.close(force: true);
  }
}

// Trust the single short-lived loopback certificate inside this test zone.
// No overrides for hostname checks or invalid certificates.
class _LoopbackTLS extends HttpOverrides {
  final tls = SecurityContext(withTrustedRoots: false)
    ..setTrustedCertificatesBytes(
      base64Decode(Platform.environment['HERNESS_TEST_CA']!),
    );

  @override
  HttpClient createHttpClient(SecurityContext? context) =>
      super.createHttpClient(context ?? tls);
}

void main() {
  Future<void> exercise() async {
    FlutterSecureStorage.setMockInitialValues({});
    final settings = await server('bootstrap');
    expect(Uri.parse(settings['url']).scheme, 'https');
    final fixture = settings['fixture'] as Json;
    final codes = (settings['codes'] as List).cast<String>();
    final pcs = codes.map((c) => c.split('.')[1]).toList();
    var client = Companion(Relay());
    addTearDown(() => client.dispose());
    await client.start();
    await client.configure(settings['url'], settings['token']);
    // Observe the clients without driving their queues from the test.
    Future<void> waitFor(bool Function() check, String description) async {
      final watch = Stopwatch()..start();
      while (!check() && watch.elapsed.inSeconds < 5) {
        await Future<void>.delayed(const Duration(milliseconds: 20));
      }
      if (!check()) {
        for (var pc = 0; pc < pcs.length; pc++) {
          debugPrint(
            'PC $pc online=${client.online(pcs[pc])}, delivery=${await server('delivery', pc)}',
          );
        }
      }
      expect(
        check(),
        isTrue,
        reason:
            '$description · realtime=${client.realtime}, failure=${client.failure}',
      );
    }

    await waitFor(() => client.realtime, 'subscription');
    for (var pc = 0; pc < 2; pc++) {
      await client.join(codes[pc]);
      await server('accept', pc);
      await waitFor(() => client.peer(pcs[pc]) != null, 'pairing');
      expect(client.peer(pcs[pc]), isNotNull);
      await server('grant', pc);
      await waitFor(() => client.projects(pcs[pc]).isNotEmpty, 'grant');
      expect(
        client.projects(pcs[pc]).single['access'],
        pc == 0 ? 'project' : 'read',
      );
    }
    expect(client.devices.length, 2);
    debugPrint('paired two independent native desktop identities');
    final keys = pcs
        .map((pc) => client.projects(pc).single['key'] as String)
        .toList();
    Future<Json> call(int pc, String op, [Json params = const {}]) =>
        client.call(pcs[pc], keys[pc], op, params);
    Future<Json> chat(int pc) => call(pc, 'chat', {'task': 'BS-001'});
    Future<T> withinDeadline<T>(Future<T> result) =>
        result.timeout(const Duration(seconds: 3));

    final timed = Stopwatch()..start();
    final auto = call(0, 'tasks');
    expect((await auto.timeout(const Duration(seconds: 5)))['total'], 0);
    debugPrint(
      'WebSocket-triggered phone and desktop response ${timed.elapsedMilliseconds}ms',
    );
    final jobs = await withinDeadline(
      Future.wait([
        call(0, 'send', {'text': 'Авто с телефона 🧪', 'mode': 'auto'}),
        call(1, 'send', {'text': 'Напрямую 📱', 'mode': 'direct'}),
      ]),
    );
    expect(jobs.map((j) => j['id']), ['BS-001', 'BS-001']);
    for (var i = 0; i < 2; i++) {
      final payload = (await server('jobs', i))['history'].single;
      expect(payload['access'], i == 0 ? 'project' : 'read');
      expect(
        payload['prompt'],
        i == 0 ? contains('Авто с телефона') : equals('Напрямую 📱'),
      );
    }
    final both = await withinDeadline(
      Future.wait([chat(1), chat(0), call(1, 'tasks'), call(0, 'tasks')]),
    );
    expect(both.first['messages'].single['text'], 'Напрямую 📱');
    expect(both[1]['messages'].single['text'], 'Авто с телефона 🧪');
    debugPrint(
      'parallel auto and direct launches with identical task IDs, distinct computers',
    );
    // Subscribe once. Neither incremental text nor a question needs another
    // request for chat history or a GET-equivalent inbox poll on the phone.
    final initial = await withinDeadline(
      call(0, 'chat', {'task': 'BS-001', 'watch': true}),
    );
    expect(initial['run'], both[1]['run']);
    Json? liveChat() => client.snapshot(pcs[0], keys[0], 'BS-001');
    final before = await server('delivery');
    final elapsed = Stopwatch()..start();
    await server('delta', 0, 'Проверяю файл. password=fixture-only-value\n');
    await waitFor(
      () => word(liveChat()?['partial']).contains('Проверяю файл'),
      'first pushed delta',
    );
    final firstDeltaMs = elapsed.elapsedMilliseconds;
    expect(word(liveChat()?['partial']), contains('[скрыто]'));
    expect(jsonEncode(liveChat()).contains('fixture-only-value'), isFalse);
    expect(client.snapshot(pcs[1], keys[1], 'BS-001'), isNull);
    await server('delta', 0, '${'Строка. ' * 300}Проверка длинного ответа.');
    await waitFor(
      () => word(liveChat()?['partial']).endsWith('Проверка длинного ответа.'),
      'delta beyond 2k',
    );
    expect(word(liveChat()?['partial']).length, greaterThan(2000));
    // The first 2,000 characters are now identical. Changes to the tail
    // must advance the revision and the filtered snapshot.
    await server('delta', 0, ' token=fixture-tail-hidden Завершено.');
    await waitFor(
      () => word(liveChat()?['partial']).endsWith('Завершено.'),
      'tail revision',
    );
    expect(jsonEncode(liveChat()).contains('fixture-tail-hidden'), isFalse);
    // If the UI truncates before redaction, the cut could land inside this
    // synthetic value and a suffix would become visible on the phone.
    await server(
      'delta',
      0,
      ' api_key=${'Z' * 600} ${'Текст. ' * 510}Конец фрагмента.',
    );
    await waitFor(
      () => word(liveChat()?['partial']).endsWith('Конец фрагмента.'),
      'clipped partial',
    );
    final clipped = word(liveChat()?['partial']);
    expect(clipped.length, lessThanOrEqualTo(4000));
    expect(clipped.contains('ZZZZZZZZ'), isFalse);
    expect(clipped.contains('[скрыто]'), isTrue);
    final waitingForQuestion = Stopwatch()..start();
    await server('question', 0);
    await waitFor(
      () => rows(client.grant(pcs[0], keys[0])?['events']).any(
        (event) =>
            event['id'] == 'BS-001' &&
            event['state'] == 'waiting' &&
            event['sync'] is int,
      ),
      'live question',
    );
    await waitFor(
      () => liveChat()?['question'] != null,
      'question without refetch',
    );
    final waiting = liveChat()!;
    final after = await server('delivery');
    expect(after['chats'], before['chats']);
    expect(after['polls'], before['polls']);
    expect(after['snapshots'] - before['snapshots'], greaterThanOrEqualTo(5));
    expect(client.realtime, isTrue);
    debugPrint(
      'Filtered push over 2k, no inbox polls or chat reloads. First delta ${firstDeltaMs}ms, question ${waitingForQuestion.elapsedMilliseconds}ms',
    );

    final question = waiting['question'];
    expect(question['fields'].length, 2);
    await server('drop');
    final answered = await withinDeadline(
      call(0, 'answer', {
        'task': 'BS-001',
        'run': waiting['run'],
        'id': question['id'],
        'answers': [1, 'Тест с телефона'],
      }),
    );
    expect(answered['ok'], true);
    expect((await server('answer'))['answers'].single, {
      'platform': 'Windows',
      'name': 'Тест с телефона',
    });
    Future<bool> queue() async {
      try {
        final result = await call(0, 'send', {
          'task': 'BS-001',
          'text': 'Следом',
          'version': waiting['task']['version'],
          'mode': 'eco',
        });
        return result['queued'] == true;
      } catch (e) {
        expect(e.toString(), contains('Диалог изменился'));
        return false;
      }
    }

    final concurrent = await withinDeadline(Future.wait([queue(), queue()]));
    expect(concurrent.where((v) => v), hasLength(1));
    debugPrint(
      'only one of two concurrent changes with the same version accepted',
    );
    await server('finish', 0);
    await waitFor(
      () =>
          word(liveChat()?['run']).isNotEmpty &&
          liveChat()?['run'] != waiting['run'],
      'queued job pushes a new run',
    );
    final resumed = liveChat()!;
    client.unwatch(pcs[0], keys[0], 'BS-001');
    expect(liveChat(), isNull);
    final oldRevision = rows(client.grant(pcs[0], keys[0])?['events'])
        .single['sync'];
    await server('delta', 0, 'Новое сообщение после закрытия чата.');
    await waitFor(
      () =>
          rows(client.grant(pcs[0], keys[0])?['events'])
              .any((item) => item['sync'] != oldRevision) &&
          client.presence[pcs[0]]?['snapshot'] == null,
      'unwatch keeps presence only',
    );
    expect(liveChat(), isNull);
    debugPrint(
      'Queued run delivered without reopening chat. Unwatch removed the active snapshot.',
    );

    expect(resumed['run'], isNot(waiting['run']));
    final history = (await server('jobs'))['history'];
    expect(history.length, 2);
    expect(history.last['thread'], 'thread-BS-001');
    await withinDeadline(
      call(1, 'stop', {'task': 'BS-001', 'run': both.first['run']}),
    );
    expect((await server('jobs', 1))['running'], isEmpty);
    expect((await server('jobs', 0))['running'], ['BS-001']);
    debugPrint('agent question, answer, same-thread queue, isolated stop');
    await server('offline');
    await waitFor(
      () => !client.realtime && client.failure.isNotEmpty,
      'offline',
    );
    expect(client.failure, isNotEmpty);
    await expectLater(chat(0), throwsA(isA<String>()));
    await server('online');
    await waitFor(() => client.realtime && client.failure.isEmpty, 'reconnect');
    expect(client.failure, isEmpty);
    await server('sleep', 0);
    final delayed = chat(0);
    await Future<void>.delayed(const Duration(milliseconds: 130));
    await server('wake', 0);
    expect((await withinDeadline(delayed))['run'], resumed['run']);
    await server('finish', 0, 'Ответ после возвращения');
    await server('drop');
    final confirmed = await withinDeadline(
      call(1, 'send', {'mode': 'eco', 'text': 'Без квитанции'}),
    );
    expect(confirmed['id'], 'BS-002');
    expect((await withinDeadline(call(1, 'tasks')))['total'], 2);
    expect((await server('jobs', 1))['history'].length, 2);
    debugPrint(
      'phone and desktop outages; lost receipt produces no automatic replay',
    );
    final id = client.id;
    client.dispose();
    final discovery = StreamController<LanEndpoint>.broadcast();
    addTearDown(discovery.close);
    client = Companion(Relay(), discovery: (_) => discovery.stream);
    await client.start();
    expect(client.id, id);
    expect(client.devices.length, 2);
    await waitFor(() => client.realtime && pcs.every(client.online), 'restart');
    expect(
      (await withinDeadline(chat(0)))['messages'].last['text'],
      'Ответ после возвращения',
    );
    for (var r = 0; r < 16; r++) {
      final batch = await withinDeadline(
        Future.wait(List.generate(8, (i) => chat(i % 2))),
      );
      for (var i = 0; i < 8; i++) {
        expect(
          batch[i]['messages'].first['text'],
          i.isEven ? 'Авто с телефона 🧪' : 'Напрямую 📱',
        );
      }
      await Future<void>.delayed(const Duration(milliseconds: 1000));
    }
    debugPrint('restart plus 128 correlated concurrent queries');
    await withinDeadline(call(1, 'chat', {'task': 'BS-002', 'watch': true}));
    await server('delta', 1, 'Проверка отзыва подписки.', 'BS-002');
    await waitFor(
      () =>
          client.snapshot(pcs[1], keys[1], 'BS-002')?['partial'] ==
          'Проверка отзыва подписки.',
      'second device watched before revocation',
    );
    await server('sleep', 1);
    final obsolete = expectLater(
      chat(1).timeout(const Duration(seconds: 2)),
      throwsA(contains('отозван')),
    );
    final retained = chat(0);
    await Future<void>.delayed(const Duration(milliseconds: 90));
    await server('remove', 1);
    await obsolete;
    expect((await withinDeadline(retained))['task']['id'], 'BS-001');
    expect(client.projects(pcs[1]), isEmpty);
    expect(client.snapshot(pcs[1], keys[1], 'BS-002'), isNull);
    expect(client.presence[pcs[1]]?['snapshot'], isNull);
    expect(client.projects(pcs[0]), hasLength(1));
    await expectLater(chat(1), throwsA(isA<String>()));
    await server('unpair', 1);
    await waitFor(() => client.devices.length == 1, 'unpair');
    expect(client.devices.single['id'], pcs[0]);
    debugPrint('scoped project removal and unpair');
    final ws = await server('workspace');
    await waitFor(
      () => client.grant(pcs[0], keys[0])?['workspace'] == true,
      'file access without re-pairing',
    );
    expect(client.presence[pcs[0]]?['totalProjects'], 1);
    discovery.add(
      LanEndpoint(device: pcs[0], host: '127.0.0.1', port: ws['port']),
    );
    await waitFor(() => client.local(pcs[0]), 'native LAN handshake');
    await server('offline');
    await server('sleep', 0);
    final file = await call(0, 'wsRead', {'path': 'demo.md'});
    expect(file['text'], 'До изменения');
    expect(file['writable'], true);
    expect(client.grant(pcs[0], keys[0])?['fullFiles'], true);
    Future<void> checkData({required bool local}) async {
      final before = await server('wire');
      final config = await call(0, 'wsRead', {'path': '.env'});
      expect(config['sensitive'], true);
      expect(config['text'], 'MODE=demo');
      final ids = await uploadChatFiles(
        [ChatFile(fixture['name'], utf8.encode(fixture['file']), image: false)],
        null,
        (action, params) => call(0, action, params),
        (_) {},
      );
      final task = await call(0, 'send', {
        'text': fixture['chat'],
        'mode': 'direct',
        'attachments': ids,
      });
      final taskId = task['id'] as String;
      await server('finish', 0, 'Fixture response', taskId);
      final launched = rows((await server('jobs'))['history']).last;
      expect(launched['id'], taskId);
      expect(launched['prompt'], contains(fixture['chat']));
      expect(launched['prompt'], contains(fixture['file']));
      final reply = await call(0, 'chat', {'task': taskId});
      final message = rows(reply['messages']).first;
      expect(message['text'], fixture['chat']);
      expect(rows(message['media']).single['name'], fixture['name']);
      final after = await server('wire');
      for (final route
          in local
              ? ['lanIn', 'lanOut']
              : ['https', 'wss', 'desktop', 'events']) {
        expect(
          after[route] - before[route],
          greaterThanOrEqualTo(4),
          reason: route,
        );
      }
    }

    await checkData(local: true);
    expect(client.grant(pcs[0], keys[0])?['pty'], true);
    final shell = await call(0, 'ptyOpen', {
      'confirmed': true,
      'cols': 80,
      'rows': 24,
    });
    final shellId = shell['id'];
    final input = {'id': shellId, 'seq': 0, 'text': fixture['shell']};
    expect((await call(0, 'ptyWrite', input))['next'], 1);
    final localOutput = await call(0, 'ptyRead', {'id': shellId, 'offset': 0});
    expect(localOutput['text'], fixture['shell']);
    await server('wake', 0);
    await server('online');
    await client.setSearchLan(false);
    await waitFor(
      () => client.realtime && client.online(pcs[0]) && !client.local(pcs[0]),
      'fallback',
    );
    final saved = await call(0, 'wsSave', {
      'path': 'demo.md',
      'version': file['version'],
      'text': 'После изменения',
    });
    expect(saved['version'], '2' * 64);
    final disk = await server('savedFile');
    expect(disk['text'], 'После изменения');
    expect(disk['count'], 1);
    expect(disk['lan'], [
      'wsRead',
      'wsRead',
      'mediaUpload',
      'send',
      'chat',
      'ptyOpen',
      'ptyWrite',
      'ptyRead',
    ]);
    await checkData(local: false);
    await expectLater(call(0, 'ptyWrite', input), throwsA(isA<String>()));
    final appended = ' Привет\t${fixture['shell']}';
    final second = await call(0, 'ptyWrite', {
      'id': shellId,
      'seq': 1,
      'text': appended,
    });
    expect(second['next'], 2);
    final output = await call(0, 'ptyRead', {'id': shellId, 'offset': 0});
    final expected = '${fixture['shell']}$appended';
    expect(output['text'], expected);
    expect(output['next'], utf8.encode(expected).length);
    expect((await call(0, 'ptyStop', {'id': shellId}))['ok'], true);
    expect((await server('transient'))['count'], greaterThanOrEqualTo(3));
    debugPrint('PTY + hidden file across LAN → Relay, duplicate input refused');
    debugPrint(
      'Flutter → desktop file access with no Relay → save via restored Relay, once',
    );
  }

  test(
    'Flutter client and two desktop peers with the real local relay',
    () => HttpOverrides.runWithHttpOverrides(exercise, _LoopbackTLS()),
    timeout: const Timeout(Duration(seconds: 120)),
  );
}
