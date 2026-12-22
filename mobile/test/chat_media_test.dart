import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:file_selector/file_selector.dart';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/chat_media.dart';
import 'package:herness_mobile/client.dart';
import 'package:herness_mobile/main.dart';
import 'package:herness_mobile/relay.dart';
import 'package:herness_mobile/theme.dart';

const imageId = 'cafe0000000000000000000000000001';
const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4//8/AwAI/AL+KDvNNwAAAABJRU5ErkJggg==';
final bytes = base64Decode(png);
XFile _pick(String name, Uint8List data) => XFile.fromData(data, path: name);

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
    'media': true,
    'accessModes': true,
  };
  final task = <String, dynamic>{
    'id': 'A-1',
    'state': 'done',
    'access': 'project',
    'version': 'v1',
    'control': true,
    'canSend': true,
    'queue': 0,
  };
  final calls = <({String action, Json params})>[];
  Iterable<Json> requests(String action) =>
      calls.where((c) => c.action == action).map((c) => c.params);
  bool failRead = false, failUpload = false;
  Completer<Json>? blocked;
  @override
  bool online(String device) => true;
  void revoke() {
    presence.remove('pc');
    notifyListeners();
  }

  @override
  Future<Json> call(
    String device,
    String key,
    String action,
    Json params,
  ) async {
    calls.add((action: action, params: params));
    switch (action) {
      case 'chat':
        final old = params['before'] == 1;
        return {
          'task': {...task},
          'run': 'run1',
          'before': old ? 0 : 1,
          'messages': [
            if (old)
              {
                'index': 0,
                'role': 'assistant',
                'media': [
                  {'type': 'image', 'id': imageId, 'name': 'old.png'},
                  {'type': 'file', 'name': 'notes.txt', 'size': 3, 'id': ''},
                ],
              }
            else
              {'index': 1, 'role': 'user', 'text': 'Начало'},
          ],
        };
      case 'mediaRead':
        if (failRead) throw 'Сбой чтения';
        return {
          'total': bytes.length,
          'next': bytes.length,
          'data': png,
          'mime': 'image/png',
        };
      case 'mediaUpload':
        if (failUpload) throw 'Сбой передачи';
        if (blocked != null) return blocked!.future;
        final next = params['offset'] + base64Decode(params['data']).length;
        return {
          'next': next,
          'total': params['size'],
          'complete': next == params['size'],
        };
      case 'send':
        return {'id': task['id'], 'queued': task['state'] == 'active'};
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

Future<void> _chat(WidgetTester t, _Peer peer, {bool create = false}) async {
  t.view.physicalSize = const Size(320, 640);
  t.view.devicePixelRatio = 1;
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(t.view.resetDevicePixelRatio);
  addTearDown(t.view.resetViewInsets);
  addTearDown(peer.dispose);
  await t.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: ChatPage(
        ProjectLink(peer, 'pc', 'shop', 'Магазин'),
        initial: create ? null : peer.task,
        picker: (source, available) async => [
          if (source == ChatSource.photos)
            _pick('screen.png', bytes)
          else
            _pick('notes.md', utf8.encode('а' * 25000)),
        ],
      ),
    ),
  );
  await t.pumpAndSettle();
}

