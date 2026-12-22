import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:herness_mobile/html_preview.dart';
import 'package:herness_mobile/theme.dart';
import 'package:html/parser.dart' as parser;
import 'package:webview_flutter/webview_flutter.dart';

void main() {
  test('preserves responsive inline styles, text, SVG and embedded images', () {
    const source = '''
<html lang="ru" style="--gap:12px">
<head><meta name="viewport" content="user-scalable=no">
<style media="screen">
@media (min-width:800px){.grid{display:grid;gap:var(--gap)}}
</style></head>
<body class="dark">
<section class="grid"><strong title="a&quot;b">Кот &amp; пёс</strong>
<img src="data:image/png;base64,AAAA">
<svg viewBox="0 0 10 10"><defs><linearGradient id="g"></linearGradient></defs>
<path fill="url(#g)" d="M1 1L4 5"/></svg>
<p style="color:green" data-state="selected">Карточка</p>
</section></body></html>''';
    final output = previewDocument(source);
    final document = parser.parse(output);
    expect(document.documentElement!.attributes['lang'], 'ru');
    expect(document.body!.classes, contains('dark'));
    expect(
      output.indexOf('Content-Security-Policy'),
      lessThan(output.indexOf('--gap')),
    );
    expect(
      document.querySelector('style[media=screen]')!.text,
      contains('@media (min-width:800px){.grid{display:grid;gap:var(--gap)}}'),
    );
    final strong = document.querySelector('.grid strong')!;
    expect(strong.text, 'Кот & пёс');
    expect(strong.attributes['title'], 'a"b');
    expect(
      document.querySelector('p[data-state=selected]')!.attributes['style'],
      'color:green',
    );
    expect(
      document.querySelector('img')!.attributes['src'],
      'data:image/png;base64,AAAA',
    );
    expect(document.querySelector('svg')!.attributes['viewBox'], '0 0 10 10');
    expect(document.querySelector('path')!.attributes['fill'], 'url("#g")');
    final viewport = document.querySelectorAll('meta[name=viewport]').single;
    expect(
      viewport.attributes['content'],
      contains('width=device-width, initial-scale=1.0'),
    );
    expect(viewport.attributes['content'], contains('user-scalable=yes'));
    final wide = previewDocument(source, desktop: true);
    expect(wide, contains('width=1280'));
    expect(wide, isNot(contains('initial-scale')));
    expect(
      previewDocument(source, desktop: true, scale: 0.75),
      contains('width=1280, initial-scale=0.75'),
    );
  });

  test('drops navigation, active elements, external resources and unsafe form controls', () {
    final output = previewDocument(r'''
<meta http-equiv="refresh" content="0;url=https://outside.invalid">
<meta http-equiv="Content-Security-Policy" content="default-src *">
<base href="file:///"><link rel="preconnect" href="https://outside.invalid">
<script>location.href="https://outside.invalid"</script>
<body onload="launch()">
<a target="_blank" href="intent://outside.invalid" ping="https://outside.invalid">Ссылка</a>
<a href="mailto:test@outside.invalid">Почта</a><a href="javascript:launch()">JS</a>
<object data="file:///example"></object><iframe srcdoc="<img src='https://outside.invalid'>"></iframe>
<form action="https://outside.invalid">
<input type="file"><input type=password value="hidden-private">
<button onclick="launch()" formaction="https://outside.invalid">Отправить</button>
</form>
<svg><foreignObject><p>hidden-node</p></foreignObject><use href="file:///test"/></svg>
<img src="content://outside.invalid" srcset="https://outside.invalid" onerror="launch()">
<img src="data:image/svg+xml;base64,AAAA">
<img src="file:///test">
''');
    final doc = parser.parse(output);
    final policy = doc
        .querySelectorAll('meta[http-equiv="Content-Security-Policy"]')
        .single
        .attributes['content']!;
    for (final directive in [
      'default-src',
      'script-src',
      'connect-src',
      'frame-src',
      'object-src',
      'base-uri',
      'form-action',
    ]) {
      expect(policy, contains("$directive 'none'"));
    }
    expect(
      doc.querySelectorAll(
        'iframe, script, object, base, link, form, [href], [src], [srcset], [ping], [onclick], [onload], [onerror], [type=file], [formaction]',
      ),
      isEmpty,
    );
    expect(doc.querySelectorAll('input[disabled]'), hasLength(2));
    expect(doc.querySelector('button[disabled]')!.text, 'Отправить');
    expect(doc.querySelector('a')!.text, 'Ссылка');
    for (final needle in [
      'hidden-private',
      'hidden-node',
      'outside.invalid',
      'file:',
      'refresh',
      'launch()',
    ]) {
      expect(output, isNot(contains(needle)));
    }
  });

  test(
    'removes CSS resource references before applying the restrictive CSP',
    () {
      final output = previewDocument(r'''
<style>
@import "https://outside.invalid/a.css";
@import url(//outside.invalid/b.css);
h1{color:teal;background:url("file:///example")}
div{background:u\72l(https://outside.invalid/photo)}
a{background-image:-webkit-image-set("https://outside.invalid/icon" 1x)}
span{background-image:url('data:image/png;base64,AAAA')}
</style>
<h1 style="border-image:url(//outside.invalid)">Заголовок</h1>
''');
      expect(output, contains('color:teal'));
      expect(output, contains('data:image/png;base64,AAAA'));
      expect(output, isNot(contains('outside.invalid')));
      expect(output, isNot(contains('file:')));
      expect(output, isNot(contains('@import')));
    },
  );

  test('only permits the initial local WebKit main frame', () {
    NavigationRequest request(String url, {bool main = true}) =>
        NavigationRequest(url: url, isMainFrame: main);
    for (final initial in ['about:blank', '']) {
      final guard = PreviewNavigation();
      expect(
        guard.decide(request(initial, main: false)),
        NavigationDecision.prevent,
      );
      for (final url in [
        'https://outside.invalid',
        'data:text/html,test',
        'intent://test',
        'file:///test',
        'about:blank#jump',
      ]) {
        expect(guard.decide(request(url)), NavigationDecision.prevent);
      }
      expect(guard.decide(request(initial)), NavigationDecision.navigate);
      expect(guard.decide(request(initial)), NavigationDecision.prevent);
    }
    final android = PreviewNavigation()..finish();
    expect(android.decide(request('about:blank')), NavigationDecision.prevent);
  });

  testWidgets(
    'small phone can switch width and zoom even without a native WebView',
    (tester) async {
      tester.view.physicalSize = const Size(320, 640);
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.resetPhysicalSize);
      addTearDown(tester.view.resetDevicePixelRatio);
      const html = '<h1>WORK-002</h1>';
      await tester.pumpWidget(
        MaterialApp(
          theme: Hn.theme(),
          home: const Scaffold(body: HtmlPreview(html: html)),
        ),
      );
      await tester.pumpAndSettle();
      expect(tester.widget<HtmlPreview>(find.byType(HtmlPreview)).html, html);
      expect(find.textContaining('Предпросмотр недоступен'), findsOneWidget);
      await tester.tap(find.text('1280 px'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<SegmentedButton<bool>>(find.byType(SegmentedButton<bool>))
            .selected,
        {true},
      );
      await tester.tap(find.byTooltip('Масштаб'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('75%'));
      await tester.pumpAndSettle();
      await tester.tap(find.text('Телефон'));
      await tester.pumpAndSettle();
      expect(
        tester
            .widget<SegmentedButton<bool>>(find.byType(SegmentedButton<bool>))
            .selected,
        {false},
      );
      expect(tester.takeException(), isNull);
    },
  );
}
