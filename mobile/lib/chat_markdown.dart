import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:markdown/markdown.dart' as md;

import 'theme.dart';

/// Render text natively. Opening a file is the only supported action. The
/// caller checks project permissions again when it receives a relative path.
class ChatMarkdown extends StatefulWidget {
  const ChatMarkdown({
    super.key,
    required this.text,
    required this.onProjectFile,
  });

  final String text;
  final ValueChanged<String> onProjectFile;

  @override
  State<ChatMarkdown> createState() => _ChatMarkdownState();
}

// Markdown already handles <path with spaces> and %20. Some agent replies
// omit the angle brackets. Recognize this form during inline parsing so a
// fenced code sample or an inline literal can never become an action.
class _SpacedLink extends md.InlineSyntax {
  _SpacedLink()
    : super(
        r'''\[([^\[\]\r\n]+)\]\(([^ \t()<>"'\r\n]+ [^()<>"'\r\n]+)\)''',
        startCharacter: 91,
      );

  @override
  bool onMatch(md.InlineParser parser, Match match) {
    parser.addNode(md.Element.text('a', match[1]!, {'href': match[2]!}));
    return true;
  }
}

final _reserved = RegExp(
  r'[%\\:?"<>*#|\x00-\x1f\x7f-\x9f\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff\ufffd]',
);

String? _projectPath(String encoded) {
  // Reject encoded separators and residual escapes instead of treating a
  // second decode or path normalization as a second chance at validation.
  if (encoded.isEmpty ||
      RegExp(r'%(2f|5c)', caseSensitive: false).hasMatch(encoded)) {
    return null;
  }
  String path;
  try {
    path = Uri.decodeComponent(encoded);
  } on FormatException {
    return null;
  } on ArgumentError {
    return null;
  }
  const prefix = '[проект]/';
  if (path.startsWith(prefix)) path = path.substring(prefix.length);
  if (path.startsWith('./')) path = path.substring(2);
  if (path.length > 2048 || path.startsWith('~') || _reserved.hasMatch(path)) {
    return null;
  }
  final segments = path.split('/');
  if (segments.length > 64 ||
      segments.any(
        (name) =>
            name.isEmpty ||
            name.length > 255 ||
            name.trim() != name ||
            name.endsWith('.'),
      )) {
    return null;
  }
  return path;
}

class _ChatMarkdownState extends State<ChatMarkdown> {
  final _links = <String, TapGestureRecognizer>{};
  late Widget _body = _render();

  void _clearLinks() {
    for (final tap in _links.values) {
      tap.dispose();
    }
    _links.clear();
  }

