import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/changes.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/html_preview.dart';
import 'package:herness_mobile/main.dart';
import 'package:herness_mobile/relay.dart';

const _title = 'Проверить заказы';

/// A paired desktop. All page rendering, navigation and form submission use
/// the production app. Nothing reaches secure storage, the relay or Codex.
class _Desktop extends Companion {
  _Desktop({this.second}) : super(Relay());
  final _Desktop? second;
  final calls = <Json>[];
  final project = <String, dynamic>{
    'key': 'fixture',
    'name': 'Витрина',
    'access': 'project',
    'companion': true,
    'forge': true,
    'git': {'branch': 'feature/cart'},
  };
  final task = <String, dynamic>{
    'id': 'QA-001',
    'title': _title,
    'state': 'done',
    'version': 'v1',
    'queue': 0,
    'control': true,
    'access': 'project',
    'model': 'Codex',
  };
  bool connected = true, reject = false, direct = false;
  @override
  bool local(String device) => direct && device == 'pc';
  final blocked = <String, Completer<Json>>{};
  Json? live;
  int pauses = 0;
  @override
  void visible(bool value) {
    if (!value) pauses++;
  }

  @override
  Json? snapshot(String device, String key, String? task) =>
      task != null && task == live?['task']?['id'] ? live : null;
  void push(Json data) {
    live = data;
    notifyListeners();
  }

  List<String>? directory;
  String answer = 'Первый ответ';
  int? messageCount;
  bool get busy => ['active', 'waiting'].contains(task['state']);
  @override
  String get address => 'https://relay.invalid';
  @override
  bool online(String device) => connected;
  @override
  Future<void> start() async {
    ready = true;
    relay.saved['devices'] = [
      {'id': 'pc', 'name': 'Тестовый ПК'},
      if (second != null) {'id': 'pc2', 'name': 'Второй ПК'},
    ];
    presence['pc'] = {
      'platform': 'Windows',
      'projects': [project],
    };
    if (second != null) {
      presence['pc2'] = {
        'platform': 'macOS',
        'projects': [second!.project],
      };
    }
  }

  void revoke() {
    presence.remove('pc');
    notifyListeners();
  }

  void connection(bool value) {
    connected = value;
    notifyListeners();
  }

  void update(int rev) {
    project['events'] = [
      {'id': task['id'], 'rev': 1, 'state': task['state'], 'sync': rev},
    ];
    notifyListeners();
  }

