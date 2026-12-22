import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';

final pc = 'a' * 64,
    invite = '1' * 32,
    session = '2' * 32,
    project = '3' * 32,
    lease = '4' * 32;
String invitation([int? stamp]) => 'HN1.$pc.$invite.${stamp ?? now()}';

/// A mailbox containing only generated fixture messages. No sockets or plugins.
class FakeMailbox extends Relay {
  @override
  String get id => 'b' * 64;
  @override
  String get address => url;
  String url = 'https://test.invalid';
  final sent = <Json>[], inbox = <Json>[];
  Json snapshot = {};
  int lastAt = now(), polls = 0;
  bool loseReceipt = false;

  @override
  Future<void> load() async {
    saved = jsonDecode(jsonEncode(snapshot));
  }

  @override
  Future<void> save() async {
    snapshot = jsonDecode(jsonEncode(saved));
  }

  @override
  Future<void> send(String to, Json data) async {
    expect(to, pc);
    expect(data['v'], 1);
    expect(fresh(data['at'], 5000), true);
    sent.add(data);
    if (loseReceipt && data['type'] == 'desk') {
      throw const RelayException('Нет квитанции', uncertain: true);
    }
  }

  @override
  Future<List<Json>> poll(int after) async {
    polls++;
    return inbox.where((m) => m['seq'] > after).take(16).toList();
  }

  @override
  Future<void> clear() async {
    url = '';
    saved = {};
    await save();
  }

  void deliver(Json data, {String? from}) {
    inbox.add({
      'seq': inbox.length + 1,
      'from': from ?? pc,
      'data': {'v': 1, 'at': ++lastAt, 'session': session, ...data},
    });
  }

  void paired() =>
      deliver({'type': 'paired', 'nonce': invite, 'name': 'Тестовый ПК'});
  void hello({String state = 'active', int rev = 1, bool granted = true}) {
    deliver({
      'type': 'hello',
      'lease': lease,
      'platform': 'macOS',
      'name': 'Тестовый ПК',
      'projects': [
        if (granted)
          {
            'key': project,
            'name': 'Витрина',
            'access': 'read',
            'companion': true,
            'events': [
              {'id': 'QA-001', 'state': state, 'rev': rev},
            ],
          },
        {'key': '5' * 32, 'name': 'Без телефона', 'access': 'read'},
      ],
    });
  }

  void answer(Json message, Json content) {
    deliver({
      'type': 'deskResult',
      'request': message['request'],
      'key': message['key'],
      'action': message['action'],
      ...content,
    });
  }

  Future<void> pair(Companion client) async {
    await client.join(invitation());
    paired();
    hello();
    await client.tick();
    expect(client.online(pc), true);
    expect(client.grant(pc, project)?['access'], 'read');
  }
}

