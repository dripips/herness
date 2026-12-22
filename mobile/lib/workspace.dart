import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';

import 'client.dart';
import 'html_preview.dart';
import 'terminal.dart';
import 'theme.dart';

String _serverName(Json profile) => profile['root'] == true
    ? 'root · ${word(profile['name'])}'
    : word(profile['name']);

/// Uses the paired computer for all filesystem and server operations. Nothing
/// from the editor is stored in chat history, snapshot storage or a draft file.
class WorkspacePage extends StatefulWidget {
  const WorkspacePage({
    super.key,
    required this.client,
    required this.device,
    required this.projectKey,
    required this.servers,
    this.initialFile,
  }) : assert(!servers || initialFile == null);

  final String? initialFile;

  final Companion client;
  final String device, projectKey;
  final bool servers;

  @override
  State<WorkspacePage> createState() => _WorkspacePageState();
}

class _WorkspacePageState extends State<WorkspacePage> {
  late final _Scope scope;

  @override
  void initState() {
    super.initState();
    scope = _Scope(widget);
    scope.client.addListener(scope.check);
  }

  @override
  void dispose() {
    scope.client.removeListener(scope.check);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final file = widget.initialFile;
    return file == null || widget.servers
        ? _Browser(scope: scope)
        : _Editor(scope: scope, path: file, server: null);
  }
}

// Bind open pages to the original pairing. Losing the network is temporary,
// whereas a revoked permission must invalidate even an offstage route.
class _Scope {
  _Scope(this.page)
    : session = word(page.client.peer(page.device)?['session']),
      origin = page.client.address,
      login = page.client.relay.loginName {
    fullFiles = grant?['fullFiles'] == true;
    check();
  }

  late final bool fullFiles;
  final WorkspacePage page;
  final String session, origin, login;
  Companion get client => page.client;
  bool revoked = false;
  Json? get grant => client.grant(page.device, page.projectKey);
  bool get online => !revoked && client.online(page.device);
  bool get writes => grant?['access'] == 'project';
  String get title => word(grant?['name']);

  void check() {
    final peer = client.peer(page.device);
    if (client.address != origin ||
        client.relay.loginName != login ||
        (client.signInRequired && !client.local(page.device)) ||
        peer == null ||
        word(peer['session']) != session ||
        (fullFiles && (!writes || grant?['fullFiles'] != true)) ||
        grant?[page.servers ? 'servers' : 'workspace'] != true) {
      revoked = true;
    }
  }

  Future<Json> call(String action, Json params) async {
    check();
    if (!online || (action == 'wsSave' && !writes)) {
      throw 'Проверь подключение и разрешения проекта.';
    }
    final result = await client.call(
      page.device,
      page.projectKey,
      action,
      params,
    );
    check();
    if (revoked) throw 'Доступ отозван на компьютере.';
    return result;
  }

  Widget guard(Widget Function() builder) => ListenableBuilder(
    listenable: client,
    builder: (_, _) => revoked
        ? Scaffold(
            appBar: AppBar(),
            body: const Center(child: Text('Доступ отозван на компьютере.')),
          )
        : builder(),
  );
}

String _error(Object e) =>
    e.toString().replaceFirst(RegExp(r'^(Exception|Error): '), '');

Widget _line(String text, TextStyle style) =>
    Text(text, style: style, overflow: TextOverflow.ellipsis, maxLines: 1);

Widget _message(String value, {VoidCallback? retry}) => Material(
  color: Hn.soft,
  child: Padding(
    padding: const EdgeInsets.symmetric(horizontal: Hn.md, vertical: Hn.xs),
    child: Row(
      children: [
        const Icon(Icons.info_outline, size: 18, color: Hn.error),
        const SizedBox(width: Hn.xs),
        Expanded(
          child: Text(
            value,
            style: Hn.label,
            maxLines: 4,
            overflow: TextOverflow.ellipsis,
          ),
        ),
        if (retry != null)
          IconButton(
            onPressed: retry,
            tooltip: 'Повторить',
            icon: const Icon(Icons.refresh),
          ),
      ],
    ),
  ),
);

