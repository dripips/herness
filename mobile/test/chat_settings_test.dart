import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/chat_settings.dart';

void main() {
  testWidgets('Direct model, effort, quota and on-demand task context', (
    tester,
  ) async {
    tester.view.physicalSize = const Size(375, 812);
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.resetPhysicalSize);
    addTearDown(tester.view.resetDevicePixelRatio);
    final settings = ChatSettings();
    int requests = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: RunSettingsButton(
            settings: settings,
            compact: false,
            data: const {
              'models': [
                {
                  'id': 'first',
                  'name': 'Model A',
                  'depths': ['low'],
                  'effort': 'low',
                },
                {
                  'id': 'second',
                  'name': 'Model B',
                  'depths': ['low', 'high'],
                  'effort': 'low',
                },
              ],
              'selected': 'first',
              'effort': 'low',
              'limits': [
                {'minutes': 10080, 'left': 30, 'reset': 11000000},
              ],
            },
            info: () async {
              requests++;
              return {
                'memory': true,
                'graph': '42 узл.',
                'skills': ['testing'],
                'log': [
                  {'text': 'Готово', 'time': '12:40'},
                ],
                'runs': [
                  {
                    'role': 'Анализ',
                    'model': 'Model B',
                    'at': 1100000,
                    'state': 'done',
                    'files': 1,
                    'count': 4,
                    'errors': 0,
                  },
                ],
              };
            },
          ),
        ),
      ),
    );
    Future<void> tap(String text) async {
      final finder = find.text(text).last;
      await tester.ensureVisible(finder);
      await tester.pumpAndSettle();
      await tester.tap(finder);
      await tester.pumpAndSettle();
    }

    await tap('Авто');
    expect(find.text('30%'), findsOneWidget);
    expect(requests, 0);
    await tap('Codex напрямую');
    await tap('Model A');
    await tap('Model B');
    await tap('Низкая');
    await tap('Высокая');
    await tap('Контекст и история агентов');
    expect(requests, 1);
    expect(find.text('Graphify · 42 узл.'), findsOneWidget);
    expect(find.textContaining('Действий 4'), findsOneWidget);
    await tap('Выбрать');
    expect(settings.params, {
      'choice': {'id': 'second', 'effort': 'high'},
    });
    await tap('Codex напрямую');
    await tap('С ревью');
    await tap('Выбрать');
    expect(settings.params, isEmpty);
    expect(settings.mode, 'deep');
    expect(tester.takeException(), isNull);
  });
}