void main() {
  late FakeMailbox mailbox;
  late Companion client;

  setUp(() async {
    mailbox = FakeMailbox();
    client = Companion(mailbox);
    addTearDown(client.dispose);
    await client.start();
    client.timer?.cancel(); // Explicit ticks model individual relay pages.
  });

  test('Drains missed heartbeat pages and honors delayed, session-bound revocation', () async {
    await mailbox.pair(client);
    final start = mailbox.polls;
    for (var i = 0; i < 48; i++) {
      mailbox.deliver({'type': 'hello', 'at': now() - 80000});
    }
    mailbox.deliver({
      'type': 'revoke',
      'session': '8' * 32,
      'at': now() - 90000,
    });
    mailbox.hello(state: 'waiting', rev: 3);
    await client.tick();
    expect(mailbox.polls - start, 4);
    expect(client.grant(pc, project)?['events'].single['state'], 'waiting');
    mailbox.deliver({'type': 'revoke', 'at': now() - 90000});
    await client.tick();
    expect(client.devices, isEmpty);
    expect(mailbox.snapshot['devices'], isEmpty);
    expect(client.online(pc), false);
  });

  test('An invitation needs a fresh matching acknowledgement and a current heartbeat', () async {
    expect(client.ready, true);
    for (final value in [
      'invalid',
      invitation(now() - 601000),
      invitation().replaceFirst(pc, client.id),
    ]) {
      await expectLater(client.join(value), throwsA(isA<String>()));
    }
    expect(mailbox.sent, isEmpty);
    await client.join(invitation());
    expect(client.pending?['nonce'], invite);
    expect(mailbox.sent.single['type'], 'join');
    expect(mailbox.sent.single['nonce'], invite);
    mailbox.deliver({
      'type': 'paired',
      'nonce': '0' * 32,
      'name': 'Не тот запрос',
    });
    mailbox.hello();
    await client.tick();
    expect(client.devices, isEmpty);
    expect(client.online(pc), false);

    mailbox.paired();
    await client.tick();
    expect(client.pending, isNull);
    expect(client.peer(pc)?['session'], session);
    expect(client.online(pc), false);
    final hello = mailbox.sent.last;
    expect(hello['type'], 'hello');
    expect(hello['session'], session);
    expect(idOk(hello['lease'], 32), true);
    expect(hello['projects'], isEmpty);
    expect(hello['platform'], isIn(['iOS', 'Android']));
    mailbox.hello();
    mailbox.inbox.add({'seq': mailbox.inbox.length + 1});
    await client.tick();
    expect(client.online(pc), true);
    expect(client.projects(pc).single['key'], project);
    expect(mailbox.snapshot['cursor'], mailbox.inbox.length);
    expect(mailbox.snapshot.containsKey('pending'), false);
    expect(mailbox.snapshot.containsKey('presence'), false);
    await expectLater(client.join(invitation()), throwsA(isA<String>()));

    final restarted = Companion(mailbox);
    addTearDown(restarted.dispose);
    await restarted.start();
    expect(restarted.devices.single['id'], pc);
    expect(restarted.online(pc), false);
    expect(restarted.projects(pc), isEmpty);
    mailbox.hello();
    await restarted.tick();
    expect(restarted.online(pc), true);
  });

  test('Announcements require a new state or revision. The initial snapshot is silent', () async {
    final events = <String>[];
    final sub = client.announcements.stream.listen(events.add);
    addTearDown(sub.cancel);
    await mailbox.pair(client);
    mailbox.hello(state: 'waiting');
    mailbox.hello(state: 'waiting');
    mailbox.hello(state: 'done', rev: 2);
    mailbox.hello(state: 'done', rev: 2);
    mailbox.hello(state: 'done', rev: 4);
    mailbox.hello(state: 'error', rev: 5);
    await client.tick();
    await Future<void>.delayed(Duration.zero);
    expect(events, [
      'Витрина · QA-001 · Нужен ответ',
      'Витрина · QA-001 · Готово',
      'Витрина · QA-001 · Готово',
      'Витрина · QA-001 · Ошибка',
    ]);
  });

  test('Concurrent calls match their replies, propagate errors and respect grant removal', () async {
    await mailbox.pair(client);
    final tasks = client.call(pc, project, 'tasks', {'offset': 0});
    final chat = client.call(pc, project, 'chat', {'task': 'QA-001'});
    final calls = mailbox.sent.where((r) => r['type'] == 'desk').toList();
    expect(calls, hasLength(2));
    expect(calls.first['request'], isNot(calls.last['request']));
    for (final m in calls) {
      expect(m['lease'], lease);
      expect(m['session'], session);
      expect(m['key'], project);
      expect(idOk(m['request'], 32), true);
    }
    mailbox.answer(calls.first, {
      'action': 'chat',
      'data': {'wrong': true},
    });
    mailbox.answer(calls.last, {
      'key': '0' * 32,
      'data': {'wrong': true},
    });
    mailbox.answer(calls.last, {
      'data': {'before': 3},
    });
    mailbox.answer(calls.first, {
      'data': {'total': 8},
    });
    await client.tick();
    expect(await tasks, {'total': 8});
    expect(await chat, {'before': 3});

    final sending = client.call(pc, project, 'send', {
      'text': 'Привет',
      'mode': 'auto',
    });
    final rejected = expectLater(sending, throwsA('Диалог изменился'));
    mailbox.answer(mailbox.sent.last, {'error': 'Диалог изменился'});
    await client.tick();
    await rejected;
    mailbox.hello(granted: false);
    await client.tick();
    expect(client.projects(pc), isEmpty);
    final n = mailbox.sent.length;
    await expectLater(
      client.call(pc, project, 'tasks', {}),
      throwsA(isA<String>()),
    );
    expect(mailbox.sent.length, n);
    expect(jsonEncode(mailbox.snapshot), isNot(contains('Привет')));
  });

  test('Pause suspends polling and control. A remote revoke removes the saved device', () async {
    await mailbox.pair(client);
    client.visible(false);
    final n = mailbox.polls;
    mailbox.deliver({'type': 'revoke'});
    await client.tick();
    expect(mailbox.polls, n);
    expect(client.devices, isNotEmpty);
    await expectLater(
      client.call(pc, project, 'send', {}),
      throwsA(isA<String>()),
    );
    client.visible(true);
    await Future<void>.delayed(Duration.zero);
    expect(client.devices, isEmpty);
    expect(client.online(pc), false);
    expect(mailbox.snapshot['devices'], isEmpty);
    await expectLater(
      client.call(pc, project, 'chat', {}),
      throwsA(isA<String>()),
    );
  });

  test('Local unpair sends one revoke and does not restore the device on a later pulse', () async {
    await mailbox.pair(client);
    await client.forget(pc);
    await client.forget(pc);
    expect(
      mailbox.sent.where((m) => m['type'] == 'revoke').single['session'],
      session,
    );
    mailbox.hello();
    await client.tick();
    expect(client.devices, isEmpty);
    expect(client.projects(pc), isEmpty);
    await client.reset();
    expect(client.address, isEmpty);
    expect(mailbox.snapshot, isEmpty);
  });

  test(
    'Revocation or disconnect cancels outstanding calls for that project',
    () async {
      for (final action in ['grant', 'forget', 'revoke', 'reset']) {
        if (client.devices.isEmpty) await mailbox.pair(client);
        final pending = expectLater(
          client
              .call(pc, project, 'chat', {})
              .timeout(const Duration(milliseconds: 500)),
          throwsA(contains('отозван')),
        );
        if (action == 'grant') {
          mailbox.hello(granted: false);
          await client.tick();
          mailbox.hello();
          await client.tick();
        } else if (action == 'forget') {
          await client.forget(pc);
        } else if (action == 'revoke') {
          mailbox.deliver({'type': 'revoke'});
          await client.tick();
        } else {
          await client.reset();
        }
        await pending;
      }
    },
  );

  test(
    'A desktop response confirms a mutation despite loss of its relay receipt',
    () async {
      await mailbox.pair(client);
      mailbox.loseReceipt = true;
      for (final action in ['send', 'answer', 'stop', 'merge']) {
        final result = client.call(pc, project, action, {});
        mailbox.answer(mailbox.sent.last, {
          'data': {'ok': true},
        });
        await client.tick();
        expect(await result, {'ok': true});
        expect(mailbox.sent.where((r) => r['action'] == action), hasLength(1));
      }
      await expectLater(
        client.call(pc, project, 'chat', {}),
        throwsA(isA<RelayException>()),
      );
    },
  );

  testWidgets(
    'Missing receipt and response request a state check without a retry',
    (tester) async {
      await mailbox.pair(client);
      mailbox.loseReceipt = true;
      final pending = expectLater(
        client.call(pc, project, 'send', {}),
        throwsA(contains('Проверь состояние')),
      );
      await tester.pump();
      await tester.pump(const Duration(seconds: 9));
      await pending;
      expect(mailbox.sent.where((m) => m['action'] == 'send'), hasLength(1));
    },
  );

  testWidgets('A timeout does not retry a mutation', (tester) async {
    await mailbox.pair(client);
    final sending = client.call(pc, project, 'send', {
      'text': 'Один раз',
      'mode': 'eco',
    });
    final timeout = expectLater(sending, throwsA(contains('не ответил')));
    await tester.pump();
    await tester.pump(const Duration(seconds: 36));
    await timeout;
    await client.tick();
    expect(mailbox.sent.where((m) => m['action'] == 'send').length, 1);
  });
}