IconData _fileIcon(String name) => switch (name.split('.').last.toLowerCase()) {
  'md' || 'markdown' || 'txt' => Icons.article_outlined,
  'json' || 'yaml' || 'yml' || 'toml' => Icons.data_object,
  'js' ||
  'ts' ||
  'tsx' ||
  'dart' ||
  'py' ||
  'rs' ||
  'html' ||
  'css' ||
  'go' ||
  'php' ||
  'java' ||
  'swift' => Icons.code,
  _ => Icons.insert_drive_file_outlined,
};

class _Browser extends StatefulWidget {
  const _Browser({required this.scope, this.server});
  final _Scope scope;
  final Json? server;

  @override
  State<_Browser> createState() => _BrowserState();
}

class _BrowserState extends State<_Browser> {
  final search = TextEditingController();
  final scroll = ScrollController();
  final entries = <Json>[];
  final dirs = <String>[];
  int total = 0, generation = 0;
  bool busy = false, truncated = false;
  String error = '';

  _Scope get scope => widget.scope;
  Json? get server => widget.server;
  bool get profiles => scope.page.servers && server == null;
  String get path => dirs.join('/');
  String get folder => server == null ? scope.title : _serverName(server!);

  @override
  void initState() {
    super.initState();
    _load();
  }

  @override
  void dispose() {
    search.dispose();
    scroll.dispose();
    super.dispose();
  }

  Future<void> _load({bool more = false}) async {
    if (!scope.online) return;
    final id = ++generation;
    final offset = more ? entries.length : 0;
    setState(() {
      error = '';
      busy = true;
    });
    try {
      final result = profiles
          ? await scope.call('wsServers', {})
          : await scope.call('wsList', {
              if (server != null) 'server': server!['id'],
              'path': path,
              'offset': offset,
            });
      if (!mounted || id != generation) return;
      final items = rows(result[profiles ? 'servers' : 'entries']);
      if (items.any(
        (item) =>
            word(item['name']).isEmpty ||
            (profiles
                ? !idOk(item['id'], 32)
                : (item['dir'] != null && item['dir'] is! bool) ||
                      ['.', '..'].contains(item['name']) ||
                      word(item['name']).contains(RegExp(r'[/\\\x00]'))),
      )) {
        throw 'Не удалось прочитать список. Обнови папку.';
      }
      final count = result['total'];
      total = count is int && items.isNotEmpty ? count : offset + items.length;
      truncated = result['truncated'] == true;
      if (!more) entries.clear();
      entries.addAll(items);
    } catch (e) {
      if (id == generation) error = _error(e);
    } finally {
      if (mounted && id == generation) setState(() => busy = false);
    }
  }

  void _folder(int depth, [String? child]) {
    if (!scope.online) return;
    FocusScope.of(context).unfocus();
    if (scroll.hasClients) scroll.jumpTo(0);
    search.clear();
    dirs.removeRange(depth, dirs.length);
    if (child != null) dirs.add(child);
    entries.clear();
    total = 0;
    truncated = false;
    _load();
  }

