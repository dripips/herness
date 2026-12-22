import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';
import 'package:herness_mobile/terminal.dart';
import 'package:herness_mobile/theme.dart';
import 'package:xterm/xterm.dart';

const id = 'cafe0000000000000000000000000002';
const server = <String, dynamic>{
  'id': 'cafe0000000000000000000000000001',
  'name': 'Fixture',
  'host': 'example.test',
  'port': 22,
  'protocol': 'ssh',
  'root': true,
  'terminal': true,
};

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
    'pty': true,
  };
  final calls = <({String action, Json params})>[];
  Iterable<Json> requests(String action) =>
      calls.where((c) => c.action == action).map((c) => c.params);
  final packets = <Json>[];
  bool failWrite = false, failRead = false;
  Completer<Json>? open, write;
  void revoke() {
    folder.remove('pty');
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
      case 'ptyOpen':
        return open == null ? {'id': id} : await open!.future;
      case 'ptyRead':
        if (failRead) throw 'Ошибка чтения';
        if (packets.isNotEmpty) return packets.removeAt(0);
        return {
          'text': '',
          'next': params['offset'],
          'done': false,
          'more': false,
          'dropped': false,
        };
      case 'ptyWrite':
        if (failWrite) throw 'Неизвестный результат';
        if (write != null) return write!.future;
        return {'ok': true, 'next': params['seq'] + 1};
      case 'ptyResize':
      case 'ptyStop':
        return {'ok': true};
      default:
        throw StateError('Unexpected operation. $action');
    }
  }
}

Future<void> _launch(
  WidgetTester t,
  _Peer pc, {
  bool ssh = false,
  bool open = true,
}) async {
  t.view.physicalSize = const Size(320, 640);
  t.view.devicePixelRatio = 1;
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(t.view.resetDevicePixelRatio);
  addTearDown(t.view.resetViewInsets);
  addTearDown(pc.dispose);
  await t.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: TerminalPage(
        client: pc,
        device: 'pc',
        projectKey: 'shop',
        server: ssh ? server : null,
      ),
    ),
  );
  await t.pumpAndSettle();
  expect(pc.calls, isEmpty);
  if (open) {
    await t.tap(find.text(ssh ? 'Открыть от root' : 'Открыть терминал'));
    await t.pump();
    await t.pump(const Duration(milliseconds: 35));
  }
}

TerminalView _view(WidgetTester t) =>
    t.widget<TerminalView>(find.byType(TerminalView));