void main() {
  test(
    'Checks type, count, text limits and metadata before starting transfers',
    () async {
      final text = _pick('code.txt', utf8.encode('a' * 74000));
      final image = _pick('screen.png', bytes);
      final files = await stageChatFiles([], [text, image]);
      expect(files.first.text, isTrue);
      expect(files.last.image, isTrue);
      for (final extra in [
        [text],
        List.filled(5, image),
        [_pick('empty', Uint8List(0))],
        [_pick('secret.pdf', utf8.encode('%PDF-1.0'))],
        [_pick('photo.heic', Uint8List(64))],
        [_pick('path:bad', bytes)],
        [
          _pick('binary', Uint8List.fromList([128])),
        ],
        [_pick('large.docx', Uint8List(10 * 1024 * 1024 + 1))],
      ]) {
        await expectLater(stageChatFiles(files, extra), throwsA(isA<String>()));
      }
    },
  );

  test(
    'Malformed chunk replies never confirm a send or allocate a huge preview',
    () async {
      await expectLater(
        uploadChatFiles(
          [ChatFile('1.png', bytes, image: true)],
          null,
          (_, _) async => {'next': 0, 'total': bytes.length, 'complete': true},
          (_) {},
        ),
        throwsA(isA<String>()),
      );
      for (final overrides in [
        {'total': 4 * 1024 * 1024 + 1},
        {'mime': 'text/plain'},
        {'next': 0},
        {'data': '!!'},
      ]) {
        await expectLater(
          readChatImage(
            'A-1',
            imageId,
            (_, _) async => {
              'total': bytes.length,
              'next': bytes.length,
              'data': png,
              'mime': 'image/png',
              ...overrides,
            },
            (_) {},
            preview: true,
          ),
          throwsA(isA<String>()),
        );
      }
    },
  );

  testWidgets(
    'Paged history retries a preview, opens full resolution, hides it on revocation',
    (t) async {
      final peer = _Peer()..failRead = true;
      await _chat(t, peer);
      await _tap(t, find.text('Предыдущие сообщения'));
      expect(peer.requests('mediaRead').single, {
        'id': imageId,
        'task': 'A-1',
        'preview': true,
        'offset': 0,
      });
      expect(find.textContaining('notes.txt'), findsOneWidget);
      peer.failRead = false;
      await _tap(t, find.text('Загрузить изображение ещё раз'));
      await _tap(t, find.byType(Image));
      expect(find.byType(InteractiveViewer), findsOneWidget);
      expect(peer.requests('mediaRead').last, {
        'id': imageId,
        'task': 'A-1',
        'offset': 0,
      });
      peer.revoke();
      await t.pumpAndSettle();
      expect(find.byType(Image), findsNothing);
      expect(find.text('Доступ отозван на компьютере.'), findsOneWidget);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Attachment-only message in an active desktop chat uploads only on send and retains the draft on failure',
    (t) async {
      final peer = _Peer();
      peer.task.addAll({'state': 'active', 'control': false});
      await _chat(t, peer);
      expect(find.byTooltip('Остановить задачу'), findsNothing);
      await _tap(t, find.byTooltip('Прикрепить'));
      await _tap(t, find.text('Фото'));
      expect(find.byType(Image), findsOneWidget);
      await _tap(t, find.byTooltip('Убрать screen.png'));
      expect(find.byType(Image), findsNothing);
      await _tap(t, find.byTooltip('Прикрепить'));
      await _tap(t, find.text('Файлы'));
      expect(peer.requests('mediaUpload'), isEmpty);
      peer.failUpload = true;
      await _tap(t, find.byTooltip('В очередь'));
      expect(find.text('Сбой передачи'), findsOneWidget);
      expect(find.byTooltip('Убрать notes.md'), findsOneWidget);
      expect(peer.requests('send'), isEmpty);
      peer.failUpload = false;
      await t.pump(const Duration(seconds: 5));
      await t.pumpAndSettle();
      await _tap(t, find.byTooltip('В очередь'));
      final chunks = peer.requests('mediaUpload').skip(1);
      expect(chunks.map((p) => p['offset']), [0, 45 * 1024]);
      expect(chunks.last['task'], 'A-1');
      expect(chunks.first['upload'], chunks.last['upload']);
      expect(
        chunks.map((p) => jsonEncode(p).length).every((n) => n < 74000),
        isTrue,
      );
      expect(peer.requests('send').single, {
        'mode': 'auto',
        'task': 'A-1',
        'version': 'v1',
        'text': '',
        'access': 'project',
        'attachments': [chunks.last['upload']],
      });
      expect(find.byTooltip('Убрать notes.md'), findsNothing);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'No privileged send without explicit confirmation. Full resets after one turn',
    (t) async {
      final peer = _Peer();
      peer.folder.addAll({'fullAccess': true, 'busy': true});
      await _chat(t, peer, create: true);
      await _tap(t, find.byTooltip('Права · Рабочая папка'));
      await _tap(t, find.text('Полный доступ'));
      await t.enterText(find.byType(TextField), 'Действие');
      await t.pumpAndSettle();
      expect(find.byTooltip('Права · Полный доступ'), findsOneWidget);
      await _tap(t, find.byTooltip('В очередь'));
      await _tap(t, find.text('Отмена'));
      expect(peer.requests('send'), isEmpty);
      await _tap(t, find.byTooltip('В очередь'));
      await _tap(t, find.text('Разрешить один раз'));
      final send = peer.requests('send').single;
      expect(send['task'], isNull);
      expect(send['access'], 'full');
      expect(send['confirmFull'], isTrue);
      expect(find.byTooltip('Права · Рабочая папка'), findsOneWidget);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets(
    'Phone without full permission shows where to enable it. Compact keyboard still permits sending in read mode',
    (t) async {
      final peer = _Peer();
      await _chat(t, peer);
      await _tap(t, find.byTooltip('Права · Рабочая папка'));
      expect(find.textContaining('Полный доступ Codex'), findsOneWidget);
      await _tap(t, find.text('Только чтение'));
      await _tap(t, find.byTooltip('Прикрепить'));
      await _tap(t, find.text('Фото'));
      for (final (width, height, keyboard) in [
        (320.0, 568.0, 284.0),
        (667.0, 375.0, 210.0),
      ]) {
        t.view.physicalSize = Size(width, height);
        t.view.viewInsets = FakeViewPadding(bottom: keyboard);
        await t.pumpAndSettle();
        expect(t.takeException(), isNull);
        expect(find.byTooltip('Отправить').hitTestable(), findsOneWidget);
      }
      await _tap(t, find.byTooltip('Отправить'));
      expect(peer.requests('send').single['access'], 'read');
      expect(peer.requests('send').single.containsKey('confirmFull'), isFalse);
      await t.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('Revoking access stops a transfer before its next chunk', (
    t,
  ) async {
    final peer = _Peer()..blocked = Completer<Json>();
    await _chat(t, peer);
    await _tap(t, find.byTooltip('Прикрепить'));
    await _tap(t, find.text('Файлы'));
    await t.tap(find.byTooltip('Отправить'));
    await t.pump();
    expect(find.textContaining('Загружаю вложения'), findsOneWidget);
    peer.revoke();
    peer.blocked!.complete({
      'next': 45 * 1024,
      'total': 50000,
      'complete': false,
    });
    await t.pumpAndSettle();
    expect(peer.requests('mediaUpload'), hasLength(1));
    expect(peer.requests('send'), isEmpty);
    await t.pumpWidget(const SizedBox.shrink());
  });
}
