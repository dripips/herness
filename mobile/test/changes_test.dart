import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/changes.dart';

const sha = '0123456789abcdef0123456789abcdef01234567';

class _Bridge {
  final actions = <String>[];
  final merges = <Map<String, dynamic>>[];
  bool failMerge = false;
  Future<Map<String, dynamic>> call(
    String action,
    Map<String, dynamic> params,
  ) async {
    actions.add(action);
    switch (action) {
      case 'repos':
        return {
          'repos': ['.', 'web/orders'],
        };
      case 'files':
        final branch = params['branchMode'] == true;
        return {
          'branch': 'fix/tax',
          'sha': sha,
          'base': 'origin/stable',
          'hidden': true,
          'files': [
            {
              'path': branch ? 'src/fee.dart' : 'src/tax.dart',
              'scope': branch ? 'branch' : 'staged',
              'status': 'M',
            },
          ],
        };
      case 'pulls':
        return {
          'kind': 'MR',
          'origin': 'gitlab.example.test/acme/web/orders',
          'projectId': 7,
          'items': [
            {
              'number': 53,
              'title': 'Исправление расчёта',
              'target': 'stable',
              'draft': false,
              'sha': sha,
              'approval': 'once',
            },
            {
              'number': 54,
              'title': 'Другая ветка',
              'target': 'next',
              'draft': true,
              'sha': sha,
            },
          ],
        };
      case 'diff':
        expect(params, {
          'repo': 'web/orders',
          'branch': 'fix/tax',
          'sha': sha,
          'path': 'src/fee.dart',
          'scope': 'branch',
        });
        return {'diff': '@@ -1 +1 @@\n-previous\n+updated', 'truncated': true};
      case 'merge':
        merges.add(params);
        if (failMerge) throw Exception('Ревизия изменилась');
        return {'merged': true};
      default:
        throw StateError('Unexpected operation');
    }
  }
}

Future<void> tapText(WidgetTester tester, String label) async {
  final target = find.text(label).last;
  await tester.ensureVisible(target);
  await tester.pumpAndSettle();
  await tester.tap(target);
  await tester.pumpAndSettle();
}

void main() {
  testWidgets(
    'Reads nested repository changes and branch diff without contacting the forge',
    (tester) async {
      final bridge = _Bridge();
      await tester.pumpWidget(
        MaterialApp(home: ChangesPage(call: bridge.call, canMerge: false)),
      );
      await tester.pumpAndSettle();
      expect(bridge.actions, ['repos', 'files']);
      await tapText(tester, 'Корень проекта');
      await tapText(tester, 'web/orders');
      await tapText(tester, 'От origin/stable');
      await tapText(tester, 'src/fee.dart');
      expect(find.text('+updated'), findsOneWidget);
      expect(find.text('-previous'), findsOneWidget);
      expect(find.textContaining('Показана часть'), findsOneWidget);
      expect(bridge.actions, ['repos', 'files', 'files', 'files', 'diff']);
      await tester.pageBack();
      await tester.pumpAndSettle();
      await tapText(tester, 'Проверить MR / PR');
      expect(find.textContaining('MR !53'), findsOneWidget);
      expect(find.text('Слить…'), findsNothing);
    },
  );
  testWidgets(
    'Requires explicit confirmation for the displayed target, project, revision and one-use approval',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(355, 680);
      addTearDown(tester.view.reset);
      final bridge = _Bridge();
      await tester.pumpWidget(
        MaterialApp(home: ChangesPage(call: bridge.call, canMerge: true)),
      );
      await tester.pumpAndSettle();
      await tapText(tester, 'Проверить MR / PR');
      expect(find.text('Слить…'), findsOneWidget);
      await tapText(tester, 'Слить…');
      expect(find.text(sha), findsOneWidget);
      expect(
        tester
            .widget<FilledButton>(
              find.widgetWithText(FilledButton, 'Подтвердить слияние'),
            )
            .onPressed,
        isNull,
      );
      await tapText(tester, 'Отмена');
      expect(bridge.merges, isEmpty);
      await tapText(tester, 'Слить…');
      await tapText(tester, 'Подтверждаю слияние в stable на сервере');
      await tapText(tester, 'Подтвердить слияние');
      expect(bridge.merges.single, {
        'repo': '.',
        'origin': 'gitlab.example.test/acme/web/orders',
        'projectId': 7,
        'kind': 'MR',
        'number': 53,
        'branch': 'fix/tax',
        'target': 'stable',
        'sha': sha,
        'approval': 'once',
        'confirmed': true,
      });
      expect(find.text('MR !53 слит в stable.'), findsOneWidget);
      expect(find.text('Слить…'), findsNothing);
      bridge.failMerge = true;
      await tapText(tester, 'Проверить MR / PR');
      await tapText(tester, 'Слить…');
      await tapText(tester, 'Подтверждаю слияние в stable на сервере');
      await tapText(tester, 'Подтвердить слияние');
      expect(find.text('Ревизия изменилась'), findsOneWidget);
      expect(find.text('Слить…'), findsNothing);
      expect(bridge.merges.length, 2);
    },
  );
}