  Future<void> _open(Json item) async {
    if (!scope.online) return;
    FocusScope.of(context).unfocus();
    if (profiles) {
      await Navigator.of(context).push(
        MaterialPageRoute<void>(
          builder: (_) => _Browser(scope: scope, server: item),
        ),
      );
      return;
    }
    final name = word(item['name']);
    final dir =
        item['dir'] as bool? ??
        await showModalBottomSheet<bool>(
          context: context,
          showDragHandle: true,
          builder: (context) => SafeArea(
            child: Column(
              mainAxisSize: MainAxisSize.min,
              children: [
                ListenableBuilder(
                  listenable: scope.client,
                  builder: (_, _) => Padding(
                    padding: const EdgeInsets.symmetric(horizontal: Hn.md),
                    child: _line(
                      scope.revoked ? 'Доступ отозван' : name,
                      Hn.row,
                    ),
                  ),
                ),
                ListTile(
                  leading: const Icon(Icons.article_outlined),
                  title: const Text('Открыть файл'),
                  onTap: () => Navigator.pop(context, false),
                ),
                ListTile(
                  leading: const Icon(Icons.folder_open_outlined),
                  title: const Text('Открыть папку'),
                  onTap: () => Navigator.pop(context, true),
                ),
              ],
            ),
          ),
        );
    if (!mounted || dir == null || !scope.online) return;
    if (dir) return _folder(dirs.length, name);
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => _Editor(
          scope: scope,
          path: [...dirs, name].join('/'),
          server: server,
        ),
      ),
    );
  }

  Widget _breadcrumbs() => SizedBox(
    height: 46,
    child: SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      reverse: true,
      padding: const EdgeInsets.symmetric(horizontal: Hn.xs),
      child: Row(
        children: [
          for (int i = 0; i <= dirs.length; i++) ...[
            if (i > 0)
              const Icon(Icons.chevron_right, color: Hn.muted, size: 16),
            TextButton(
              onPressed: !scope.online || i == dirs.length
                  ? null
                  : () => _folder(i),
              child: Row(
                children: [
                  if (i == 0) ...[
                    Icon(
                      server == null
                          ? Icons.folder_outlined
                          : Icons.dns_outlined,
                      size: 17,
                    ),
                    const SizedBox(width: 6),
                  ],
                  Text(
                    i == 0 ? folder : dirs[i - 1],
                    style: Hn.label.copyWith(
                      color: i == dirs.length ? Hn.ink : Hn.green,
                    ),
                  ),
                ],
              ),
            ),
          ],
        ],
      ),
    ),
  );

  Widget _tile(Json item) {
    final dir = item['dir'] == true;
    final name = word(item['name']);
    final host = '${word(item['host'])}:${item['port']}';
    final protocol = word(item['protocol']).toUpperCase();
    final terminal =
        profiles &&
        scope.writes &&
        scope.grant?['sshTerminal'] == true &&
        item['terminal'] == true &&
        protocol == 'SSH';
    return ListTile(
      leading: Icon(
        profiles
            ? Icons.dns_outlined
            : dir
            ? Icons.folder
            : item['dir'] == null
            ? Icons.help_outline
            : _fileIcon(name),
        color: profiles || dir ? Hn.green : Hn.muted,
        size: 22,
      ),
      title: profiles && item['root'] == true
          ? Row(
              children: [
                Expanded(child: _line(name, Hn.row)),
                const SizedBox(width: Hn.xs),
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: Hn.warning.withValues(alpha: .10),
                    borderRadius: Hn.radius,
                  ),
                  child: Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 2,
                    ),
                    child: Text(
                      'root',
                      style: Hn.label.copyWith(color: Hn.warning),
                    ),
                  ),
                ),
              ],
            )
          : _line(name, Hn.row),
      subtitle: profiles ? _line('$protocol · $host', Hn.note) : null,
      trailing: terminal
          ? IconButton(
              tooltip: 'Терминал SSH',
              onPressed: !scope.online
                  ? null
                  : () => Navigator.of(context).push(
                      MaterialPageRoute<void>(
                        builder: (_) => TerminalPage(
                          client: scope.client,
                          device: scope.page.device,
                          projectKey: scope.page.projectKey,
                          server: item,
                        ),
                      ),
                    ),
              icon: const Icon(Icons.terminal, color: Hn.green),
            )
          : profiles || dir
          ? const Icon(Icons.chevron_right, size: 18)
          : item['dir'] == null
          ? const Icon(Icons.more_horiz)
          : null,
      onTap: scope.online ? () => _open(item) : null,
    );
  }

  @override
  Widget build(BuildContext context) => scope.guard(() {
    final q = search.text.trim().toLowerCase();
    final filtered = entries
        .where(
          (e) =>
              word(e['name']).toLowerCase().contains(q) ||
              (profiles && word(e['host']).toLowerCase().contains(q)),
        )
        .toList();
    final canGoUp = dirs.isNotEmpty && scope.online;
    final canLoad = scope.online && !busy;
    return PopScope<void>(
      canPop: !canGoUp,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && canGoUp) _folder(dirs.length - 1);
      },
      child: Scaffold(
        backgroundColor: Hn.paper,
        appBar: AppBar(
          leading: canGoUp
              ? BackButton(onPressed: () => _folder(dirs.length - 1))
              : null,
          title: _line(
            profiles
                ? 'Серверы'
                : server == null
                ? 'Файлы проекта'
                : folder,
            Hn.title,
          ),
          actions: [
            IconButton(
              tooltip: 'Обновить',
              onPressed: canLoad ? () => _load() : null,
              icon: const Icon(Icons.refresh),
            ),
          ],
        ),
        body: SafeArea(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (!scope.online)
                _message(
                  'Компьютер не в сети. Обнови список после подключения.',
                )
              else if (error.isNotEmpty)
                _message(error, retry: busy ? null : () => _load()),
              if (!profiles) _breadcrumbs(),
              Padding(
                padding: EdgeInsets.fromLTRB(
                  Hn.md,
                  profiles ? Hn.md : 0,
                  Hn.md,
                  Hn.xs,
                ),
                child: TextField(
                  controller: search,
                  onChanged: (_) => setState(() {}),
                  autocorrect: false,
                  enableSuggestions: false,
                  textInputAction: TextInputAction.search,
                  decoration: InputDecoration(
                    hintText: profiles ? 'Поиск серверов' : 'Фильтр в папке',
                    prefixIcon: const Icon(Icons.search, size: 21),
                    isDense: true,
                    contentPadding: const EdgeInsets.symmetric(vertical: Hn.sm),
                    suffixIcon: search.text.isEmpty
                        ? null
                        : IconButton(
                            tooltip: 'Сбросить фильтр',
                            onPressed: () => setState(search.clear),
                            icon: const Icon(Icons.close, size: 18),
                          ),
                  ),
                ),
              ),
              if (busy) const LinearProgressIndicator(minHeight: 2),
              Expanded(
                child: RefreshIndicator(
                  onRefresh: canLoad ? () => _load() : () async {},
                  child: ListView.builder(
                    physics: const AlwaysScrollableScrollPhysics(),
                    keyboardDismissBehavior:
                        ScrollViewKeyboardDismissBehavior.onDrag,
                    controller: scroll,
                    itemCount: filtered.length + 1,
                    itemBuilder: (_, i) {
                      if (i < filtered.length) return _tile(filtered[i]);
                      if (busy || error.isNotEmpty || !scope.online) {
                        return const SizedBox.shrink();
                      }
                      if (entries.length < total) {
                        return TextButton(
                          onPressed: () => _load(more: true),
                          child: Text(
                            'Показать ещё · ${entries.length} из $total',
                          ),
                        );
                      }
                      if (filtered.isNotEmpty && !truncated) {
                        return const SizedBox.shrink();
                      }
                      return Padding(
                        padding: const EdgeInsets.all(Hn.lg),
                        child: Text(
                          truncated
                              ? 'Показана часть папки. Весь список доступен на компьютере.'
                              : q.isNotEmpty
                              ? 'Ничего не найдено'
                              : profiles
                              ? 'На компьютере нет доступных подключений для этого проекта.'
                              : 'Папка пуста',
                          textAlign: TextAlign.center,
                          style: Hn.note,
                        ),
                      );
                    },
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  });
}

class _Editor extends StatefulWidget {
  const _Editor({
    required this.scope,
    required this.path,
    required this.server,
  });
  final _Scope scope;
  final String path;
  final Json? server;

  @override
  State<_Editor> createState() => _EditorState();
}

class _EditorState extends State<_Editor> {
  final text = TextEditingController();
  final focus = FocusNode();
  final undo = UndoHistoryController();
  int readNumber = 0;
  String version = '', initial = '', eol = '', error = '';
  bool writable = false, loading = false, saving = false, saved = false;
  bool confirming = false;
  bool sensitive = false, obscured = false;
  bool preview = true;
  bool get supportsPreview =>
      !sensitive &&
      version.isNotEmpty &&
      RegExp(r'\.html?$', caseSensitive: false).hasMatch(filename);
  late final AppLifecycleListener lifecycle;

  _Scope get scope => widget.scope;
  Json? get server => widget.server;
  Json get target => {
    if (server != null) 'server': server!['id'],
    'path': widget.path,
  };
  String get filename => widget.path.split('/').last;
  bool get dirty => text.text != initial;
  bool get canEdit =>
      scope.writes && writable && scope.online && !loading && !saving;
  String get sizeWarning {
    if (!dirty) return '';
    if (utf8.encode(text.text).length > 48 * 1024) {
      return 'Для записи с телефона сократи текст до 48 КБ.';
    }
    if (utf8.encode(jsonEncode(text.text)).length > 70000) {
      return 'Файл слишком большой для передачи. Сократи текст.';
    }
    return '';
  }

  String get fullPath {
    final prefix = word(server?['dir']).replaceAll(RegExp(r'/+$'), '');
    return server == null ? widget.path : '$prefix/${widget.path}';
  }

  @override
  void initState() {
    super.initState();
    lifecycle = AppLifecycleListener(
      onStateChange: (state) {
        if (mounted && scope.fullFiles) {
          setState(() => obscured = state != AppLifecycleState.resumed);
        }
      },
    );
    _read();
  }

  @override
  void dispose() {
    lifecycle.dispose();
    focus.dispose();
    undo.dispose();
    text.dispose();
    super.dispose();
  }

  Future<bool> _confirm({bool write = false}) async {
    if (confirming) return false;
    confirming = true;
    try {
      final result = await showDialog<bool>(
        context: context,
        builder: (context) => ListenableBuilder(
          listenable: scope.client,
          builder: (_, _) => AlertDialog(
            scrollable: true,
            title: Text(
              scope.revoked
                  ? 'Доступ отозван'
                  : write
                  ? 'Сохранить на сервере?'
                  : 'Сбросить правки?',
            ),
            content: scope.revoked
                ? null
                : Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      if (server != null) ...[
                        Text(_serverName(server!), style: Hn.row),
                        Text(
                          '${word(server?['host'])}:${server?['port']}',
                          style: Hn.note,
                        ),
                        const SizedBox(height: Hn.sm),
                      ],
                      Text(
                        fullPath,
                        style: const TextStyle(
                          fontFamily: 'monospace',
                          fontSize: 14,
                        ),
                      ),
                      if (!write) ...[
                        const SizedBox(height: Hn.sm),
                        const Text(
                          'Несохранённые изменения пропадут.',
                          style: Hn.note,
                        ),
                      ],
                    ],
                  ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('Отмена'),
              ),
              if (!scope.revoked)
                FilledButton(
                  style: write
                      ? null
                      : FilledButton.styleFrom(backgroundColor: Hn.error),
                  onPressed: write && !canEdit
                      ? null
                      : () => Navigator.pop(context, true),
                  child: Text(write ? 'Сохранить на сервере' : 'Сбросить'),
                ),
            ],
          ),
        ),
      );
      return mounted && result == true && !scope.revoked;
    } finally {
      confirming = false;
    }
  }

  Future<void> _read() async {
    if (loading || saving || !scope.online) return;
    if (dirty && !await _confirm()) return;
    if (!mounted || !scope.online) return;
    setState(() {
      loading = true;
      error = '';
    });
    try {
      final result = await scope.call('wsRead', target);
      if (!mounted) return;
      if (result['text'] is! String || word(result['version']).isEmpty) {
        throw 'Не удалось прочитать файл.';
      }
      sensitive = result['sensitive'] == true;
      if (sensitive && !scope.fullFiles) {
        throw 'Открой проект заново после изменения прав.';
      }
      version = word(result['version']);
      eol = word(result['eol']);
      initial = word(result['text']);
      readNumber++;
      text.text = initial;
      writable = result['writable'] == true;
      saved = false;
    } catch (e) {
      error = _error(e);
    } finally {
      if (mounted) setState(() => loading = false);
    }
  }

  Future<void> _save() async {
    if (!canEdit || !dirty || sizeWarning.isNotEmpty) return;
    final value = text.text;
    final base = version;
    focus.unfocus();
    if (server != null && !await _confirm(write: true)) return;
    if (!mounted || !canEdit || text.text != value || base != version) return;
    setState(() {
      saving = true;
      error = '';
    });
    try {
      final result = await scope.call('wsSave', {
        ...target,
        'text': value,
        'version': base,
        'eol': eol,
        'confirmed': server != null,
      });
      if (!mounted) return;
      if (word(result['version']).isEmpty) {
        throw 'Запись не подтверждена. Проверь файл на компьютере.';
      }
      initial = value;
      version = word(result['version']);
      saved = true;
    } catch (e) {
      // The write might already have reached the host. Keep edits in memory
      // and the original version token, never retry a write automatically.
      error = _error(e);
    } finally {
      if (mounted) setState(() => saving = false);
    }
  }

  Future<void> _leave() async {
    if (saving || (dirty && !await _confirm()) || !mounted) return;
    Navigator.of(context).pop();
  }

  Widget _status() => ValueListenableBuilder(
    valueListenable: text,
    builder: (_, value, _) {
      final head = value.text.substring(
        0,
        value.selection.extentOffset.clamp(0, value.text.length),
      );
      final row = '\n'.allMatches(head).length + 1;
      final column = head.length - head.lastIndexOf('\n');
      final state = saving
          ? 'Сохранение…'
          : dirty
          ? 'Есть правки'
          : !writable || !scope.writes
          ? 'Только чтение'
          : saved
          ? 'Сохранено'
          : 'UTF-8';
      return Container(
        decoration: const BoxDecoration(
          color: Hn.soft,
          border: Border(top: BorderSide(color: Hn.line)),
        ),
        padding: const EdgeInsets.symmetric(horizontal: Hn.sm),
        child: Row(
          children: [
            Expanded(
              child: _line(
                state,
                Hn.label.copyWith(color: dirty ? Hn.warning : Hn.green),
              ),
            ),
            Text('Стр. $row · $column', style: Hn.label),
            if (!focus.hasFocus && eol.isNotEmpty) ...[
              const SizedBox(width: Hn.sm),
              _line(eol, Hn.label),
            ],
            if (focus.hasFocus)
              IconButton(
                tooltip: 'Скрыть клавиатуру',
                onPressed: focus.unfocus,
                icon: const Icon(Icons.keyboard_hide_outlined, size: 20),
              )
            else
              const SizedBox(height: 36),
          ],
        ),
      );
    },
  );

  Widget _tools() => ListenableBuilder(
    listenable: undo,
    builder: (_, _) => Row(
      children: [
        IconButton(
          tooltip: 'Отменить правку',
          icon: const Icon(Icons.undo, size: 20),
          onPressed: canEdit && undo.value.canUndo ? undo.undo : null,
        ),
        IconButton(
          tooltip: 'Вернуть правку',
          icon: const Icon(Icons.redo, size: 20),
          onPressed: canEdit && undo.value.canRedo ? undo.redo : null,
        ),
      ],
    ),
  );

  @override
  Widget build(BuildContext context) => scope.guard(() {
    if (sensitive && obscured) {
      return const Scaffold(body: Center(child: Icon(Icons.lock_outline)));
    }
    final limit = sizeWarning;
    final problem = !scope.online
        ? 'Связь прервана. Сохранение временно недоступно.'
        : limit.isNotEmpty
        ? limit
        : error;
    return PopScope<void>(
      canPop: !dirty && !saving,
      onPopInvokedWithResult: (popped, _) {
        if (!popped) _leave();
      },
      child: Scaffold(
        backgroundColor: Hn.paper,
        appBar: AppBar(
          titleSpacing: 0,
          leading: BackButton(onPressed: saving ? () {} : _leave),
          title: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Row(
                children: [
                  if (sensitive)
                    const Padding(
                      padding: EdgeInsets.only(right: 4),
                      child: Icon(
                        Icons.lock_outline,
                        size: 15,
                        semanticLabel: 'Скрытый файл',
                      ),
                    ),
                  Expanded(child: _line(filename, Hn.subtitle)),
                ],
              ),
              _line(
                server == null ? scope.title : _serverName(server!),
                Hn.label,
              ),
            ],
          ),
          actions: [
            if (supportsPreview)
              IconButton(
                tooltip: preview ? 'Показать код' : 'Предпросмотр HTML',
                icon: Icon(preview ? Icons.code : Icons.web_outlined),
                onPressed: loading || saving
                    ? null
                    : () {
                        focus.unfocus();
                        setState(() => preview = !preview);
                      },
              ),
            IconButton(
              onPressed: loading || saving || !scope.online ? null : _read,
              icon: const Icon(Icons.refresh),
              tooltip: 'Перечитать файл',
            ),
            if (!supportsPreview || !preview || dirty)
              IconButton(
                onPressed: canEdit && dirty && limit.isEmpty ? _save : null,
                icon: const Icon(Icons.save_outlined),
                color: Hn.green,
                tooltip: 'Сохранить',
              ),
          ],
        ),
        body: SafeArea(
          child: Column(
            children: [
              if (problem.isNotEmpty) _message(problem),
              if (loading || saving)
                const LinearProgressIndicator(minHeight: 2),
              if (supportsPreview && preview)
                Expanded(
                  child: HtmlPreview(
                    key: ValueKey(readNumber),
                    html: text.text,
                  ),
                )
              else if (version.isNotEmpty) ...[
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: Hn.sm),
                  child: Row(
                    children: [
                      Expanded(
                        child: Tooltip(
                          message: fullPath,
                          child: _line(fullPath, Hn.label),
                        ),
                      ),
                      if (writable && scope.writes)
                        _tools()
                      else
                        const SizedBox(height: 42),
                    ],
                  ),
                ),
                const Divider(height: 1, color: Hn.line),
                Expanded(
                  child: TextField(
                    key: ValueKey(readNumber),
                    controller: text,
                    focusNode: focus,
                    undoController: undo,
                    readOnly: !canEdit,
                    onChanged: (_) => setState(() {}),
                    expands: true,
                    minLines: null,
                    maxLines: null,
                    autocorrect: false,
                    enableSuggestions: false,
                    enableIMEPersonalizedLearning: false,
                    autofillHints: null,
                    smartDashesType: SmartDashesType.disabled,
                    smartQuotesType: SmartQuotesType.disabled,
                    keyboardType: TextInputType.multiline,
                    inputFormatters: [
                      FilteringTextInputFormatter.deny(
                        RegExp(r'\r\n?'),
                        replacementString: '\n',
                      ),
                    ],
                    textAlignVertical: TextAlignVertical.top,
                    style: const TextStyle(
                      fontFamily: 'monospace',
                      fontFamilyFallback: ['Menlo', 'Courier'],
                      fontSize: 14,
                      height: 1.55,
                    ),
                    decoration: const InputDecoration(
                      isCollapsed: true,
                      contentPadding: EdgeInsets.all(Hn.sm),
                      border: InputBorder.none,
                      enabledBorder: InputBorder.none,
                      focusedBorder: InputBorder.none,
                      filled: false,
                    ),
                  ),
                ),
                ListenableBuilder(
                  listenable: focus,
                  builder: (_, _) => _status(),
                ),
              ],
            ],
          ),
        ),
      ),
    );
  });
}
