import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:html/dom.dart' as dom;
import 'package:html/parser.dart' as parser;
import 'package:webview_flutter/webview_flutter.dart';
import 'package:webview_flutter_android/webview_flutter_android.dart';
import 'package:webview_flutter_wkwebview/webview_flutter_wkwebview.dart';

import 'theme.dart';

// Build a fresh document. No request URLs or HTML supplied by the editor
// become the base URL, a navigation, or an executable WebView instruction.
const _policy =
    "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; "
    "img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; "
    "object-src 'none'; media-src 'none'; worker-src 'none'; "
    "base-uri 'none'; form-action 'none'";
final _elements =
    '''
a abbr address article aside b bdi bdo blockquote br button caption cite code
col colgroup data dd del details dfn div dl dt em fieldset figcaption figure
footer h1 h2 h3 h4 h5 h6 header hgroup hr i img input ins kbd label legend li
main mark menu meter nav ol optgroup option output p picture pre progress q
rp rt ruby s samp section select small span strong sub summary sup table tbody
td textarea tfoot th thead time tr u ul var wbr
svg g path circle ellipse line polyline polygon rect defs linearGradient
radialGradient stop clipPath mask text tspan
'''
        .trim()
        .split(RegExp(r'\s+'))
        .toSet();
final _attrs =
    '''
class id title lang dir role hidden style alt width height align valign
cellspacing cellpadding colspan rowspan scope span start reversed open
value checked selected placeholder disabled cols rows size multiple min max
viewBox preserveAspectRatio d points x y dx dy x1 y1 x2 y2 cx cy r rx ry
fill fill-opacity fill-rule stroke stroke-width stroke-linecap stroke-linejoin
stroke-dasharray stroke-dashoffset stroke-opacity opacity transform clip-path
clip-rule gradientUnits gradientTransform offset stop-color stop-opacity
text-anchor font-size font-weight
'''
        .trim()
        .split(RegExp(r'\s+'))
        .toSet();
const _void = {'br', 'col', 'hr', 'img', 'input', 'wbr'};
const _fields = {'button', 'input', 'select', 'textarea'};
const _drop = {
  'script',
  'noscript',
  'base',
  'meta',
  'link',
  'title',
  'object',
  'embed',
  'iframe',
  'frame',
  'frameset',
  'template',
  'video',
  'audio',
  'track',
  'source',
  'foreignObject',
  'math',
  'use',
  'image',
  'animate',
  'animateMotion',
  'animateTransform',
  'set',
};
final _inlineImage = RegExp(
  r'^data:image/(?:png|jpe?g|gif|webp|avif);base64,[a-z0-9+/]+=*$',
  caseSensitive: false,
);
final _inlineFont = RegExp(
  r'^data:font/(?:woff2?|ttf|otf);base64,[a-z0-9+/]+=*$',
  caseSensitive: false,
);
final _safeExtra = RegExp(r'^(?:aria|data)-[a-z0-9_-]+$');
final _cssEscape = RegExp(r'\\([a-fA-F0-9]{1,6})\s?');
final _imports = RegExp(r'@import\b[^;{}]*;?', caseSensitive: false);
final _urls = RegExp(r'url\s*\(([^()]*)\)', caseSensitive: false);
final _images = RegExp(
  r'(?:-webkit-)?image(?:-set)?\s*\([^)]*\)',
  caseSensitive: false,
);
final _comment = RegExp(r'/\*[\s\S]*?\*/');
final _fragment = RegExp(r'^#[a-zA-Z0-9_-]+$');

// Remove resource references from ordinary CSS before it reaches WebKit.
// The policy above also applies to nested or dynamically composed CSS values.
String _css(String source) {
  final clean = source.replaceAll(_comment, '').replaceAllMapped(_cssEscape, (
    m,
  ) {
    final code = int.parse(m[1]!, radix: 16);
    return code >= 65 && code <= 90 || code >= 97 && code <= 122
        ? String.fromCharCode(code)
        : m[0]!;
  });
  return clean
      .replaceAll(_imports, '')
      .replaceAllMapped(_urls, (m) {
        var value = m[1]!.trim();
        if (value.length > 1 &&
            (value.startsWith('"') || value.startsWith("'")) &&
            value.endsWith(value[0])) {
          value = value.substring(1, value.length - 1);
        }
        return _inlineImage.hasMatch(value) ||
                _inlineFont.hasMatch(value) ||
                _fragment.hasMatch(value)
            ? 'url("$value")'
            : 'none';
      })
      .replaceAll(_images, 'none')
      .replaceAll('</', r'<\/');
}

