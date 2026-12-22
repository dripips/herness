import 'dart:async';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/relay.dart';
import 'package:herness_mobile/theme.dart';
import 'package:herness_mobile/workspace.dart';

const serverId = 'cafe0000000000000000000000000001';
const fixture = 'final cost = 900;\n';
const changed = 'final cost = 890;\n';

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
    'workspace': true,
    'servers': true,
  };
  final requests = <({String action, Json params})>[];
  String? fixtureFailure;
  Completer<Json>? fixtureRead;
  bool connected = true, truncated = false;

  @override
  bool online(String device) => connected;

  void change({bool? online, String? access, bool? files, bool? servers}) {
    if (online != null) connected = online;
    if (access != null) folder['access'] = access;
    if (files != null) folder['workspace'] = files;
    if (servers != null) folder['servers'] = servers;
    notifyListeners();
  }

  @override
  Future<Json> call(
    String device,
    String key,
    String action,
    Json params,
  ) async {
    expect(device, 'pc');
    expect(key, 'shop');
    requests.add((action: action, params: params));
    if (fixtureFailure != null) throw fixtureFailure!;
    if (fixtureRead != null) return fixtureRead!.future;
    switch (action) {
      case 'wsServers':
        return {
          'servers': [
            {
              'name': 'Стенд',
              'root': true,
              'id': serverId,
              'host': 'shop.example.test',
              'protocol': 'sftp',
              'dir': '/srv/web/',
              'port': 2222,
            },
          ],
        };
      case 'wsList':
        return {
          'entries': params['path'] == 'src'
              ? [
                  {'name': 'price.dart', 'dir': false},
                ]
              : params['offset'] == 0
              ? [
                  if (folder['fullFiles'] == true)
                    {'name': '.env', 'dir': false},
                  {'name': 'src', 'dir': true},
                  {'name': 'notes.txt', 'dir': null},
                ]
              : [
                  {'name': 'app.yaml', 'dir': false},
                ],
          'total': params['path'] == 'src' ? 1 : 3,
          'truncated': truncated,
        };
      case 'wsRead':
        return {
          if (params['path'] == '.env') 'sensitive': true,
          'text': fixture,
          'version': 'v1',
          'writable': true,
          'eol': 'CRLF',
        };
      case 'wsSave':
        return {'version': 'v2'};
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

Future<_Peer> _start(
  WidgetTester t, {
  bool servers = false,
  bool files = true,
  bool fullFiles = false,
}) async {
  t.view.physicalSize = const Size(320, 640);
  t.view.devicePixelRatio = 1;
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(t.view.resetDevicePixelRatio);
  final peer = _Peer();
  peer.folder['fullFiles'] = fullFiles;
  peer.change(files: files);
  addTearDown(peer.dispose);
  await t.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: WorkspacePage(
        client: peer,
        device: 'pc',
        projectKey: 'shop',
        servers: servers,
      ),
    ),
  );
  await t.pumpAndSettle();
  return peer;
}

Future<void> _file(WidgetTester t) async {
  await _tap(t, find.text('src'));
  await _tap(t, find.text('price.dart'));
  expect(find.text(fixture), findsOneWidget);
}

Future<void> _edit(WidgetTester t, String value) async {
  await t.enterText(find.byType(TextField), value);
  await t.pumpAndSettle();
}

Future<void> _back(WidgetTester t) async {
  await t.binding.handlePopRoute();
  await t.pumpAndSettle();
}

