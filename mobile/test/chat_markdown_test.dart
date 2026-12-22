import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/chat_markdown.dart';
import 'package:herness_mobile/theme.dart';

Future<void> _show(WidgetTester t, String text, List<String> opened) async {
  await t.pumpWidget(
    MaterialApp(
      theme: Hn.theme(),
      home: Scaffold(
        body: SingleChildScrollView(
          child: SizedBox(
            width: 236,
            child: ChatMarkdown(text: text, onProjectFile: opened.add),
          ),
        ),
      ),
    ),
  );
  await t.pumpAndSettle();
  expect(t.takeException(), isNull);
}

Iterable<TextSpan> _links(WidgetTester t) sync* {
  final spans = <TextSpan>[];
  for (final element in t.widgetList<RichText>(find.byType(RichText))) {
    element.text.visitChildren((child) {
      if (child is TextSpan && child.recognizer != null) spans.add(child);
      return true;
    });
  }
  yield* spans;
}

void main() {
  testWidgets(
    'Plain responses keep their selectable text and update to styled Markdown',
    (t) async {
      final opened = <String>[];
      await _show(t, 'Начало ответа', opened);
      expect(
        t.widget<SelectableText>(find.byType(SelectableText)).data,
        'Начало ответа',
      );
      await _show(t, '''
## Итоги

- **Вёрстка** и *типографика*
- Файл: `index.html`

> Только локальный пример.

| Файл | Статус |
| --- | --- |
| [Стили](site/ui.css) | OK |

```html
<div>Страница</div>
```
''', opened);
      expect(find.byType(SelectionArea), findsOneWidget);
      expect(find.text('Итоги', findRichText: true), findsOneWidget);
      expect(
        find.text('Вёрстка и типографика', findRichText: true),
        findsOneWidget,
      );
      expect(find.text('<div>Страница</div>'), findsOneWidget);
      expect(find.byType(Table), findsOneWidget);
      expect(opened, isEmpty);
      await t.tap(find.text('Стили', findRichText: true));
      expect(opened, ['site/ui.css']);
    },
  );

  testWidgets(
    'Redacted project prefix and spaces work both inline and in the HTML card',
    (t) async {
      final opened = <String>[];
      const path = 'отчёты/новые варианты/страница 1.html';
      await _show(t, '[Варианты](<[проект]/$path>)', opened);
      expect(opened, isEmpty);
      expect(_links(t).single.text, 'Варианты');
      expect(find.text(path), findsOneWidget);
      await t.tap(find.text('Варианты', findRichText: true));
      expect(opened, [path]);
      await t.tap(find.text('Открыть HTML'));
      expect(opened, [path, path]);
    },
  );

  testWidgets(
    'Relative, escaped and nonstandard space destinations normalize once and share one preview',
    (t) async {
      final opened = <String>[];
      await _show(
        t,
        '[Первый](./local/page%20A.htm) или [Второй](local/page A.htm)',
        opened,
      );
      expect(_links(t).map((s) => s.text), ['Первый', 'Второй']);
      expect(find.text('Открыть HTML'), findsOneWidget);
      await t.tap(find.text('Открыть HTML'));
      expect(opened, ['local/page A.htm']);
      final next = <String>[];
      await _show(t, '[Исходник](lib/settings.dart)', next);
      expect(find.text('Открыть HTML'), findsNothing);
      await t.tap(find.text('Исходник', findRichText: true));
      expect(next, ['lib/settings.dart']);
      expect(opened, hasLength(1));
    },
  );

  testWidgets(
    'No resource loads or file actions from remote URLs, unsafe paths and literals',
    (t) async {
      final opened = <String>[];
      for (final href in [
        '/tmp/demo.html',
        '//example.test/a.html',
        r'C:\folder\index.html',
        r'\\share\index.html',
        '~/demo.html',
        './../demo.html',
        'docs/../other.html',
        '[проект]/../private.html',
        '[проект]//etc/page.html',
        'file:///a.html',
        'https://example.test/a.html',
        'data:text/html,Hello',
        'javascript:void(0)',
        '%2e%2e/bad.html',
        '%252e%252e/hidden.html',
        '%2Fetc/a.html',
        'a%5Cb.html',
        'prefix%3Apage.html',
        'a%00b.html',
        'a%0db.html',
        'a%09b.html',
        'a%FF.html',
        'a%ZZ.html',
        'a%E2%80%AEb.html',
        'a.html#data',
        'a.html?query',
        'a//b.html',
        'folder%20/b.html',
      ]) {
        await _show(t, '[Недоступно](<$href>)', opened);
        expect(_links(t), isEmpty, reason: href);
        expect(find.text('Открыть HTML'), findsNothing, reason: href);
      }
      await _show(t, '''
![Пример](https://example.test/preview.png)
<img src="https://example.test/preview.png">

`[Текст](<[проект]/demo.html>)`

```md
[Литерал](отчёт со ссылкой.html)
```
''', opened);
      expect(find.byType(Image), findsNothing);
      expect(_links(t), isEmpty);
      expect(find.text('Открыть HTML'), findsNothing);
      expect(opened, isEmpty);
    },
  );
}
