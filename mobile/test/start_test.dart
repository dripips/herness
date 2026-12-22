import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';
import 'package:herness_mobile/start.dart';
import 'package:herness_mobile/theme.dart';

final computer = 'a' * 64,
    phone = 'b' * 64,
    pairing = 'c' * 32,
    session = 'd' * 32;
const address = 'https://relay.example.test';

class _LocalRelay extends Relay {
  String server = '';
  final entries = <Json>[], sent = <Json>[];
  int seq = 0;
  @override
  String get address => server;
  @override
  String get id => phone;
  @override
  Future<void> save() async {}
  @override
  Future<void> connect(String url, String token) async {
    if (token != 'f' * 32) throw const RelayException('Проверь ключ.');
    if (server != url) saved = {};
    server = url;
  }

  @override
  Future<void> signIn(String url, String login, String password) async {
    if (login != 'operator' || password != '  password for test  ') {
      throw const RelayException('Проверь данные для входа.');
    }
    server = url;
  }

  @override
  Future<void> clear() async {
    saved = {};
    server = '';
  }

  @override
  Future<void> send(String to, Json data) async {
    expect(to, computer);
    sent.add(data);
  }

  @override
  Future<List<Json>> poll(int after) async {
    final result = List<Json>.from(entries);
    entries.clear();
    return result;
  }

  void receive(Json data) {
    entries.add({
      'seq': ++seq,
      'from': computer,
      'data': {'v': 1, 'at': now(), 'session': session, ...data},
    });
  }
}