  List<Json> requests(String action) => calls
      .where((m) => m['action'] == action)
      .map((m) => m['params'] as Json)
      .toList();
  @override
  Future<Json> call(
    String device,
    String key,
    String action,
    Json params,
  ) async {
    if (device == 'pc2' && second != null) {
      return second!.call('pc', key, action, params);
    }
    expect(device, 'pc');
    expect(key, 'fixture');
    calls.add({'action': action, 'params': params});
    if (blocked.containsKey(action)) return await blocked[action]!.future;
    switch (action) {
      case 'wsRead':
        return {
          'version': 'demo1',
          'writable': true,
          'text': '<h1>Три макета</h1>',
        };
      case 'wsList':
        return {
          'entries': [
            {'name': 'demo.dart', 'dir': false},
          ],
          'total': 1,
        };
      case 'wsServers':
        return {'servers': []};
      case 'tasks':
        if (directory != null) {
          return {
            'total': directory!.length,
            'busy': busy,
            'tasks': [
              for (final title in directory!.skip(params['offset']).take(2))
                {...task, 'id': title, 'title': title},
            ],
          };
        }
        return {
          'tasks': [Map<String, dynamic>.of(task)],
          'total': 1,
          'busy': busy,
        };
      case 'chat':
        if (messageCount != null) {
          final end = params['before'] as int? ?? messageCount!;
          final start = (end - 2).clamp(0, end);
          return {
            'task': Map<String, dynamic>.of(task),
            'before': start,
            'messages': [
              for (int i = start; i < end; i++)
                {'index': i, 'role': 'assistant', 'text': 'Сообщение $i'},
            ],
          };
        }
        final old = params.containsKey('before');
        return {
          'task': Map<String, dynamic>.of(task),
          'run': busy ? 'run-1' : '',
          'before': old ? 0 : 1,
          'messages': [
            if (old)
              {'role': 'user', 'text': 'Начало истории', 'index': 0}
            else
              {
                'role': 'assistant',
                'text': answer,
                'index': 1,
                'model': 'Codex',
              },
          ],
          if (busy) ...{
            'partial': 'Проверяю строки',
            'plan': [
              {'step': 'Найти запрос', 'status': 'completed'},
            ],
            'rows': [
              {
                'type': 'command',
                'state': 'done',
                'text': 'Чтение проекта',
                'detail': 'rg orders src',
                'files': ['src/orders.ts'],
              },
              if (task['state'] == 'waiting')
                {
                  'type': 'command',
                  'state': 'running',
                  'text': 'Повторное чтение',
                  'detail': 'rg orders src',
                  'files': ['src/orders.ts'],
                },
              {
                'type': 'search',
                'state': 'running',
                'text': 'Поиск справки',
                'detail': 'orders docs',
              },
            ],
          },
          if (task['state'] == 'waiting')
            'question': {
              'run': 'run-1',
              'id': 'q1',
              'fields': [
                {
                  'question': 'Какая платформа?',
                  'choices': ['Android', 'iOS'],
                  'other': false,
                },
                {
                  'question': 'Название сборки?',
                  'choices': <String>[],
                  'other': true,
                },
              ],
            },
        };
      case 'send':
        if (reject) throw 'Диалог изменился. Обнови чат.';
        final queued = busy;
        if (params['task'] == null) task['id'] = 'QA-002';
        task['state'] = 'active';
        task['version'] = 'v2';
        if (queued) task['queue']++;
        return {'id': task['id'], 'queued': queued};
      case 'answer':
        task['state'] = 'active';
        return {'ok': true};
      case 'stop':
        task['state'] = 'paused';
        return {'ok': true};
      case 'repos':
        return {
          'repos': ['web/cart'],
        };
      case 'files':
        return {
          'branch': 'feature/cart',
          'base': 'origin/main',
          'sha': 'a' * 40,
          'files': [],
        };
      case 'pulls':
        return {
          'kind': 'MR',
          'origin': 'git.example.test/demo/cart',
          'items': [
            {
              'number': 12,
              'title': 'Заказы',
              'target': 'main',
              'sha': 'a' * 40,
              'draft': false,
            },
          ],
        };
      default:
        throw StateError('Unexpected operation $action');
    }
  }
}

