import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:xterm/xterm.dart' as x;

import 'client.dart';
import 'snapshots.dart';
import 'theme.dart';

part 'interactive_terminal.dart';

/// The desktop advertises PTY support per project. Older versions keep their
/// one-command console, without attempting an interactive connection.
class TerminalPage extends StatelessWidget {
  const TerminalPage({
    super.key,
    required this.client,
    required this.device,
    required this.projectKey,
    this.server,
  });
  final Companion client;
  final String device, projectKey;
  final Json? server;

  @override
  Widget build(BuildContext context) =>
      client.grant(device, projectKey)?['pty'] == true
      ? _InteractiveScreen(this)
      : _CommandScreen(this);
}

abstract class _TerminalScreen extends StatefulWidget {
  const _TerminalScreen(this.page);
  final TerminalPage page;
}

class _CommandScreen extends _TerminalScreen {
  const _CommandScreen(super.page);
  @override
  State<_TerminalScreen> createState() => _TerminalState();
}

abstract class _TerminalHost extends State<_TerminalScreen> {
  TerminalPage get page => widget.page;
  late final ProjectMemory memory;
  bool revoked = false;
  Companion get client => page.client;
  Json? get server => page.server;
  Json? get grant => client.grant(page.device, page.projectKey);
  bool get remote => server != null;
  bool get root => server?['root'] == true;
  bool get online => !revoked && client.online(page.device);
  bool get allowed =>
      !revoked &&
      memory.allowed(client) &&
      grant?['access'] == 'project' &&
      (remote
          ? (grant?['servers'] == true &&
                grant?['sshTerminal'] == true &&
                server?['terminal'] == true &&
                server?['protocol'] == 'ssh' &&
                idOk(server?['id'], 32))
          : (grant?['terminal'] == true));
  String get target => remote
      ? '${root ? "root@" : ""}${server!["host"]}:${server!["port"]}'
      : '${word(client.peer(page.device)?["name"])} · ${word(grant?["name"])}';

  @override
  void initState() {
    super.initState();
    memory = ProjectMemory.open(client, page.device, page.projectKey);
    revoked = !allowed;
    client.addListener(_changed);
  }

  void _changed();

  @override
  void dispose() {
    client.removeListener(_changed);
    super.dispose();
  }

  Future<Json> _call(String action, Json params) async {
    if (!mounted || !online || !allowed) throw 'Проверь связь с компьютером.';
    final result = await client.call(
      page.device,
      page.projectKey,
      action,
      params,
    );
    if (!mounted || !allowed) throw 'Доступ отозван на компьютере.';
    return result;
  }
}

class _TerminalState extends _TerminalHost {
  static const _background = Color(0xff111917);
  static const _accent = Color(0xff78e8ba);
  static const _mono = TextStyle(
    color: Color(0xffe6f4ee),
    fontFamily: 'monospace',
    fontSize: 14,
    height: 1.4,
  );

  final editor = TextEditingController();
  final scroll = ScrollController();
  final history = <String>[];
  final output = <String>[];
  Timer? timer;
  String? session;
  String command = '', error = '', status = '';
  int offset = 0, received = 0;
  bool confirmed = false, starting = false, stopping = false, reading = false;
  bool get busy => starting || session != null;

  @override
  void dispose() {
    timer?.cancel();
    editor.dispose();
    scroll.dispose();
    super.dispose();
  }

  @override
  void _changed() {
    if (!allowed) {
      revoked = true;
      timer?.cancel();
      session = null;
      history.clear();
      output.clear();
      command = '';
      editor.clear();
    } else if (online &&
        session != null &&
        !reading &&
        timer?.isActive != true &&
        error.isEmpty) {
      unawaited(_read());
    }
    setState(() {});
  }