  @override
  void didUpdateWidget(ChatMarkdown oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.text != oldWidget.text) {
      _clearLinks();
      _body = _render();
    }
  }

  @override
  void dispose() {
    _clearLinks();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => _body;

  Widget _render() {
    final nodes = md.Document(
      extensionSet: md.ExtensionSet.gitHubFlavored,
      encodeHtml: false,
      inlineSyntaxes: [_SpacedLink()],
    ).parse(widget.text);
    if (nodes.isEmpty) return SelectableText(widget.text, style: Hn.body);
    final first = nodes.first;
    if (nodes.length == 1 &&
        first is md.Element &&
        first.tag == 'p' &&
        first.children!.every((node) => node is md.Text)) {
      return SelectableText(first.textContent, style: Hn.body);
    }
    final content = _blocks(nodes);
    return SelectionArea(
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        spacing: Hn.sm,
        children: [
          content,
          for (final path in _links.keys)
            if (RegExp(r'\.html?$', caseSensitive: false).hasMatch(path))
              _htmlAction(path),
        ],
      ),
    );
  }

  Widget _htmlAction(String path) => Material(
    color: Hn.wash,
    borderRadius: Hn.radius,
    child: InkWell(
      borderRadius: Hn.radius,
      onTap: () => widget.onProjectFile(path),
      child: Padding(
        padding: const EdgeInsets.all(Hn.sm),
        child: Row(
          children: [
            const Icon(Icons.web_outlined, color: Hn.green),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    'Открыть HTML',
                    style: Hn.button.copyWith(color: Hn.green),
                  ),
                  const SizedBox(height: 3),
                  Text(
                    path,
                    style: Hn.label,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                  ),
                ],
              ),
            ),
            const Icon(Icons.chevron_right, color: Hn.green, size: 18),
          ],
        ),
      ),
    ),
  );

  // Tight lists in the Markdown AST can mix inline spans and nested blocks.
  Widget _blocks(List<md.Node> nodes) {
    final children = <Widget>[];
    final line = <md.Node>[];
    void flush() {
      if (line.isEmpty) return;
      children.add(_paragraph(line));
      line.clear();
    }

    for (final node in nodes) {
      if (node is md.Element &&
          const {
            'p',
            'h1',
            'h2',
            'h3',
            'h4',
            'h5',
            'h6',
            'pre',
            'blockquote',
            'ul',
            'ol',
            'hr',
            'table',
          }.contains(node.tag)) {
        flush();
        children.add(_block(node));
      } else {
        line.add(node);
      }
    }
    flush();
    if (children.length == 1) return children.single;
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      spacing: Hn.xs,
      children: children,
    );
  }

  Widget _block(md.Element element) {
    final children = element.children ?? const <md.Node>[];
    switch (element.tag) {
      case 'hr':
        return const Divider();
      case 'blockquote':
        return Container(
          padding: const EdgeInsets.only(left: Hn.sm),
          decoration: const BoxDecoration(
            border: Border(left: BorderSide(width: 3, color: Hn.green)),
          ),
          child: _blocks(children),
        );
      case 'pre':
        return Container(
          width: double.infinity,
          decoration: const BoxDecoration(
            borderRadius: Hn.radius,
            color: Hn.fill,
          ),
          padding: const EdgeInsets.all(Hn.sm),
          child: SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            child: Text(
              element.textContent.replaceFirst(RegExp(r'\n$'), ''),
              style: _code,
            ),
          ),
        );
      case 'ul':
      case 'ol':
        final start = int.tryParse(element.attributes['start'] ?? '') ?? 1;
        return Column(
          spacing: 6,
          children: [
            for (final (index, item)
                in children.whereType<md.Element>().indexed)
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    element.tag == 'ul' ? '•' : '${start + index}.',
                    style: Hn.body.copyWith(color: Hn.green),
                  ),
                  const SizedBox(width: Hn.xs),
                  Expanded(child: _blocks(item.children ?? const [])),
                ],
              ),
          ],
        );
      case 'table':
        return SingleChildScrollView(
          scrollDirection: Axis.horizontal,
          child: Table(
            defaultColumnWidth: const IntrinsicColumnWidth(),
            border: TableBorder.all(color: Hn.line),
            children: [
              for (final group in children.whereType<md.Element>())
                for (final row in group.children!.whereType<md.Element>())
                  TableRow(
                    decoration: group.tag == 'thead'
                        ? const BoxDecoration(color: Hn.fill)
                        : null,
                    children: [
                      for (final cell in row.children!.whereType<md.Element>())
                        Container(
                          constraints: const BoxConstraints(maxWidth: 220),
                          padding: const EdgeInsets.all(8),
                          child: _paragraph(
                            cell.children ?? const [],
                            cell.tag == 'th' ? Hn.row : Hn.body,
                          ),
                        ),
                    ],
                  ),
            ],
          ),
        );
      default:
        return _paragraph(children, switch (element.tag) {
          'p' => Hn.body,
          'h1' => Hn.title,
          'h2' => Hn.subtitle,
          _ => Hn.row,
        });
    }
  }

  static const _code = TextStyle(
    fontFamily: 'monospace',
    fontSize: 14,
    height: 1.45,
    color: Hn.ink,
  );

  Widget _paragraph(List<md.Node> nodes, [TextStyle style = Hn.body]) =>
      Text.rich(
        TextSpan(children: [for (final node in nodes) _span(node)]),
        style: style,
      );

  TextSpan _span(md.Node node) {
    if (node is! md.Element) return TextSpan(text: node.textContent);
    switch (node.tag) {
      case 'br':
        return const TextSpan(text: '\n');
      case 'input':
        return TextSpan(
          text: node.attributes.containsKey('checked') ? '☑ ' : '☐ ',
        );
      case 'img':
        final alt = node.attributes['alt'] ?? '';
        return TextSpan(
          text: alt.isEmpty ? 'Изображение' : alt,
          style: Hn.note,
        );
      case 'a':
        final path = _projectPath(node.attributes['href'] ?? '');
        if (path == null) return TextSpan(text: node.textContent);
        final tap = _links.putIfAbsent(
          path,
          () =>
              TapGestureRecognizer()..onTap = () => widget.onProjectFile(path),
        );
        return TextSpan(
          text: node.textContent.isEmpty ? path : node.textContent,
          style: const TextStyle(
            color: Hn.green,
            decoration: TextDecoration.underline,
            decorationColor: Hn.green,
          ),
          recognizer: tap,
        );
      default:
        return TextSpan(
          style: switch (node.tag) {
            'em' => const TextStyle(fontStyle: FontStyle.italic),
            'strong' => const TextStyle(fontWeight: FontWeight.w700),
            'del' => const TextStyle(decoration: TextDecoration.lineThrough),
            'code' => _code.copyWith(backgroundColor: Hn.fill),
            _ => null,
          },
          children: [
            for (final child in node.children ?? const <md.Node>[])
              _span(child),
          ],
        );
    }
  }
}