Future<void> _tap(WidgetTester tester, Finder target) async {
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

Finder _message(String value) =>
    find.byWidgetPredicate((w) => w is SelectableText && w.data == value);
Future<void> _open(
  WidgetTester tester,
  _Desktop desktop, {
  double width = 390,
}) async {
  tester.view.devicePixelRatio = 1;
  tester.view.physicalSize = Size(width, 820);
  addTearDown(tester.view.reset);
  await tester.pumpWidget(Herness(client: desktop));
  await tester.pumpAndSettle();
  await _tap(tester, find.text('Тестовый ПК'));
  await _tap(tester, find.text('Витрина'));
  expect(find.byType(ProjectPage), findsOneWidget);
  expect(desktop.requests('tasks').first, {'offset': 0, 'watch': true});
}

void main() {
  const reply = '**Варианты** [Три макета](<[проект]/reports/side bar.html>)';
  testWidgets(
    'A saved HTML answer opens only on tap in its original project, and closes on revocation',
    (tester) async {
      final desktop = _Desktop()..answer = reply;
      desktop.project['workspace'] = true;
      await _open(tester, desktop, width: 320);
      await _tap(tester, find.text(_title));
      expect(desktop.requests('wsRead'), isEmpty);
      await _tap(tester, find.text('Открыть HTML'));
      expect(desktop.requests('wsRead').single, {
        'path': 'reports/side bar.html',
      });
      expect(
        tester.widget<HtmlPreview>(find.byType(HtmlPreview)).html,
        '<h1>Три макета</h1>',
      );
      await _tap(tester, find.byTooltip('Показать код'));
      expect(find.byType(HtmlPreview), findsNothing);
      expect(find.text('<h1>Три макета</h1>'), findsOneWidget);
      await _tap(tester, find.byTooltip('Предпросмотр HTML'));
      expect(find.byType(HtmlPreview), findsOneWidget);
      expect(desktop.requests('wsRead'), hasLength(1));
      expect(desktop.requests('wsSave'), isEmpty);
      desktop.project['workspace'] = false;
      desktop.update(2);
      await tester.pumpAndSettle();
      expect(find.byType(HtmlPreview), findsNothing);
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
    },
  );

  testWidgets('Project links cannot read files through chat-only access', (
    tester,
  ) async {
    final desktop = _Desktop()..answer = reply;
    await _open(tester, desktop);
    await _tap(tester, find.text(_title));
    await _tap(tester, find.text('Открыть HTML'));
    expect(find.textContaining('Разреши доступ к файлам'), findsOneWidget);
    expect(desktop.requests('wsRead'), isEmpty);
  });

  testWidgets(
    'Local pairing works with expired Relay login. Each workspace has its own permission',
    (tester) async {
      final desktop = _Desktop()
        ..direct = true
        ..signInRequired = true;
      desktop.project['workspace'] = true;
      await _open(tester, desktop, width: 320);
      expect(find.text('Локальная сеть'), findsOneWidget);
      expect(find.text('Серверы'), findsNothing);
      await _tap(tester, find.text('Файлы'));
      expect(desktop.requests('wsList').single, {'path': '', 'offset': 0});
      expect(find.text('demo.dart'), findsOneWidget);
      await tester.pageBack();
      await tester.pumpAndSettle();
      desktop.project['servers'] = true;
      desktop.update(1);
      await tester.pumpAndSettle();
      await _tap(tester, find.text('Серверы'));
      expect(desktop.requests('wsServers').single, isEmpty);
      expect(find.textContaining('нет доступных подключений'), findsOneWidget);
      await tester.pageBack();
      await tester.pumpAndSettle();
      desktop.project['workspace'] = false;
      desktop.update(2);
      await tester.pumpAndSettle();
      expect(find.text('Файлы'), findsNothing);
      await _tap(tester, find.text(_title));
      expect(find.text('Локальная сеть'), findsOneWidget);
      expect(_message('Первый ответ'), findsOneWidget);
      desktop
        ..direct = false
        ..signInRequired = false
        ..realtime = true
        ..connection(true);
      await tester.pumpAndSettle();
      expect(find.text('Relay · WebSocket'), findsOneWidget);
      expect(desktop.requests('chat'), hasLength(1));
      desktop
        ..signInRequired = true
        ..connection(false);
      await tester.pumpAndSettle();
      expect(_message('Первый ответ'), findsNothing);
    },
  );
  testWidgets(
    'A live snapshot outside the recent list wins over a late read, without another chat request',
    (tester) async {
      final desktop = _Desktop()..realtime = true;
      await _open(tester, desktop);
      final read = desktop.blocked['chat'] = Completer<Json>();
      await _tap(tester, find.text(_title));
      expect(desktop.requests('chat').single, {
        'task': 'QA-001',
        'watch': true,
      });
      final push = <String, dynamic>{
        'task': desktop.task,
        'messages': [
          {'role': 'assistant', 'text': 'Получено по WebSocket', 'index': 0},
        ],
        'before': 0,
      };
      desktop.push(push);
      await tester.pump();
      expect(_message('Получено по WebSocket'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Продолжу');
      final editor = tester.state<EditableTextState>(
        find.descendant(
          of: find.byType(TextField),
          matching: find.byType(EditableText),
        ),
      );
      read.complete({'task': desktop.task, 'messages': [], 'before': 0});
      desktop.push({...push, 'partial': 'Новая строка'});
      await tester.pumpAndSettle();
      expect(_message('Получено по WebSocket'), findsOneWidget);
      expect(_message('Новая строка'), findsOneWidget);
      expect(desktop.requests('chat'), hasLength(1));
      expect(editor.mounted, true);
      expect(editor.widget.controller.text, 'Продолжу');
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await tester.pumpAndSettle();
      expect(desktop.pauses, 0);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Recent views are visible before a delayed response, write controls wait for validation and permissions remain scoped',
    (tester) async {
      final desktop = _Desktop();
      await _open(tester, desktop);
      await _tap(tester, find.text(_title));
      await _tap(tester, find.text('Предыдущие сообщения'));
      for (var i = 0; i < 2; i++) {
        await tester.pageBack();
        await tester.pumpAndSettle();
      }
      final listing = desktop.blocked['tasks'] = Completer<Json>();
      final chat = desktop.blocked['chat'] = Completer<Json>();
      await _tap(tester, find.text('Витрина'));
      expect(find.text(_title), findsOneWidget);
      expect(find.text('Новый чат'), findsNothing);
      expect(find.byType(CircularProgressIndicator), findsNothing);
      await _tap(tester, find.text(_title));
      expect(_message('Первый ответ'), findsOneWidget);
      expect(_message('Начало истории'), findsOneWidget);
      await tester.enterText(find.byType(TextField), 'Черновик');
      final send = find.byWidgetPredicate(
        (w) => w is IconButton && w.tooltip == 'Отправить',
      );
      expect(tester.widget<IconButton>(send).onPressed, isNull);
      desktop.project['access'] = 'read';
      desktop.update(2);
      await tester.pumpAndSettle();
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      expect(_message('Первый ответ'), findsNothing);
      listing.complete({
        'total': 1,
        'tasks': [desktop.task],
      });
      chat.complete({
        'task': desktop.task,
        'before': 0,
        'messages': [
          {'role': 'assistant', 'text': 'Просрочено', 'index': 0},
        ],
      });
      await tester.pumpAndSettle();
      expect(_message('Просрочено'), findsNothing);
      expect(desktop.requests('send'), isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Optimistic text appears on the next frame and restores the original draft if rejected',
    (tester) async {
      final desktop = _Desktop();
      await _open(tester, desktop);
      await _tap(tester, find.text(_title));
      final ack = desktop.blocked['send'] = Completer<Json>();
      await tester.enterText(find.byType(TextField), '  Проверь сегодня  ');
      await tester.pump();
      await tester.tap(find.byTooltip('Отправить'));
      await tester.pump();
      expect(_message('Проверь сегодня'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        isEmpty,
      );
      ack.completeError('Не принято');
      await tester.pumpAndSettle();
      expect(_message('Проверь сегодня'), findsNothing);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        '  Проверь сегодня  ',
      );
      expect(desktop.requests('send'), hasLength(1));
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
  testWidgets(
    'Only fresh progress updates reload the visible chat and preserve its draft',
    (tester) async {
      final desktop = _Desktop()..realtime = true;
      desktop.task['state'] = 'active';
      desktop.update(1);
      await _open(tester, desktop);
      await _tap(tester, find.text(_title));
      await tester.enterText(find.byType(TextField), 'Продолжу позже');
      final calls = desktop.requests('chat').length;
      desktop.update(1);
      await tester.pump(const Duration(seconds: 12));
      expect(desktop.requests('chat'), hasLength(calls));
      desktop.task['state'] = 'waiting';
      desktop.update(2);
      await tester.pumpAndSettle();
      expect(desktop.requests('chat'), hasLength(calls + 1));
      expect(desktop.requests('tasks'), hasLength(1));
      expect(find.text('Ответить на вопрос'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        'Продолжу позже',
      );
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Switching computers with identical project names and task IDs keeps controls scoped',
    (tester) async {
      final other = _Desktop();
      addTearDown(other.dispose);
      final desktop = _Desktop(second: other);
      for (final pc in [desktop, other]) {
        pc.task['state'] = 'active';
      }
      await _open(tester, desktop, width: 320);
      await _tap(tester, find.text(_title));
      await tester.enterText(
        find.byType(TextField),
        'Сообщение для первого ПК',
      );
      await _tap(tester, find.byTooltip('В очередь'));
      for (var i = 0; i < 3; i++) {
        await tester.pageBack();
        await tester.pumpAndSettle();
      }
      await _tap(tester, find.text('Второй ПК'));
      await _tap(tester, find.text('Витрина'));
      await _tap(tester, find.text(_title));
      await _tap(tester, find.byTooltip('Остановить задачу'));
      await _tap(tester, find.text('Остановить'));
      expect(
        desktop.requests('send').single['text'],
        'Сообщение для первого ПК',
      );
      expect(desktop.requests('stop'), isEmpty);
      expect(other.requests('send'), isEmpty);
      expect(other.requests('stop').single['task'], 'QA-001');
      expect(desktop.busy, isTrue);
      expect(other.busy, isFalse);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'A question keeps typed answers and choices while the network is down',
    (tester) async {
      final desktop = _Desktop();
      desktop.task['state'] = 'waiting';
      await _open(tester, desktop, width: 320);
      await _tap(tester, find.text(_title));
      await _tap(tester, find.text('Ответить на вопрос'));
      await _tap(tester, find.text('iOS'));
      final field = find.descendant(
        of: find.byType(Questions),
        matching: find.byType(TextField),
      );
      await tester.enterText(field, 'Мобильная витрина');
      final submit = find.widgetWithText(FilledButton, 'Отправить ответ');
      for (final (width, height, keyboard) in [
        (320.0, 568.0, 284.0),
        (667.0, 375.0, 210.0),
      ]) {
        tester.view.physicalSize = Size(width, height);
        tester.view.viewInsets = FakeViewPadding(bottom: keyboard);
        await tester.pumpAndSettle();
        desktop.connection(false);
        await tester.pumpAndSettle();
        expect(tester.widget<FilledButton>(submit).onPressed, isNull);
        expect(desktop.requests('answer'), isEmpty);
        desktop.connection(true);
        await tester.pumpAndSettle();
        expect(tester.widget<FilledButton>(submit).onPressed, isNotNull);
        expect(
          tester
              .widget<EditableText>(
                find.descendant(of: field, matching: find.byType(EditableText)),
              )
              .controller
              .text,
          'Мобильная витрина',
        );
      }
      await _tap(tester, submit);
      expect(desktop.requests('answer').single['answers'], [
        1,
        'Мобильная витрина',
      ]);
      await tester.pumpWidget(const SizedBox.shrink());
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets(
    'A new chat arriving while reading older pages cannot hide the next chat',
    (tester) async {
      final desktop = _Desktop()..directory = ['Один', 'Два', 'Три', 'Четыре'];
      await _open(tester, desktop);
      final more = find.text('Ещё чаты');
      await _tap(tester, more);
      expect(find.text('Четыре'), findsOneWidget);
      desktop.directory!.insert(0, 'Новый');
      await _tap(tester, find.byTooltip('Обновить'));
      for (var i = 0; i < 3 && more.evaluate().isNotEmpty; i++) {
        await _tap(tester, more);
      }
      expect(more, findsNothing);
      for (final title in desktop.directory!) {
        expect(find.text(title), findsOneWidget);
      }
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Older messages remain reachable after more than one page arrived offline',
    (tester) async {
      final desktop = _Desktop()..messageCount = 2;
      await _open(tester, desktop);
      await _tap(tester, find.text(_title));
      expect(_message('Сообщение 0'), findsOneWidget);
      desktop.connection(false);
      await tester.pumpAndSettle();
      desktop.messageCount = 7;
      desktop.connection(true);
      await tester.pumpAndSettle();
      await _tap(tester, find.byTooltip('Обновить'));
      final more = find.text('Предыдущие сообщения');
      for (var i = 0; i < 3; i++) {
        expect(more, findsOneWidget);
        await _tap(tester, more);
      }
      expect(more, findsNothing);
      for (var i = 0; i < 7; i++) {
        expect(_message('Сообщение $i'), findsOneWidget);
      }
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Keyboard leaves the composer reachable on compact iPhones and in landscape',
    (tester) async {
      final desktop = _Desktop();
      desktop.task['state'] = 'waiting';
      await _open(tester, desktop, width: 375);
      await _tap(tester, find.text(_title));
      final input = find.byType(TextField);
      const draft =
          'Первая строка\nВторая строка\nТретья строка\nЧетвёртая строка';
      await tester.enterText(input, draft);
      for (final (width, height, keyboard) in [
        (375.0, 667.0, 302.0),
        (320.0, 568.0, 284.0),
        (390.0, 844.0, 336.0),
        (430.0, 932.0, 352.0),
        (844.0, 390.0, 216.0),
        (667.0, 375.0, 210.0),
      ]) {
        tester.view.physicalSize = Size(width, height);
        tester.view.viewInsets = FakeViewPadding(bottom: keyboard);
        await tester.pumpAndSettle();
        expect(
          tester.takeException(),
          isNull,
          reason: '$width × $height with keyboard',
        );
        final send = find.byTooltip('В очередь');
        expect(
          tester.getRect(send).bottom,
          lessThanOrEqualTo(height - keyboard),
        );
        expect(send.hitTestable(), findsOneWidget);
        expect(tester.widget<TextField>(input).controller!.text, draft);
        desktop.connection(false);
        await tester.pumpAndSettle();
        expect(
          tester.takeException(),
          isNull,
          reason: '$width × $height with banner',
        );
        desktop.connection(true);
        await tester.pumpAndSettle();
      }
      await _tap(tester, find.byTooltip('В очередь'));
      expect(desktop.requests('send').single['text'], draft);
      await tester.pumpWidget(const SizedBox.shrink());
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets(
    'A new chat originates on the selected computer. Direct and eco sends carry the current version',
    (tester) async {
      final desktop = _Desktop();
      await _open(tester, desktop, width: 320);
      await _tap(tester, find.text('Новый чат'));
      expect(find.byType(ChatPage), findsOneWidget);
      expect(find.text('Авто'), findsOneWidget);
      await _tap(tester, find.text('Авто'));
      await _tap(tester, find.text('Codex напрямую'));
      await _tap(tester, find.text('Выбрать'));
      await tester.enterText(find.byType(TextField), '  Проверь оплату  ');
      await _tap(tester, find.byTooltip('Отправить'));
      expect(desktop.requests('send').single, {
        'task': null,
        'version': null,
        'mode': 'direct',
        'text': 'Проверь оплату',
      });
      expect(desktop.requests('chat').last, {'task': 'QA-002', 'watch': true});
      expect(find.text('QA-002'), findsOneWidget);
      await _tap(tester, find.text('Codex напрямую'));
      await _tap(tester, find.text('Эконом'));
      await _tap(tester, find.text('Выбрать'));
      await tester.enterText(find.byType(TextField), 'Потом проверь отчёт');
      await _tap(tester, find.byTooltip('В очередь'));
      expect(desktop.requests('send').last, {
        'task': 'QA-002',
        'version': 'v2',
        'mode': 'eco',
        'text': 'Потом проверь отчёт',
      });
      expect(find.textContaining('В очереди 1'), findsOneWidget);
      expect(find.text('Добавлено в очередь этого чата'), findsOneWidget);
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        isEmpty,
      );
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'An active chat shows older messages and live actions. Answer and stop target one run',
    (tester) async {
      final desktop = _Desktop();
      desktop.task['state'] = 'waiting';
      await _open(tester, desktop);
      expect(find.text('Новый чат'), findsNothing);
      await _tap(tester, find.text(_title));
      expect(_message('Первый ответ'), findsOneWidget);
      expect(_message('Проверяю строки'), findsOneWidget);
      expect(find.text('Найти запрос'), findsOneWidget);
      await _tap(tester, find.text('Чтение проекта'));
      expect(_message('rg orders src\nsrc/orders.ts'), findsOneWidget);
      await _tap(tester, find.text('Повторное чтение'));
      expect(_message('rg orders src\nsrc/orders.ts'), findsNWidgets(2));
      await _tap(tester, find.text('Поиск справки'));
      expect(_message('orders docs'), findsOneWidget);
      await _tap(tester, find.byTooltip('Обновить'));
      expect(_message('rg orders src\nsrc/orders.ts'), findsNWidgets(2));
      expect(_message('orders docs'), findsOneWidget);
      await _tap(tester, find.text('Предыдущие сообщения'));
      expect(desktop.requests('chat').last, {'task': 'QA-001', 'before': 1});
      expect(_message('Начало истории'), findsOneWidget);
      expect(_message('Первый ответ'), findsOneWidget);
      await _tap(tester, find.text('Ответить на вопрос'));
      final submit = find.widgetWithText(FilledButton, 'Отправить ответ');
      expect(tester.widget<FilledButton>(submit).onPressed, isNull);
      await _tap(tester, find.text('iOS'));
      final field = find.descendant(
        of: find.byType(Questions),
        matching: find.byType(TextField),
      );
      await tester.enterText(field, 'Витрина QA');
      await _tap(tester, submit);
      expect(desktop.requests('answer').single, {
        'task': 'QA-001',
        'run': 'run-1',
        'id': 'q1',
        'answers': [1, 'Витрина QA'],
      });
      expect(find.text('Ответить на вопрос'), findsNothing);
      await _tap(tester, find.byTooltip('Остановить задачу'));
      await _tap(tester, find.text('Продолжить работу'));
      expect(desktop.requests('stop'), isEmpty);
      await _tap(tester, find.byTooltip('Остановить задачу'));
      await _tap(tester, find.text('Остановить'));
      expect(desktop.requests('stop').single, {
        'task': 'QA-001',
        'run': 'run-1',
      });
      expect(find.textContaining('Пауза'), findsOneWidget);
      expect(find.byTooltip('Остановить задачу'), findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Draft survives a rejected send and a network interruption. Revocation hides the conversation',
    (tester) async {
      final desktop = _Desktop()..reject = true;
      await _open(tester, desktop);
      await _tap(tester, find.text(_title));
      final input = find.byType(TextField);
      await tester.enterText(input, 'Черновик');
      await _tap(tester, find.byTooltip('Отправить'));
      expect(desktop.requests('send').single, {
        'task': 'QA-001',
        'version': 'v1',
        'mode': 'auto',
        'text': 'Черновик',
      });
      expect(find.text('Диалог изменился. Обнови чат.'), findsOneWidget);
      expect(tester.widget<TextField>(input).controller!.text, 'Черновик');
      desktop.connection(false);
      await tester.pumpAndSettle();
      expect(find.textContaining('Нет связи'), findsOneWidget);
      expect(
        tester
            .widget<IconButton>(
              find.byWidgetPredicate(
                (w) => w is IconButton && w.tooltip == 'Отправить',
              ),
            )
            .onPressed,
        isNull,
      );
      desktop.connection(true);
      await tester.pumpAndSettle();
      expect(tester.widget<TextField>(input).controller!.text, 'Черновик');
      desktop.revoke();
      await tester.pumpAndSettle();
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      expect(_message('Первый ответ'), findsNothing);
      expect(input, findsNothing);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'View-only chats expose neither controls nor Git without its own grant',
    (tester) async {
      final desktop = _Desktop();
      desktop.project['forge'] = false;
      desktop.task.addAll({'state': 'active', 'control': false});
      await _open(tester, desktop);
      expect(find.byTooltip('Изменения и MR'), findsNothing);
      await _tap(tester, find.text(_title));
      expect(find.byTooltip('Изменения и MR'), findsNothing);
      expect(find.byTooltip('Остановить задачу'), findsNothing);
      expect(find.byType(TextField), findsNothing);
      expect(_message('Первый ответ'), findsOneWidget);
      expect(
        find.text('Управляй этим запуском на компьютере.'),
        findsOneWidget,
      );
      expect(desktop.calls.map((c) => c['action']), ['tasks', 'chat']);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('MR lookup is explicit and scoped to the current project', (
    tester,
  ) async {
    final desktop = _Desktop();
    desktop.project['access'] = 'read';
    await _open(tester, desktop);
    await _tap(tester, find.byTooltip('Изменения и MR'));
    expect(find.byType(ChangesPage), findsOneWidget);
    expect(desktop.requests('files').single, {
      'repo': 'web/cart',
      'branchMode': false,
    });
    expect(desktop.requests('pulls'), isEmpty);
    await _tap(tester, find.text('Проверить MR / PR'));
    expect(find.textContaining('MR !12'), findsOneWidget);
    expect(find.text('Слить…'), findsNothing);
    desktop.revoke();
    await tester.pumpAndSettle();
    expect(find.byType(ChangesPage), findsNothing);
    expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
    await tester.pumpWidget(const SizedBox.shrink());
  });
}