void _attributes(StringBuffer out, dom.Element? element) {
  if (element == null) return;
  final tag = element.localName;
  for (final entry in element.attributes.entries) {
    final name = entry.key;
    if (name is! String) continue;
    if (tag == 'html' && name == 'style') continue;
    var value = entry.value;
    if (name == 'type' && tag == 'input') {
      if (!const {
        'text',
        'number',
        'checkbox',
        'radio',
        'range',
        'hidden',
        'password',
        'search',
        'email',
        'button',
        'submit',
      }.contains(value.toLowerCase())) {
        continue;
      }
    } else if (name == 'src' && tag == 'img') {
      if (!_inlineImage.hasMatch(value)) continue;
    } else if (!_attrs.contains(name) && !_safeExtra.hasMatch(name)) {
      continue;
    }
    if (name == 'value' &&
        tag == 'input' &&
        element.attributes['type']?.toLowerCase() == 'password') {
      continue;
    }
    if (const {
      'style',
      'stroke',
      'fill',
      'clip-path',
      'stop-color',
    }.contains(name)) {
      value = _css(value);
    }
    final escaped = htmlEscape.convert(value);
    out.write(' $name="$escaped"');
  }
  if (_fields.contains(tag) && !element.attributes.containsKey('disabled')) {
    out.write(' disabled');
  }
}

void _render(StringBuffer out, dom.Node node, int depth) {
  if (depth > 128) return;
  if (node is dom.Text) {
    out.write(const HtmlEscape(HtmlEscapeMode.element).convert(node.data));
    return;
  }
  if (node is! dom.Element || _drop.contains(node.localName)) return;
  if (node.localName == 'style') {
    final media = htmlEscape.convert(node.attributes['media'] ?? 'all');
    final css = _css(node.text);
    out.write('<style media="$media">$css</style>');
    return;
  }
  // Unknown custom elements and forms keep their layout and text only.
  final tag = _elements.contains(node.localName) ? node.localName! : 'div';
  out.write('<$tag');
  _attributes(out, node);
  out.write('>');
  if (_void.contains(tag)) return;
  for (final child in node.nodes) {
    _render(out, child, depth + 1);
  }
  out.write('</$tag>');
}

@visibleForTesting
String previewDocument(String html, {bool desktop = false, double? scale}) {
  final source = parser.parse(html);
  final width = desktop ? '1280' : 'device-width';
  final zoom = scale?.clamp(.1, 5.0) ?? (desktop ? null : 1.0);
  final initial = zoom == null ? '' : ', initial-scale=$zoom';
  final out = StringBuffer('<!DOCTYPE html><html');
  _attributes(out, source.documentElement);
  out.write(
    '''><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="$_policy">
<meta http-equiv="x-dns-prefetch-control" content="off">
<meta name="referrer" content="no-referrer">
<meta name="format-detection" content="telephone=no">
<meta name="viewport" content="width=$width$initial, minimum-scale=0.1, maximum-scale=5, user-scalable=yes">''',
  );
  // The policy must precede all CSS, including styles on the root element.
  final rootStyle = source.documentElement?.attributes['style'];
  if (rootStyle != null) {
    out.write('<style>html{${_css(rootStyle)}}</style>');
  }
  for (final style
      in source.head?.children.where((e) => e.localName == 'style') ??
          <dom.Element>[]) {
    _render(out, style, 0);
  }
  out.write('</head><body');
  _attributes(out, source.body);
  out.write('>');
  for (final child in source.body?.nodes ?? <dom.Node>[]) {
    _render(out, child, 0);
  }
  out.write('</body></html>');
  return out.toString();
}

// WKWebView asks the delegate about the initial loadHTMLString navigation.
// Android can omit this callback entirely. No subsequent navigation is needed.
@visibleForTesting
class PreviewNavigation {
  bool _pending = true;
  NavigationDecision decide(NavigationRequest request) {
    if (_pending &&
        request.isMainFrame &&
        (request.url == 'about:blank' || request.url.isEmpty)) {
      _pending = false;
      return NavigationDecision.navigate;
    }
    return NavigationDecision.prevent;
  }

  void finish() => _pending = false;
}

class HtmlPreview extends StatefulWidget {
  const HtmlPreview({super.key, required this.html});
  final String html;

  @override
  State<HtmlPreview> createState() => _HtmlPreviewState();
}

class _HtmlPreviewState extends State<HtmlPreview> {
  bool desktop = false;
  double? scale;
  int revision = 0;

