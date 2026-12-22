import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/main.dart';
import 'package:herness_mobile/relay.dart';
import 'package:herness_mobile/theme.dart';

const serverId = 'cafe0000000000000000000000000001';
const jobId = 'cafe0000000000000000000000000002';

class _Peer extends Companion {
  _Peer() : super(Relay()) {
    relay.saved['devices'] = [
      {'id': 'pc', 'name': 'Mac', 'session': 'session'},
    ];
    presence['pc'] = {
      'projects': [folder],
    };
  }
  final folder = <String, dynamic>{
    'key': 'shop',
    'name': 'Магазин',
    'access': 'project',
    'companion': true,
    'terminal': true,
    'sshTerminal': true,
    'servers': true,
  };
  final calls = <({String action, Json params})>[];
  Iterable<Json> requests(String action) =>
      calls.where((c) => c.action == action).map((c) => c.params);
  bool running = false, failRead = false;
  void revoke() {
    folder.remove('terminal');
    folder.remove('sshTerminal');
    notifyListeners();
  }

  @override
  bool online(String device) => true;
  @override
  Future<Json> call(
    String device,
    String key,
    String action,
    Json params,
  ) async {
    calls.add((action: action, params: params));
    switch (action) {
      case 'tasks':
        return {'total': 0, 'tasks': [], 'busy': false};
      case 'wsServers':
        return {
          'servers': [
            {
              'name': 'Linux',
              'protocol': 'ssh',
              'id': serverId,
              'root': true,
              'host': 'shop.example.test',
              'port': 2222,
              'terminal': true,
            },
            {
              'name': 'Файлы',
              'protocol': 'sftp',
              'id': jobId,
              'host': 'files.example.test',
              'port': 22,
            },
          ],
        };
      case 'termStart':
        return {'id': jobId};
      case 'termRead':
        if (failRead) throw 'Ошибка чтения';
        if (running) return {'text': '', 'next': 0, 'done': false};
        if (params['offset'] == 0) {
          return {'text': 'Первая\n', 'next': 7, 'done': false};
        }
        return {'text': 'Вторая', 'next': 13, 'done': true, 'exit': 0};
      case 'termStop':
        running = false;
        return {'ok': true};
      default:
        throw StateError('Unexpected operation. $action');
    }
  }
}

Future<void> _tap(WidgetTester t, Finder target) async {
  await t.ensureVisible(target.last);
  await t.tap(target.last);
  await t.pumpAndSettle();
}

Future<void> _start(WidgetTester t, _Peer peer) async {
  t.view.physicalSize = const Size(320, 640);
  t.view.devicePixelRatio = 1;
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(t.view.resetDevicePixelRatio);
  addTearDown(peer.dispose);
  await t.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: ProjectPage(ProjectLink(peer, 'pc', 'shop', 'Магазин')),
    ),
  );
  await t.pumpAndSettle();
}

Future<void> _enter(WidgetTester t, String command) async {
  await t.enterText(find.byType(TextField), command);
  await t.pump();
  await _tap(t, find.byTooltip('Выполнить команду'));
}

void main() {
  testWidgets(
    'No terminal button with read-only project or missing SSH grant',
    (t) async {
      final pc = _Peer();
      pc.folder['access'] = 'read';
      await _start(t, pc);
      expect(find.text('Терминал'), findsNothing);
      await _tap(t, find.text('Серверы'));
      expect(find.byTooltip('Терминал SSH'), findsNothing);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Local command requires confirmation once. Stop is explicit and history only inserts text',
    (t) async {
      final pc = _Peer()..running = true;
      await _start(t, pc);
      await _tap(t, find.text('Терминал'));
      const command = 'echo 1\necho 2';
      await _enter(t, command);
      expect(pc.requests('termStart'), isEmpty);
      await _tap(t, find.text('Запустить'));
      expect(pc.requests('termStart').single, {
        'command': command,
        'confirmed': true,
      });
      await _tap(t, find.byTooltip('Остановить команду'));
      await t.pump(const Duration(milliseconds: 100));
      expect(pc.requests('termStop').single, {'id': jobId});
      expect(pc.requests('termRead').last, {'id': jobId, 'offset': 7});
      expect(find.text('Код выхода 0'), findsOneWidget);
      expect(find.text('Вторая'), findsOneWidget);
      expect(find.byTooltip('Копировать вывод'), findsOneWidget);
      await _tap(t, find.byTooltip('История сеанса'));
      await _tap(t, find.text(command));
      expect(pc.requests('termStart'), hasLength(1));
      expect(
        t.widget<TextField>(find.byType(TextField)).controller!.text,
        command,
      );
      await _tap(t, find.byTooltip('Выполнить команду'));
      expect(pc.requests('termStart'), hasLength(2));
      pc.revoke();
      await t.pumpAndSettle();
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      expect(find.text('Вторая'), findsNothing);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'SSH uses an opaque handle, does not replay starts on failed reads and prompts every time for root',
    (t) async {
      final pc = _Peer()..failRead = true;
      await _start(t, pc);
      await _tap(t, find.text('Серверы'));
      expect(find.byTooltip('Терминал SSH'), findsOneWidget);
      await _tap(t, find.byTooltip('Терминал SSH'));
      await _enter(t, 'pwd');
      expect(find.text('root@shop.example.test:2222'), findsWidgets);
      await _tap(t, find.text('Запустить'));
      expect(find.byTooltip('Остановить команду'), findsNothing);
      expect(pc.requests('termStart').single, {
        'command': 'pwd',
        'server': serverId,
        'confirmed': true,
      });
      pc.failRead = false;
      await _tap(t, find.text('Повторить чтение'));
      await t.pump(const Duration(milliseconds: 100));
      expect(find.text('Код выхода 0'), findsOneWidget);
      await _enter(t, 'pwd');
      expect(find.text('Запустить от root?'), findsOneWidget);
      await _tap(t, find.text('Отмена'));
      expect(pc.requests('termStart'), hasLength(1));
      await t.pumpWidget(const SizedBox.shrink());
    },
  );
}