void main() {
  testWidgets('Hidden file edit, background cover and revoked permission', (
    t,
  ) async {
    final peer = await _start(t, fullFiles: true);
    await _tap(t, find.text('.env'));
    expect(find.byIcon(Icons.lock_outline), findsOneWidget);
    await _edit(t, 'MODE=demo');
    t.binding.handleAppLifecycleStateChanged(AppLifecycleState.inactive);
    await t.pumpAndSettle();
    expect(find.byType(TextField), findsNothing);
    t.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
    await t.pumpAndSettle();
    expect(find.text('MODE=demo'), findsOneWidget);
    await _tap(t, find.byTooltip('Сохранить'));
    expect(peer.requests.last.params['path'], '.env');
    expect(peer.requests.last.params['text'], 'MODE=demo');
    peer.folder.remove('fullFiles');
    peer.change();
    await t.pumpAndSettle();
    expect(find.text('MODE=demo'), findsNothing);
    expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
  });

  testWidgets(
    'Pages, filters, opens folders, sends a versioned save and defends dirty edits',
    (t) async {
      final peer = await _start(t);
      expect(peer.requests.single.params, {'path': '', 'offset': 0});
      await _tap(t, find.textContaining('Показать ещё'));
      expect(peer.requests.last.params['offset'], 2);
      await _edit(t, 'APP');
      expect(find.text('app.yaml'), findsOneWidget);
      expect(find.text('src'), findsNothing);
      await _tap(t, find.byTooltip('Сбросить фильтр'));
      await _file(t);
      expect(peer.requests.last.params, {'path': 'src/price.dart'});
      await _edit(t, changed.replaceAll('\n', '\r\n'));
      await _tap(t, find.byTooltip('Сохранить'));
      expect(peer.requests.last.action, 'wsSave');
      expect(peer.requests.last.params, {
        'text': changed,
        'path': 'src/price.dart',
        'version': 'v1',
        'eol': 'CRLF',
        'confirmed': false,
      });
      expect(find.text('Сохранено'), findsOneWidget);
      await _edit(t, 'next');
      peer.fixtureFailure = 'Файл изменился на диске.';
      await _tap(t, find.byTooltip('Сохранить'));
      expect(peer.requests.last.params['version'], 'v2');
      expect(find.text('Файл изменился на диске.'), findsOneWidget);
      expect(find.text('next'), findsOneWidget);
      await _back(t);
      await _tap(t, find.text('Отмена'));
      expect(find.text('next'), findsOneWidget);
      peer.fixtureFailure = null;
      await _back(t);
      await _tap(t, find.text('Сбросить'));
      expect(find.text('price.dart'), findsOneWidget);
      await _back(t);
      expect(find.text('notes.txt'), findsOneWidget);
    },
  );

  testWidgets(
    'Server profile opens by opaque id, uncertain type and confirmed write',
    (t) async {
      final peer = await _start(t, servers: true, files: false);
      expect(peer.requests.single.action, 'wsServers');
      expect(find.text('root'), findsOneWidget);
      await _tap(t, find.text('Стенд'));
      expect(find.text('root · Стенд'), findsWidgets);
      expect(peer.requests.last.params, {
        'path': '',
        'offset': 0,
        'server': serverId,
      });
      await _tap(t, find.text('notes.txt'));
      await _tap(t, find.text('Открыть файл'));
      expect(peer.requests.last.params, {
        'path': 'notes.txt',
        'server': serverId,
      });
      await _edit(t, changed);
      await _tap(t, find.byTooltip('Сохранить'));
      expect(find.text('shop.example.test:2222'), findsOneWidget);
      expect(find.text('root · Стенд'), findsWidgets);
      expect(find.text('/srv/web/notes.txt'), findsWidgets);
      await _tap(t, find.text('Отмена'));
      expect(peer.requests.last.action, 'wsRead');
      await _tap(t, find.byTooltip('Сохранить'));
      await _tap(t, find.text('Сохранить на сервере'));
      expect(peer.requests.last.action, 'wsSave');
      expect(peer.requests.last.params, {
        'text': changed,
        'path': 'notes.txt',
        'server': serverId,
        'version': 'v1',
        'eol': 'CRLF',
        'confirmed': true,
      });
      await _edit(t, 'next');
      await _tap(t, find.byTooltip('Сохранить'));
      peer.change(servers: false);
      await t.pumpAndSettle();
      expect(find.text('Сохранить на сервере'), findsNothing);
      expect(find.text('next'), findsNothing);
      expect(peer.requests.where((r) => r.action == 'wsSave'), hasLength(1));
    },
  );

  testWidgets(
    'Offline retains an edit, permissions force read only and revocation clears the page',
    (t) async {
      final peer = await _start(t);
      await _file(t);
      await _edit(t, changed);
      peer.change(online: false);
      await t.pumpAndSettle();
      expect(find.text(changed), findsOneWidget);
      expect(t.widget<TextField>(find.byType(TextField)).readOnly, true);
      expect(
        t
            .widget<IconButton>(
              find.widgetWithIcon(IconButton, Icons.save_outlined),
            )
            .onPressed,
        isNull,
      );
      peer.change(online: true, access: 'read');
      await t.pumpAndSettle();
      expect(t.widget<TextField>(find.byType(TextField)).readOnly, true);
      peer.change(files: false);
      await t.pumpAndSettle();
      expect(find.text(changed), findsNothing);
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      peer.change(files: true);
      await t.pumpAndSettle();
      expect(find.text(changed), findsNothing);
      expect(peer.requests.last.action, 'wsRead');
    },
  );

  testWidgets('No permission means no automatic request', (t) async {
    final peer = await _start(t, files: false);
    expect(peer.requests, isEmpty);
    expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
  });

  testWidgets('Partial folders are labelled and stale names disappear', (
    t,
  ) async {
    final peer = await _start(t);
    peer.truncated = true;
    await _tap(t, find.textContaining('Показать ещё'));
    expect(find.textContaining('Показана часть папки'), findsOneWidget);
    await _tap(t, find.text('notes.txt'));
    peer.change(files: false);
    await t.pumpAndSettle();
    expect(find.text('notes.txt'), findsNothing);
    await _tap(t, find.text('Открыть файл'));
    expect(peer.requests.last.action, 'wsList');
  });

  testWidgets('Late reads after revocation are never displayed', (t) async {
    final peer = await _start(t);
    await _tap(t, find.text('src'));
    peer.fixtureRead = Completer<Json>();
    await t.tap(find.text('price.dart'));
    await t.pump(const Duration(seconds: 1));
    peer.change(files: false);
    peer.fixtureRead!.complete({
      'text': fixture,
      'version': 'v1',
      'writable': true,
      'eol': 'LF',
    });
    await t.pumpAndSettle();
    expect(find.text(fixture), findsNothing);
    expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
  });

  testWidgets('No replay while waiting for a write receipt', (t) async {
    final peer = await _start(t);
    await _file(t);
    await _edit(t, changed);
    peer.fixtureRead = Completer<Json>();
    await t.tap(find.byTooltip('Сохранить'));
    await t.pump(const Duration(milliseconds: 300));
    expect(t.widget<TextField>(find.byType(TextField)).readOnly, true);
    expect(
      t
          .widget<IconButton>(
            find.widgetWithIcon(IconButton, Icons.save_outlined),
          )
          .onPressed,
      isNull,
    );
    await t.binding.handlePopRoute();
    await t.pump(const Duration(milliseconds: 300));
    expect(find.text(changed), findsOneWidget);
    peer.fixtureRead!.completeError('Нет подтверждения.');
    await t.pumpAndSettle();
    expect(find.text('Нет подтверждения.'), findsOneWidget);
    expect(find.text(changed), findsOneWidget);
    expect(peer.requests.where((r) => r.action == 'wsSave'), hasLength(1));
  });

  testWidgets(
    'Keyboard leaves editing space and UTF-8 / JSON limits block oversized writes',
    (t) async {
      final peer = await _start(t);
      await _file(t);
      t.view.viewInsets = const FakeViewPadding(bottom: 278);
      addTearDown(t.view.resetViewInsets);
      final limitButton = find.widgetWithIcon(IconButton, Icons.save_outlined);
      await _edit(t, 'я' * 24577);
      expect(t.widget<IconButton>(limitButton).onPressed, isNull);
      await _edit(t, '"' * 36000);
      expect(t.widget<IconButton>(limitButton).onPressed, isNull);
      await _edit(t, 'текст');
      expect(t.widget<IconButton>(limitButton).onPressed, isNotNull);
      expect(peer.requests.last.action, 'wsRead');
      expect(t.getSize(find.byType(TextField)).height, greaterThan(50));
    },
  );

  testWidgets('Refresh asks before replacing dirty contents', (t) async {
    final peer = await _start(t);
    await _file(t);
    await _edit(t, changed);
    await _tap(t, find.byTooltip('Перечитать файл'));
    await _tap(t, find.text('Отмена'));
    expect(find.text(changed), findsOneWidget);
    await _tap(t, find.byTooltip('Перечитать файл'));
    await _tap(t, find.text('Сбросить'));
    expect(find.text(fixture), findsOneWidget);
    expect(peer.requests.where((r) => r.action == 'wsRead'), hasLength(2));
  });
}