void main() {
  testWidgets(
    'No shell before confirmation. ANSI, UTF-8 byte offsets and interactive shortcuts',
    (t) async {
      final pc = _Peer();
      const text = '\x1b[32mПривет\x1b[0m\r\n';
      final size = utf8.encode(text).length;
      pc.packets.addAll([
        {'text': text, 'next': size, 'done': false, 'more': true},
        {'text': 'shell> ', 'next': size + 7, 'done': false, 'more': false},
      ]);
      await _launch(t, pc);
      final open = pc.requests('ptyOpen').single;
      expect(open['confirmed'], true);
      expect(open.containsKey('server'), false);
      expect(open['rows'], inInclusiveRange(3, 200));
      expect(open['cols'], inInclusiveRange(10, 500));
      expect(pc.requests('ptyWrite'), isEmpty);
      expect(pc.requests('ptyRead').map((p) => p['offset']), [
        0,
        size,
        size + 7,
      ]);
      final terminal = _view(t).terminal;
      expect(terminal.buffer.getText(), contains('Привет'));
      expect(terminal.buffer.getText(), isNot(contains('\x1b')));
      expect(t.testTextInput.isVisible, isTrue);
      t.testTextInput.enterText('  строка');
      await t.pump();
      await t.tap(find.text('Ctrl'));
      await t.pump();
      t.testTextInput.enterText('  c');
      await t.pump();
      await t.tap(find.text('Tab'));
      await t.tap(find.text('Esc'));
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite').single, {
        'id': id,
        'seq': 0,
        'text': 'строка\x03\t\x1b',
      });
      await t.ensureVisible(find.text('→'));
      await t.tap(find.text('→'));
      await t.tap(find.byTooltip('Enter'));
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite').last, {
        'id': id,
        'seq': 1,
        'text': '\x1b[C\r',
      });
      await t.tap(find.byTooltip('Закрыть сеанс'));
      await t.pump();
      expect(pc.requests('ptyStop').single, {'id': id});
      expect(find.text('Новый сеанс'), findsOneWidget);
      await t.pumpWidget(const SizedBox.shrink());
      expect(pc.requests('ptyStop'), hasLength(1));
    },
    variant: TargetPlatformVariant.only(TargetPlatform.iOS),
  );

  testWidgets(
    'SSH root confirmation, debounced rotation, reads pause in background and access revocation clears the terminal',
    (t) async {
      final pc = _Peer();
      await _launch(t, pc, ssh: true);
      expect(pc.requests('ptyOpen').single['server'], server['id']);
      expect(find.text('root@example.test:22'), findsOneWidget);
      t.view.physicalSize = const Size(667, 375);
      t.view.viewInsets = const FakeViewPadding(bottom: 210);
      await t.pump();
      await t.pump(const Duration(milliseconds: 150));
      final resize = pc.requests('ptyResize').last;
      expect(resize['id'], id);
      expect(
        resize['cols'],
        greaterThan(pc.requests('ptyOpen').single['cols'] as int),
      );
      expect(resize['rows'], inInclusiveRange(3, 200));
      t.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      final count = pc.calls.length;
      _view(t).terminal.textInput('ignored');
      await t.pump(const Duration(seconds: 1));
      expect(pc.calls.length, count);
      t.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await t.pump();
      expect(pc.calls.length, greaterThan(count));
      pc.revoke();
      await t.pump();
      expect(find.byType(TerminalView), findsNothing);
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Splits input by UTF-8 byte limit. An unconfirmed write is never replayed',
    (t) async {
      final pc = _Peer()..write = Completer<Json>();
      await _launch(t, pc);
      final terminal = _view(t).terminal;
      final text = '${"a" * 8191}🙂ввод';
      terminal.textInput(text);
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite').single['text'], 'a' * 8191);
      terminal.textInput('x');
      pc.failWrite = true;
      pc.write!.complete({'ok': true, 'next': 1});
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite').last['text'], '🙂вводx');
      expect(pc.requests('ptyWrite').last['seq'], 1);
      terminal.textInput('ignored');
      await t.pump(const Duration(seconds: 1));
      expect(pc.requests('ptyWrite'), hasLength(2));
      expect(find.textContaining('Ввод не подтверждён'), findsOneWidget);
      await t.pumpWidget(const SizedBox.shrink());
      expect(pc.requests('ptyStop'), hasLength(1));
    },
  );

  testWidgets(
    'A late session is closed without input or reads when navigation wins the race',
    (t) async {
      final pc = _Peer()..open = Completer<Json>();
      await _launch(t, pc);
      await t.pumpWidget(const SizedBox.shrink());
      pc.open!.complete({'id': id});
      await t.pump();
      expect(pc.requests('ptyStop').single, {'id': id});
      expect(pc.requests('ptyWrite'), isEmpty);
      expect(pc.requests('ptyRead'), isEmpty);
    },
  );

  testWidgets(
    'Retry only reopens the read at the same offset. Final text stays selectable',
    (t) async {
      final pc = _Peer()..failRead = true;
      await _launch(t, pc);
      expect(find.text('Ошибка чтения'), findsOneWidget);
      pc.failRead = false;
      pc.packets.add({
        'text': 'end',
        'next': 235,
        'done': true,
        'dropped': true,
        'exit': 7,
      });
      await t.tap(find.text('Обновить'));
      await t.pump();
      expect(pc.requests('ptyOpen'), hasLength(1));
      expect(pc.requests('ptyRead').map((p) => p['offset']), [0, 0]);
      expect(find.text('Код выхода 7'), findsOneWidget);
      expect(
        _view(t).terminal.buffer.getText(),
        contains('Часть вывода пропущена'),
      );
      expect(_view(t).readOnly, true);
      await t.pumpWidget(const SizedBox.shrink());
      expect(pc.requests('ptyStop'), isEmpty);
    },
  );

  testWidgets(
    'Clipboard paste drops line endings and never sends multiline input implicitly',
    (t) async {
      final pc = _Peer();
      var paste = 'один\r\n';
      final messenger =
          TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger;
      messenger.setMockMethodCallHandler(SystemChannels.platform, (call) async {
        if (call.method == 'Clipboard.getData') return {'text': paste};
        return null;
      });
      addTearDown(
        () => messenger.setMockMethodCallHandler(SystemChannels.platform, null),
      );
      await _launch(t, pc);
      await t.tap(find.byTooltip('Вставить'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite').single['text'], 'один');
      paste = 'строка\nдругая';
      await t.tap(find.byTooltip('Вставить'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 40));
      expect(pc.requests('ptyWrite'), hasLength(1));
      await t.pumpWidget(const SizedBox.shrink());
    },
  );
}