Future<void> tap(WidgetTester tester, String text) async {
  final target = find.text(text).last;
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

Future<void> show(
  WidgetTester tester,
  Companion client, {
  OpenProjectCallback? open,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = const Size(355, 680);
  addTearDown(tester.view.reset);
  addTearDown(client.dispose);
  await tester.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: StartPage(
        client: client,
        openProject:
            open ?? (context, device, project) => fail('Unexpected project'),
      ),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('LAN discovery follows the stored switch and reports fallback', (
    tester,
  ) async {
    final relay = _LocalRelay()..server = address;
    final client = Companion(relay)
      ..ready = true
      ..lanNotice = 'Локальная сеть недоступна.';
    await show(tester, client);
    expect(client.searchLan, isTrue);
    await tester.scrollUntilVisible(find.text(client.lanNotice), 140);
    await tester.pumpAndSettle();
    expect(find.text(client.lanNotice), findsOneWidget);
    await tap(tester, 'Локальная сеть');
    expect(relay.saved['searchLan'], isFalse);
    expect(find.text('Подключаться только через Relay.'), findsOneWidget);
    expect(find.text('Локальная сеть недоступна.'), findsNothing);
    await tap(tester, 'Локальная сеть');
    expect(relay.saved['searchLan'], isTrue);
  });

  testWidgets(
    'Password login preserves spaces and never reuses a key across modes',
    (tester) async {
      final relay = _LocalRelay(), client = Companion(relay)..ready = true;
      await show(tester, client);
      final fields = find.byType(TextField);
      expect(fields, findsNWidgets(3));
      await tester.enterText(fields.first, address);
      await tester.enterText(fields.at(1), 'operator');
      await tester.enterText(fields.last, 'discard');
      await tap(tester, 'Ключ сервера');
      expect(tester.widget<TextField>(fields.last).controller!.text, isEmpty);
      await tap(tester, 'Логин и пароль');
      expect(tester.widget<TextField>(fields.last).obscureText, true);
      await tester.enterText(fields.last, '  password for test  ');
      await tap(tester, 'Подключить Relay');
      expect(client.address, address);
    },
  );

  testWidgets(
    'Configure, join and verify phone, list permitted projects, forget device',
    (tester) async {
      final relay = _LocalRelay(), opened = <String>[];
      final client = Companion(relay)..ready = true;
      await show(
        tester,
        client,
        open: (context, device, project) =>
            opened.add('$device/${project['name']}'),
      );
      await tap(tester, 'Ключ сервера');
      final inputs = find.byType(TextField);
      expect(tester.widget<TextField>(inputs.last).obscureText, true);
      await tester.enterText(inputs.first, address);
      await tester.enterText(inputs.last, 'bad');
      await tap(tester, 'Подключить Relay');
      expect(find.text('Проверь ключ.'), findsOneWidget);
      await tester.enterText(inputs.last, 'f' * 32);
      await tap(tester, 'Подключить Relay');
      expect(client.address, address);
      await tap(tester, 'Добавить компьютер');
      await tester.enterText(inputs.first, 'HN1.$computer.$pairing.${now()}');
      await tap(tester, 'Запросить подключение');
      expect(relay.sent.last['type'], 'join');
      expect(find.text('Ждём подтверждения'), findsOneWidget);
      expect(find.text('bbbbbbbb · bbbbbbbb'), findsOneWidget);
      relay.receive({'type': 'paired', 'nonce': pairing, 'name': 'MacBook'});
      await client.tick();
      await tester.pumpAndSettle();
      expect(find.text('Ждём подтверждения'), findsNothing);
      await tap(tester, 'MacBook');
      expect(find.textContaining('Открой Herness'), findsOneWidget);
      relay.receive({
        'type': 'hello',
        'platform': 'macOS',
        'lease': 'e' * 32,
        'totalProjects': 6,
        'projects': [
          {'name': 'Недоступный', 'key': 'k', 'companion': false},
          {
            'name': 'ParcelLab',
            'key': 'g',
            'companion': true,
            'access': 'read',
            'forge': true,
            'git': {'branch': 'fix/tax'},
          },
        ],
      });
      await client.tick();
      await tester.pumpAndSettle();
      expect(find.text('Недоступный'), findsNothing);
      expect(find.text('Доступно 1 из 6'), findsOneWidget);
      expect(find.textContaining('Проекты и права'), findsOneWidget);
      expect(find.textContaining('«Файлы» и «Серверы»'), findsOneWidget);
      expect(find.text('Только чтение · fix/tax'), findsOneWidget);
      await tap(tester, 'ParcelLab');
      expect(opened, ['$computer/ParcelLab']);
      await tester.tap(find.byTooltip('Забыть компьютер'));
      await tester.pumpAndSettle();
      await tap(tester, 'Отмена');
      expect(client.devices, hasLength(1));
      await tester.tap(find.byTooltip('Забыть компьютер'));
      await tester.pumpAndSettle();
      await tap(tester, 'Забыть');
      expect(client.devices, isEmpty);
      expect(relay.sent.last['type'], 'revoke');
      expect(find.text('Добавить компьютер'), findsOneWidget);
    },
  );
  testWidgets(
    'Cancellation, malformed invitation, relay confirmation and reset',
    (tester) async {
      final relay = _LocalRelay()..server = address;
      final client = Companion(relay)..ready = true;
      await show(tester, client);
      await tap(tester, 'Добавить компьютер');
      await tester.enterText(find.byType(TextField), 'HN1.bad');
      await tap(tester, 'Запросить подключение');
      expect(relay.sent, isEmpty);
      await tester.enterText(
        find.byType(TextField),
        'HN1.$computer.$pairing.${now()}',
      );
      await tap(tester, 'Запросить подключение');
      await tap(tester, 'Отменить запрос');
      expect(client.pending, isNull);
      await tester.tap(find.byTooltip('Настройки Relay'));
      await tester.pumpAndSettle();
      expect(
        tester.widget<TextField>(find.byType(TextField).last).controller!.text,
        isEmpty,
      );
      await tester.enterText(
        find.byType(TextField).first,
        'https://second.example.test',
      );
      await tester.enterText(find.byType(TextField).last, 'f' * 32);
      await tap(tester, 'Сохранить');
      await tap(tester, 'Отмена');
      expect(relay.address, address);
      await tap(tester, 'Отключить Relay');
      await tap(tester, 'Отключить');
      expect(client.address, isEmpty);
      expect(find.text('Подключить Relay'), findsOneWidget);
    },
  );
}