  @override
  void didUpdateWidget(HtmlPreview oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.html != oldWidget.html) revision++;
  }

  void _view(bool wide, [double? zoom]) {
    setState(() {
      desktop = wide;
      scale = zoom;
      revision++;
    });
  }

  @override
  Widget build(BuildContext context) {
    return ColoredBox(
      color: Hn.paper,
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: Hn.sm, vertical: 4),
            child: Row(
              children: [
                Expanded(
                  child: Align(
                    alignment: Alignment.centerLeft,
                    child: FittedBox(
                      fit: BoxFit.scaleDown,
                      child: SegmentedButton<bool>(
                        segments: const [
                          ButtonSegment(
                            value: false,
                            icon: Icon(Icons.phone_iphone_outlined),
                            label: Text('Телефон'),
                          ),
                          ButtonSegment(
                            value: true,
                            icon: Icon(Icons.desktop_windows_outlined),
                            label: Text('1280 px'),
                          ),
                        ],
                        showSelectedIcon: false,
                        selected: {desktop},
                        onSelectionChanged: (v) => _view(v.first),
                        style: SegmentedButton.styleFrom(
                          foregroundColor: Hn.muted,
                          selectedForegroundColor: Hn.green,
                          selectedBackgroundColor: Hn.wash,
                          textStyle: Hn.row,
                          side: const BorderSide(color: Hn.line),
                          padding: const EdgeInsets.symmetric(
                            horizontal: Hn.sm,
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
                PopupMenuButton<int>(
                  tooltip: 'Масштаб',
                  icon: const Icon(Icons.zoom_in_outlined),
                  onSelected: (percent) =>
                      _view(desktop, percent == 0 ? null : percent / 100),
                  itemBuilder: (_) => [
                    const PopupMenuItem(
                      value: 0,
                      child: Text('Вписать по ширине'),
                    ),
                    for (final value in [50, 75, 100, 125, 150, 200])
                      PopupMenuItem(value: value, child: Text('$value%')),
                  ],
                ),
              ],
            ),
          ),
          const Divider(),
          Expanded(
            child: _Page(
              key: ValueKey(revision),
              html: widget.html,
              desktop: desktop,
              scale: scale,
            ),
          ),
        ],
      ),
    );
  }
}

class _Page extends StatefulWidget {
  const _Page({
    super.key,
    required this.html,
    required this.desktop,
    required this.scale,
  });
  final String html;
  final bool desktop;
  final double? scale;
  @override
  State<_Page> createState() => _PageState();
}

class _PageState extends State<_Page> {
  WebViewController? controller;
  bool loading = true, failed = false;

  @override
  void initState() {
    super.initState();
    if (WebViewPlatform.instance != null) unawaited(_open());
  }

  Future<void> _open() async {
    try {
      final policy = PreviewNavigation();
      final browser = WebViewController(
        onPermissionRequest: (request) => unawaited(request.deny()),
      );
      await browser.setJavaScriptMode(JavaScriptMode.disabled);
      final platform = browser.platform;
      if (platform is AndroidWebViewController) {
        await platform.setAllowFileAccess(false);
        await platform.setAllowContentAccess(false);
        await platform.setGeolocationEnabled(false);
        await platform.setUseWideViewPort(true);
      }
      if (platform is WebKitWebViewController) {
        await platform.setAllowsLinkPreview(false);
        await platform.setAllowsBackForwardNavigationGestures(false);
      }
      await browser.enableZoom(true);
      await browser.setNavigationDelegate(
        NavigationDelegate(
          onNavigationRequest: policy.decide,
          onPageFinished: (_) {
            policy.finish();
            if (mounted) setState(() => loading = false);
          },
          onWebResourceError: (error) {
            if (mounted && error.isForMainFrame == true) {
              setState(() => failed = true);
            }
          },
        ),
      );
      if (!mounted) return;
      final data = previewDocument(
        widget.html,
        desktop: widget.desktop,
        scale: widget.scale,
      );
      setState(() => controller = browser);
      await browser.loadHtmlString(data, baseUrl: 'about:blank');
    } catch (_) {
      if (mounted) setState(() => failed = true);
    }
  }

  @override
  Widget build(BuildContext context) {
    if (WebViewPlatform.instance == null || failed) {
      return const Center(
        child: Padding(
          padding: EdgeInsets.all(Hn.lg),
          child: Text(
            'Предпросмотр недоступен. Открой код страницы в редакторе.',
            textAlign: TextAlign.center,
            style: Hn.note,
          ),
        ),
      );
    }
    return Stack(
      fit: StackFit.expand,
      children: [
        if (controller != null) WebViewWidget(controller: controller!),
        if (loading)
          const Align(
            alignment: Alignment.topCenter,
            child: LinearProgressIndicator(minHeight: 2),
          ),
      ],
    );
  }
}