  Future<bool> _confirm(String value) async =>
      await showDialog<bool>(
        context: context,
        builder: (context) => ListenableBuilder(
          listenable: client,
          builder: (_, _) => AlertDialog(
            scrollable: true,
            title: Text(root ? 'Запустить от root?' : 'Запустить команду?'),
            content: !allowed
                ? const Text('Доступ отозван на компьютере.')
                : Column(
                    mainAxisSize: MainAxisSize.min,
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        target,
                        style: Hn.row.copyWith(
                          color: root ? Hn.warning : Hn.ink,
                        ),
                      ),
                      const SizedBox(height: Hn.xs),
                      Text(value, style: _mono.copyWith(color: Hn.ink)),
                      const SizedBox(height: Hn.sm),
                      Text(
                        root
                            ? 'Команда получит права root. Подтверждение действует один раз.'
                            : 'Следующие команды здесь будут запускаться без повторного подтверждения до закрытия терминала.',
                        style: Hn.note,
                      ),
                    ],
                  ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('Отмена'),
              ),
              FilledButton(
                onPressed: allowed && online
                    ? () => Navigator.pop(context, true)
                    : null,
                child: const Text('Запустить'),
              ),
            ],
          ),
        ),
      ) ??
      false;

  Future<void> _start() async {
    final value = editor.text;
    if (busy || !online || !allowed || value.trim().isEmpty) return;
    if (value.contains('\x00') || utf8.encode(value).length > 8192) {
      setState(
        () =>
            error = 'Команда должна быть до 8192 байт и без нулевых символов.',
      );
      return;
    }
    if ((!confirmed || root) && !await _confirm(value)) return;
    if (!mounted || busy || !online || !allowed) return;
    FocusScope.of(context).unfocus();
    setState(() {
      starting = true;
      command = value;
      status = 'Запускаю…';
      error = '';
      output.clear();
      offset = received = 0;
    });
    try {
      final result = await _call('termStart', {
        'command': value,
        if (remote) 'server': server!['id'],
        'confirmed': true,
      });
      final id = word(result['id']);
      if (id.isEmpty || id.length > 128) throw 'Проверь запуск на компьютере.';
      session = id;
      confirmed = true;
      status = 'Выполняется';
      history.remove(value);
      history.insert(0, value);
      if (history.length > 30) history.removeLast();
      editor.clear();
      unawaited(_read());
    } catch (e) {
      if (!mounted || revoked) return;
      status = '';
      error = e.toString();
    } finally {
      if (mounted) setState(() => starting = false);
    }
  }

  Future<void> _read() async {
    final id = session;
    if (id == null || !online || reading || !mounted) return;
    timer?.cancel();
    reading = true;
    try {
      final result = await _call('termRead', {'id': id, 'offset': offset});
      if (session != id) return;
      final text = result['text'], next = result['next'], done = result['done'];
      if (text is! String ||
          next is! int ||
          next != offset + text.length ||
          done is! bool ||
          received + text.length > (remote ? 1024 : 256) * 1024) {
        throw 'Некорректный ответ терминала.';
      }
      final follow = !scroll.hasClients || scroll.position.extentAfter < 64;
      offset = next;
      if (text.isNotEmpty) {
        received += text.length;
        output.add(text);
      }
      if (done) {
        session = null;
        final code = result['exit'];
        status = code is int ? 'Код выхода $code' : 'Завершено';
        error = word(result['error']);
      } else {
        timer = Timer(
          text.isEmpty
              ? const Duration(milliseconds: 700)
              : const Duration(milliseconds: 50),
          _read,
        );
      }
      if (text.isNotEmpty || done) {
        setState(() {});
        if (follow) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted && scroll.hasClients) {
              scroll.jumpTo(scroll.position.maxScrollExtent);
            }
          });
        }
      }
    } catch (e) {
      if (mounted && session == id) setState(() => error = e.toString());
    } finally {
      reading = false;
    }
  }

  Future<void> _stop() async {
    final id = session;
    if (id == null || remote || !online || stopping) return;
    setState(() => stopping = true);
    try {
      final result = await _call('termStop', {'id': id});
      if (session != id) return;
      if (result['ok'] != true) throw 'Проверь остановку на компьютере.';
      status = 'Останавливаю…';
      error = '';
      unawaited(_read());
    } catch (e) {
      if (mounted && session == id) error = e.toString();
    } finally {
      if (mounted) setState(() => stopping = false);
    }
  }

  Future<void> _history() async {
    final value = await showModalBottomSheet<String>(
      context: context,
      useSafeArea: true,
      showDragHandle: true,
      builder: (context) => ListenableBuilder(
        listenable: client,
        builder: (_, _) => ListView(
          shrinkWrap: true,
          children: [
            const ListTile(title: Text('История сеанса', style: Hn.subtitle)),
            if (allowed)
              for (final item in history)
                ListTile(
                  title: Text(
                    item,
                    style: _mono.copyWith(color: Hn.ink),
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                  ),
                  trailing: const Icon(Icons.north_west, size: 18),
                  onTap: () => Navigator.pop(context, item),
                ),
          ],
        ),
      ),
    );
    if (!mounted || !allowed || value == null) return;
    editor.value = TextEditingValue(
      text: value,
      selection: TextSelection.collapsed(offset: value.length),
    );
  }

  Future<void> _copy() async {
    if (!allowed || output.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: output.join()));
    if (mounted && allowed) {
      ScaffoldMessenger.of(context)
          .showSnackBar(const SnackBar(content: Text('Вывод скопирован')));
    }
  }

  @override
  Widget build(BuildContext context) {
    if (!allowed) {
      return Scaffold(
        appBar: AppBar(),
        body: const Center(child: Text('Доступ отозван на компьютере.')),
      );
    }
    final media = MediaQuery.of(context);
    final compact =
        media.size.height - media.viewInsets.bottom - media.padding.vertical <
        300;
    return Scaffold(
      backgroundColor: _background,
      appBar: AppBar(
        titleSpacing: 0,
        backgroundColor: _background,
        foregroundColor: Colors.white,
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              remote ? 'Терминал SSH' : 'Терминал',
              style: Hn.subtitle.copyWith(color: Colors.white),
            ),
            Text(
              target,
              style: Hn.note.copyWith(
                color: root ? Colors.orangeAccent : _accent,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        ),
        actions: [
          IconButton(
            onPressed: output.isEmpty ? null : _copy,
            tooltip: 'Копировать вывод',
            icon: const Icon(Icons.copy_outlined, size: 20),
          ),
          IconButton(
            onPressed: history.isEmpty || busy ? null : _history,
            tooltip: 'История сеанса',
            icon: const Icon(Icons.history),
          ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            Expanded(
              child: SelectionArea(
                child: ListView.builder(
                  controller: scroll,
                  padding: const EdgeInsets.symmetric(
                    horizontal: Hn.md,
                    vertical: Hn.xs,
                  ),
                  itemCount: output.length + 1,
                  itemBuilder: (_, i) => i > 0
                      ? Text(output[i - 1], style: _mono)
                      : command.isEmpty
                      ? Text(
                          'Каждая команда запускается отдельно. ${remote ? "Лимит SSH — 30 секунд." : "Лимит — 5 минут."} Ввод пароля недоступен.',
                          style: Hn.note.copyWith(color: Colors.white70),
                        )
                      : Text(
                          '${root ? "#" : r"$"} $command',
                          style: _mono.copyWith(color: _accent),
                        ),
                ),
              ),
            ),
            if (!online || error.isNotEmpty || status.isNotEmpty)
              Row(
                children: [
                  const SizedBox(width: Hn.md),
                  Expanded(
                    child: Text(
                      !online
                          ? 'Нет связи с компьютером'
                          : error.isNotEmpty
                          ? error
                          : status,
                      style: Hn.note.copyWith(
                        color: !online || error.isNotEmpty
                            ? Colors.orangeAccent
                            : _accent,
                      ),
                      maxLines: compact ? 1 : 3,
                      overflow: TextOverflow.ellipsis,
                    ),
                  ),
                  if (online && error.isNotEmpty && session != null)
                    TextButton(
                      onPressed: () {
                        setState(() => error = '');
                        unawaited(_read());
                      },
                      child: const Text(
                        'Повторить чтение',
                        style: TextStyle(color: _accent),
                      ),
                    ),
                ],
              ),
            Padding(
              padding: const EdgeInsets.symmetric(
                vertical: 6,
                horizontal: Hn.xs,
              ),
              child: Row(
                children: [
                  Expanded(
                    child: TextField(
                      controller: editor,
                      readOnly: busy,
                      keyboardType: TextInputType.multiline,
                      textInputAction: TextInputAction.newline,
                      minLines: 1,
                      maxLines: compact ? 1 : 4,
                      autocorrect: false,
                      enableSuggestions: false,
                      enableIMEPersonalizedLearning: false,
                      smartDashesType: SmartDashesType.disabled,
                      smartQuotesType: SmartQuotesType.disabled,
                      style: _mono,
                      cursorColor: _accent,
                      decoration: InputDecoration(
                        isDense: true,
                        hintText: 'Команда',
                        hintStyle: _mono.copyWith(color: Colors.white60),
                        fillColor: const Color(0xff22302c),
                        filled: true,
                        contentPadding: const EdgeInsets.symmetric(
                          horizontal: 12,
                          vertical: 10,
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(width: 6),
                  if (session != null && !remote)
                    IconButton.filled(
                      tooltip: 'Остановить команду',
                      onPressed: online && !stopping ? _stop : null,
                      style: IconButton.styleFrom(backgroundColor: Hn.error),
                      icon: const Icon(Icons.stop),
                    )
                  else
                    ValueListenableBuilder(
                      valueListenable: editor,
                      builder: (_, value, _) => IconButton.filled(
                        tooltip: 'Выполнить команду',
                        onPressed:
                            online && !busy && value.text.trim().isNotEmpty
                            ? _start
                            : null,
                        icon: const Icon(Icons.play_arrow),
                      ),
                    ),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }
}
