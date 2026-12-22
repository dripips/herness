import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/material.dart';
import 'package:flutter/foundation.dart' show mapEquals;

import 'client.dart';
import 'chat_media.dart';
import 'chat_markdown.dart';
import 'chat_settings.dart';
import 'relay.dart';
import 'changes.dart';
import 'start.dart';
import 'theme.dart';
import 'snapshots.dart';
import 'workspace.dart';
import 'terminal.dart';

part 'chat_attachments.dart';

const _green = Hn.green, _hint = Hn.muted, _bg = Hn.soft;
const _labels = {
  'active': 'В работе',
  'waiting': 'Нужен ответ',
  'done': 'Готово',
  'paused': 'Пауза',
  'queued': 'В очереди',
  'error': 'Ошибка',
  'running': 'В работе',
  'completed': 'Готово',
  'pending': 'Ожидает',
  'inProgress': 'В работе',
  'in_progress': 'В работе',
  'failed': 'Ошибка',
};
String stateOf(Json item) => _labels[item['state']] ?? word(item['state']);
String group(List<Object?> items) =>
    items.whereType<String>().where((s) => s.isNotEmpty).join('  ·  ');
Widget statusIcon(dynamic state) => switch (state) {
  'waiting' => const Icon(Icons.chat_bubble_outline, color: Hn.warning),
  'error' || 'failed' => const Icon(Icons.error_outline, color: Hn.error),
  'active' ||
  'running' ||
  'inProgress' ||
  'in_progress' => const Icon(Icons.graphic_eq, color: _green),
  'done' ||
  'completed' => const Icon(Icons.check_circle_outline, color: _green),
  _ => const Icon(Icons.schedule, color: _hint),
};
void main() => runApp(Herness(client: Companion(Relay())));

class Herness extends StatefulWidget {
  const Herness({super.key, required this.client});
  final Companion client;
  @override
  State<Herness> createState() => _HernessState();
}

class _HernessState extends State<Herness> with WidgetsBindingObserver {
  final messenger = GlobalKey<ScaffoldMessengerState>();
  late final StreamSubscription<String> subscription;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    subscription = widget.client.announcements.stream.listen((message) {
      messenger.currentState?.showSnackBar(SnackBar(content: Text(message)));
    });
    unawaited(widget.client.start());
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    // An iOS overlay (permission prompt, control centre) can briefly take
    // focus while the app remains visible. Keep the existing socket then.
    if (state != AppLifecycleState.inactive) {
      widget.client.visible(state == AppLifecycleState.resumed);
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    subscription.cancel();
    widget.client.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => MaterialApp(
    scaffoldMessengerKey: messenger,
    debugShowCheckedModeBanner: false,
    title: 'Herness',
    theme: Hn.theme(),
    home: StartPage(
      client: widget.client,
      openProject: (ctx, device, project) {
        final channel = ProjectLink(
          widget.client,
          device,
          project['key'],
          project['name'],
        );
        Navigator.of(
          ctx,
        ).push(MaterialPageRoute<void>(builder: (_) => ProjectPage(channel)));
      },
    ),
  );
}

class ProjectLink {
  final Companion client;
  final String device, key, name;
  final ProjectMemory memory;
  ProjectLink(this.client, this.device, this.key, this.name)
    : memory = ProjectMemory.open(client, device, key);
  Json? get grant => memory.allowed(client) ? client.grant(device, key) : null;
  bool get connected => client.online(device) && grant != null;
  bool get local => client.local(device);
  bool get realtime => client.realtimeFor(device);
  Future<Json> call(String action, Json params) => connected
      ? client.call(device, key, action, params)
      : Future.error('Нет связи или доступ отозван.');
  Widget git(BuildContext context) => grant?['forge'] == true
      ? IconButton(
          tooltip: 'Изменения и MR',
          icon: const Icon(Icons.account_tree_outlined),
          onPressed: !connected
              ? null
              : () {
                  Navigator.of(context).push(
                    MaterialPageRoute<void>(
                      builder: (_) => ListenableBuilder(
                        listenable: client,
                        builder: (_, _) => grant?['forge'] == true
                            ? ChangesPage(
                                call: call,
                                canMerge:
                                    grant?['access'] == 'project' && connected,
                              )
                            : _revoked,
                      ),
                    ),
                  );
                },
        )
      : const SizedBox.shrink();
}

final _revoked = Scaffold(
  appBar: AppBar(),
  body: const Center(child: Text('Доступ отозван на компьютере.')),
);
Widget note(String text, {bool problem = false}) => Padding(
  padding: const EdgeInsets.symmetric(vertical: 10, horizontal: 14),
  child: Text(text, style: TextStyle(color: problem ? Hn.error : _hint)),
);

abstract class _Screen extends StatefulWidget {
  const _Screen(this.channel, {super.key});
  final ProjectLink channel;
}

abstract class _Watching<T extends _Screen> extends State<T> {
  Timer? timer;
  ProjectLink get channel => widget.channel;
  bool loading = false, sending = false, _manual = false;
  String error = '';
  int get seconds;
  String? get watchedTask => null;
  bool _dialog = false;
  final _validated = ValueNotifier<int>(0);
  bool get _visible =>
      mounted &&
      (_dialog || ModalRoute.isCurrentOf(context) == true) &&
      !const {
        AppLifecycleState.paused,
        AppLifecycleState.hidden,
        AppLifecycleState.detached,
      }.contains(WidgetsBinding.instance.lifecycleState);
  bool get hasTarget => true;
  bool current = false;
  bool _queued = false;
  String _observed = '';
  late (bool, bool) _route;
  Json? _lastPush;
  DateTime? _lastRead;
  int generation = 0;
  bool get canWrite => current && channel.connected && _observed == _revision();

  String _revision() {
    final grant = channel.grant;
    return jsonEncode([
      channel.connected,
      grant?['access'],
      grant?['accessModes'],
      grant?['fullAccess'],
      grant?['media'],
      grant?['terminal'],
      grant?['sshTerminal'],
      grant?['forge'],
      if (watchedTask == null) ...[grant?['workspace'], grant?['servers']],
      grant?['busy'],
      for (final item in rows(grant?['events']))
        if (watchedTask == null || watchedTask == item['id'])
          [
            item['id'],
            item['rev'],
            item['state'],
            if (watchedTask != null) item['sync'],
          ],
    ]);
  }

  void apply(Json data, {bool more = false});
  bool restore(SavedView saved) => saved.revision == _observed;
  Json toCache();
  void _save() {
    if (hasTarget && current && channel.connected) {
      channel.memory.save(watchedTask, toCache(), _observed);
    }
  }

  Json? _pushed() => hasTarget && channel.connected
      ? channel.client.snapshot(channel.device, channel.key, watchedTask)
      : null;

  @override
  void initState() {
    super.initState();
    channel.client.addListener(_changed);
    _route = (channel.local, channel.realtime);
    _observed = _revision();
    if (hasTarget && channel.connected) {
      final saved = channel.memory.get(watchedTask);
      // A stale local view is never authority for a write. Revalidate it
      // against a fresh snapshot or a desktop response before enabling actions.
      if (saved != null && restore(saved)) {
        apply(saved.data);
      }
      final push = _pushed();
      if (push != null) _receive(push);
    }
    timer = Timer.periodic(Duration(seconds: seconds), (_) {
      if (!_visible || !hasTarget || sending || !channel.connected) return;
      final live =
          channel.realtime &&
          (_lastPush != null ||
              rows(channel.grant?['events']).any(
                (item) =>
                    item['sync'] is int &&
                    (watchedTask == null || watchedTask == item['id']),
              ));
      final due =
          !live ||
          _lastRead == null ||
          DateTime.now().difference(_lastRead!).inSeconds >= 60;
      if (due || _observed != _revision()) unawaited(refresh(silent: true));
    });
    if (hasTarget) unawaited(refresh(silent: true));
  }

  void _receive(Json push) {
    _lastPush = push;
    _observed = _revision();
    generation++;
    loading = false;
    _queued = false;
    _lastRead = DateTime.now();
    error = '';
    apply(push);
    current = true;
    _save();
  }

  void _changed() {
    if (!mounted) return;
    final revision = _revision();
    final previous = _route;
    _route = (channel.local, channel.realtime);
    final liveChanged = previous != _route;
    if (!channel.connected) {
      if (revision != _observed || current || liveChanged) {
        generation++;
        _observed = revision;
        loading = current = false;
        _lastPush = null;
        setState(() {});
      }
      return;
    }
    if (!_visible) {
      if (revision != _observed && current) {
        setState(() {
          current = false;
        });
      }
      return;
    }
    final push = _pushed();
    if (!sending && push != null && !identical(push, _lastPush)) {
      setState(() => _receive(push));
      return;
    }
    if (revision == _observed) {
      if (liveChanged) setState(() {});
      return;
    }
    _observed = revision;
    setState(() {
      current = false;
    });
    if (sending || !hasTarget) return;
    if (loading) {
      _queued = true;
      return;
    }
    unawaited(refresh(silent: true));
  }

  @override
  void dispose() {
    generation++;
    timer?.cancel();
    _validated.dispose();
    channel.client.removeListener(_changed);
    if (hasTarget) {
      channel.client.unwatch(channel.device, channel.key, watchedTask);
    }
    super.dispose();
  }

  void feedback(String message) {
    if (mounted) {
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(message)));
    }
  }

  Future<Json> read(bool more);
  Future<void> refresh({bool more = false, bool silent = false}) async {
    if (loading || sending || !channel.connected || !hasTarget) return;
    final stamp = ++generation;
    _observed = _revision();
    _lastRead = DateTime.now();
    _queued = false;
    loading = true;
    _manual = !silent;
    if (_manual) setState(() {});
    try {
      final result = await read(more);
      if (stamp != generation ||
          !channel.connected ||
          _queued ||
          _revision() != _observed) {
        return;
      }
      apply(result, more: more);
      if (!more) current = true;
      error = '';
      _save();
    } catch (e) {
      if (stamp == generation) {
        _lastRead = null;
        error = e.toString();
        if (!more) {
          current = false;
          channel.memory.forget(watchedTask);
        }
      }
    } finally {
      if (mounted && stamp == generation) {
        setState(() {
          loading = false;
        });
        if (_dialog) _validated.value++;
        if (_queued && _visible) unawaited(refresh(silent: true));
      }
    }
  }

  Widget get banner => !channel.connected
      ? note('Нет связи. Показаны последние данные.', problem: true)
      : error.isNotEmpty
      ? note(error, problem: true)
      : const SizedBox.shrink();
  Widget heading(String label) => Column(
    crossAxisAlignment: CrossAxisAlignment.start,
    mainAxisSize: MainAxisSize.min,
    children: [
      Text(label, maxLines: 1, overflow: TextOverflow.ellipsis),
      if (MediaQuery.textScalerOf(context).scale(14) <= 16 &&
          MediaQuery.viewInsetsOf(context).bottom == 0)
        Text(
          !channel.connected
              ? 'Офлайн'
              : channel.local
              ? 'Локальная сеть'
              : channel.realtime
              ? 'Relay · WebSocket'
              : 'Relay · по таймеру',
          style: Hn.label.copyWith(
            color: channel.connected && channel.realtime ? Hn.green : Hn.muted,
          ),
          maxLines: 1,
          overflow: TextOverflow.ellipsis,
        ),
    ],
  );
  Widget get syncButton {
    final state = !channel.connected
        ? 'Нет связи'
        : channel.realtime
        ? channel.local
              ? 'Локальная сеть · в реальном времени'
              : 'Relay · в реальном времени'
        : 'Переподключение · резервный опрос';
    return IconButton(
      tooltip: 'Обновить',
      onPressed: !channel.connected || loading || sending
          ? null
          : () => refresh(),
      icon: loading && _manual
          ? const SizedBox.square(
              dimension: 17,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : Badge(
              backgroundColor: !channel.connected
                  ? Hn.error
                  : channel.realtime
                  ? Hn.green
                  : Hn.warning,
              child: Icon(Icons.refresh, semanticLabel: state),
            ),
    );
  }
}

class ProjectPage extends _Screen {
  const ProjectPage(super.channel, {super.key});
  @override
  State<ProjectPage> createState() => _ProjectState();
}

class _ProjectState extends _Watching<ProjectPage> {
  @override
  int get seconds => 9;
  final tasks = <Json>[];
  int total = 0;
  bool busy = false, loaded = false;
  Json? settings;
  @override
  Future<Json> read(bool more) async {
    final result = await channel.call('tasks', {
      'offset': more ? tasks.length : 0,
      if (!more) 'watch': true,
    });
    if (more &&
        (total != result['total'] ||
            rows(result['tasks'])
                .any((f) => tasks.any((t) => t['id'] == f['id'])))) {
      return {...await read(false), 'reset': true};
    }
    return result;
  }

  @override
  Json toCache() => {
    'total': total,
    'busy': busy,
    'settings': settings,
    'tasks': tasks.take(90).toList(),
  };
  @override
  void apply(Json result, {bool more = false}) {
    if (result['reset'] == true) more = false;
    final fresh = rows(result['tasks']);
    // The desktop inserts new chats at the front. Offset pages can only be
    // combined while their boundaries refer to the same list.
    final resized = total != result['total'];
    total = result['total'];
    busy = result['busy'] == true;
    loaded = true;
    if (!more) {
      settings = result['settings'];
      final samePage =
          !resized &&
          tasks.length >= fresh.length &&
          fresh.indexed.every(
            (entry) => tasks[entry.$1]['id'] == entry.$2['id'],
          );
      if (samePage) {
        tasks.setRange(0, fresh.length, fresh);
        return;
      }
      tasks.clear();
    }
    tasks.addAll(fresh);
  }

  Future<void> chat([Json? task]) async {
    await Navigator.push(
      context,
      MaterialPageRoute<void>(builder: (_) => ChatPage(channel, initial: task)),
    );
    if (mounted) await refresh(silent: true);
  }

  Widget _workspace({bool servers = false, bool terminal = false}) =>
      FilledButton.tonalIcon(
        style: FilledButton.styleFrom(
          backgroundColor: Hn.wash,
          foregroundColor: Hn.green,
          minimumSize: const Size(0, 46),
          padding: const EdgeInsets.symmetric(horizontal: Hn.md),
        ),
        icon: Icon(
          terminal
              ? Icons.terminal
              : servers
              ? Icons.dns_outlined
              : Icons.folder_outlined,
        ),
        label: Text(
          terminal
              ? 'Терминал'
              : servers
              ? 'Серверы'
              : 'Файлы',
        ),
        onPressed: !channel.connected
            ? null
            : () async {
                await Navigator.push(
                  context,
                  MaterialPageRoute<void>(
                    builder: (_) => terminal
                        ? TerminalPage(
                            client: channel.client,
                            device: channel.device,
                            projectKey: channel.key,
                          )
                        : WorkspacePage(
                            client: channel.client,
                            device: channel.device,
                            projectKey: channel.key,
                            servers: servers,
                          ),
                  ),
                );
                if (mounted && !current) await refresh(silent: true);
              },
      );

  @override
  Widget build(BuildContext context) {
    final grant = channel.grant;
    if (grant == null) return _revoked;
    return Scaffold(
      appBar: AppBar(
        title: heading(channel.name),
        actions: [syncButton, channel.git(context)],
      ),
      floatingActionButton:
          canWrite && loaded && (!busy || grant['accessModes'] == true)
          ? FloatingActionButton.extended(
              onPressed: () => chat(),
              icon: const Icon(Icons.edit_outlined),
              label: const Text('Новый чат'),
              backgroundColor: _green,
              foregroundColor: Colors.white,
            )
          : null,
      body: SafeArea(
        child: RefreshIndicator(
          onRefresh: refresh,
          child: ListView(
            padding: const EdgeInsets.fromLTRB(16, 8, 16, 104),
            children: [
              banner,
              if (grant['workspace'] == true ||
                  grant['servers'] == true ||
                  (grant['access'] == 'project' && grant['terminal'] == true))
                Padding(
                  padding: const EdgeInsets.only(bottom: Hn.md),
                  child: Wrap(
                    spacing: Hn.xs,
                    runSpacing: Hn.xs,
                    children: [
                      if (grant['workspace'] == true)
                        _workspace(servers: false),
                      if (grant['servers'] == true) _workspace(servers: true),
                      if (grant['access'] == 'project' &&
                          grant['terminal'] == true)
                        _workspace(terminal: true),
                    ],
                  ),
                ),
              Text(
                'Чаты',
                style: Theme.of(context).textTheme.headlineMedium
                    ?.copyWith(fontWeight: FontWeight.bold),
              ),
              const SizedBox(height: 8),
              Text(
                group([
                  if (loaded) counted(total, 'задача', 'задачи', 'задач'),
                  channel.grant?['access'] == 'project'
                      ? 'Рабочая папка'
                      : 'Только чтение',
                  if (busy) 'Проект занят',
                ]),
                style: const TextStyle(color: _hint),
              ),
              if (busy)
                note(
                  grant['accessModes'] == true
                      ? 'Новые сообщения и задачи попадут в очередь проекта.'
                      : 'Открой активный чат, чтобы отправить сообщение в очередь.',
                ),
              if (loaded && tasks.isEmpty)
                note('В этом проекте пока нет доступных чатов.'),
              for (final item in tasks)
                Padding(
                  padding: const EdgeInsets.only(top: 12),
                  child: Card(
                    child: ListTile(
                      onTap: channel.connected ? () => chat(item) : null,
                      contentPadding: const EdgeInsets.symmetric(
                        horizontal: 16,
                        vertical: 4,
                      ),
                      leading: statusIcon(item['state']),
                      trailing: const Icon(Icons.chevron_right, size: 19),
                      title: Text(
                        word(item['title']),
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: Hn.row,
                      ),
                      subtitle: Text(
                        group([
                          item['id'],
                          stateOf(item),
                          if (item['queue'] != 0) 'Очередь ${item['queue']}',
                          item['current'],
                          item['last'],
                        ]),
                        maxLines: 3,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ),
                ),
              if (tasks.length < total)
                TextButton(
                  onPressed: loading ? null : () => refresh(more: true),
                  child: const Text('Ещё чаты'),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class ChatPage extends _Screen {
  const ChatPage(
    super.channel, {
    super.key,
    this.initial,
    this.picker = pickChatFiles,
  });
  final Json? initial;
  final ChatPicker picker;
  @override
  State<ChatPage> createState() => _ChatState();
}

class _ChatState extends _Watching<ChatPage> {
  @override
  String? get watchedTask => id;
  @override
  bool get hasTarget => id != null;
  @override
  int get seconds => 4;
  final editor = TextEditingController();
  late final scroll = ScrollController(
    onDetach: (position) {
      if (id != null && channel.connected && position.hasContentDimensions) {
        channel.memory.position(
          id,
          position.extentAfter < 90 ? null : position.pixels,
        );
      }
    },
  );
  final history = <int, Json>{};
  final tiles = <int, Widget>{};
  String? _pending;
  double? _restoreOffset;
  @override
  bool restore(SavedView saved) =>
      super.restore(saved) &&
      saved.data['task']?['version'] == widget.initial?['version'] &&
      saved.data['task']?['control'] == widget.initial?['control'];

  String? id;
  final settings = ChatSettings();
  String get mode => settings.mode;
  String? _access;
  bool get supportsAccess => channel.grant?['accessModes'] == true;
  bool get projectAccess => channel.grant?['access'] == 'project';
  bool get fullAllowed =>
      supportsAccess && projectAccess && channel.grant?['fullAccess'] == true;
  String get access =>
      _access ??
      (task['access'] == 'read' || !projectAccess ? 'read' : 'project');
  final files = <ChatFile>[];
  final _thumbnails = _Thumbnails();
  bool picking = false;
  double? uploading;
  Json snapshot = {};
  Json get task => snapshot['task'] ?? widget.initial ?? {};
  bool get active => ['active', 'waiting'].contains(task['state']);
  bool get queue =>
      active || (supportsAccess && channel.grant?['busy'] == true);
  bool get acceptsMessages =>
      id == null ||
      snapshot['task']?['control'] == true ||
      snapshot['task']?['canSend'] == true;
  bool get canAct =>
      !sending &&
      !picking &&
      channel.connected &&
      canWrite &&
      snapshot['task']?['control'] == true;
  bool get canSend =>
      !sending &&
      !picking &&
      channel.connected &&
      acceptsMessages &&
      task['canSend'] != false &&
      (access != 'full' || fullAllowed) &&
      (id == null
          ? (supportsAccess || channel.grant?['busy'] != true)
          : canWrite);
  @override
  void initState() {
    id = widget.initial?['id'];
    if (id != null && channel.connected) {
      final saved = channel.memory.get(id);
      if (saved != null && saved.revision == _revision()) {
        _restoreOffset = saved.offset;
      }
    }
    super.initState();
  }

  @override
  void dispose() {
    scroll.dispose();
    editor.dispose();
    super.dispose();
  }

  void toBottom() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && scroll.hasClients) {
        scroll.jumpTo(scroll.position.maxScrollExtent);
      }
    });
  }

  @override
  Future<Json> read(bool more) => channel.call('chat', {
    'task': id,
    if (!more) 'watch': true,
    if (more && history.isNotEmpty)
      'before': history.keys.reduce((a, b) => a < b ? a : b),
  });

  @override
  Json toCache() {
    final indices = history.keys.toList()..sort();
    final recent = indices.skip(indices.length > 54 ? indices.length - 54 : 0);
    return {
      ...snapshot,
      'before': recent.firstOrNull ?? 0,
      'messages': [for (final index in recent) history[index]],
    };
  }

  @override
  void apply(Json resp, {bool more = false}) {
    final follow = !scroll.hasClients || scroll.position.extentAfter < 90;
    if (!more) {
      snapshot = resp;
      if (!fullAllowed && _access == 'full') _access = null;
      _pending = null;
      final start = resp['before'] as int? ?? 0;
      if (start > 0 && !history.containsKey(start - 1)) {
        history.clear();
        tiles.clear();
      }
      final end = start + rows(resp['messages']).length;
      history.removeWhere((i, _) => i >= end);
      tiles.removeWhere((i, _) => i >= end);
    }
    for (final msg in rows(resp['messages'])) {
      final index = msg['index'] as int;
      if (!mapEquals(history[index], msg)) {
        history[index] = msg;
        tiles[index] = KeyedSubtree(key: ValueKey(index), child: message(msg));
      }
    }
    if (!more && _restoreOffset != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || !scroll.hasClients || _restoreOffset == null) return;
        scroll.jumpTo(
          _restoreOffset!.clamp(0, scroll.position.maxScrollExtent).toDouble(),
        );
        _restoreOffset = null;
      });
    } else if (!more && follow) {
      toBottom();
    }
  }

  Future<void> pickFiles() async {
    if (sending || picking) return;
    if (channel.grant?['media'] != true) {
      feedback('Обнови Herness на компьютере для отправки вложений.');
      return;
    }
    if (files.length >= maxChatFiles) {
      feedback('В одном сообщении может быть до 6 вложений.');
      return;
    }
    _dialog = true;
    try {
      final source = await _chooseFiles(context);
      if (source == null || !mounted || channel.grant?['media'] != true) return;
      setState(() => picking = true);
      final picks = await widget.picker(source, maxChatFiles - files.length);
      if (!mounted || channel.grant?['media'] != true || picks.isEmpty) return;
      final staged = await stageChatFiles(files, picks);
      if (mounted && channel.grant?['media'] == true) files.addAll(staged);
    } catch (e) {
      if (mounted && channel.grant != null) {
        feedback(
          e is String
              ? e
              : 'Не удалось прочитать вложение. Попробуй выбрать файл ещё раз.',
        );
      }
    } finally {
      _dialog = false;
      if (mounted) setState(() => picking = false);
    }
  }

  Future<void> send() async {
    final text = editor.text.trim();
    if (!canSend || text.isEmpty && files.isEmpty) return;
    final chosen = access, version = task['version'];
    if (chosen == 'full') {
      _dialog = true;
      final confirmed = fullAllowed && await _confirmFull();
      _dialog = false;
      if (!confirmed ||
          !mounted ||
          !canSend ||
          !fullAllowed ||
          chosen != access ||
          version != task['version']) {
        return;
      }
    }
    await act('send', {
      'version': version,
      'mode': mode,
      ...settings.params,
      if (supportsAccess) 'access': chosen,
      if (chosen == 'full') 'confirmFull': true,
      'text': text,
    });
  }

  Future<void> act(String action, Json params) async {
    if (action == 'send' ? !canSend : !canAct) return;
    generation++;
    final draft = editor.value;
    setState(() {
      loading = current = false;
      sending = true;
      error = '';
      if (action == 'send') {
        _pending = word(params['text']).isEmpty
            ? counted(files.length, 'вложение', 'вложения', 'вложений')
            : params['text'];
        if (files.isNotEmpty) uploading = 0;
        editor.clear();
        toBottom();
      }
    });
    channel.memory.forget(null);
    if (id != null) channel.memory.forget(id);
    try {
      if (action == 'send' && files.isNotEmpty) {
        void checkAccess() {
          if (!mounted ||
              channel.grant?['media'] != true ||
              params['access'] == 'full' && !fullAllowed ||
              params.containsKey('access') && !supportsAccess) {
            throw 'Права изменились. Проверь доступ к проекту.';
          }
        }

        params['attachments'] = await uploadChatFiles(
          files,
          id,
          (action, data) {
            checkAccess();
            return channel.call(action, data);
          },
          (progress) {
            if (mounted) setState(() => uploading = progress);
          },
        );
        checkAccess();
      }
      final result = await channel.call(action, {'task': id, ...params});
      if (!mounted) return;
      if (action == 'send') {
        files.clear();
        if (_access == 'full') _access = null;
        id = result['id'];
        if (result['queued'] == true) {
          _pending = null;
          feedback('Добавлено в очередь этого чата');
        }
      }
    } catch (e) {
      if (mounted && channel.grant != null) {
        if (action == 'send') {
          _pending = null;
          editor.value = draft;
        }
        feedback(e.toString());
      }
    } finally {
      if (mounted) {
        setState(() {
          sending = false;
          uploading = null;
        });
        await refresh(silent: true);
      }
    }
  }

  Future<void> answer(Json question) async {
    _dialog = true;
    final data = await showModalBottomSheet<Json>(
      context: context,
      useSafeArea: true,
      isScrollControlled: true,
      showDragHandle: true,
      builder: (_) => ListenableBuilder(
        listenable: Listenable.merge([channel.client, _validated]),
        builder: (_, _) => channel.grant == null
            ? note('Доступ отозван на компьютере.', problem: true)
            : question['run'] != snapshot['question']?['run'] ||
                  question['id'] != snapshot['question']?['id']
            ? note('Вопрос изменился на компьютере.', problem: true)
            : Questions(rows(question['fields']), connected: canAct),
      ),
    );
    _dialog = false;
    if (data != null &&
        mounted &&
        question['run'] == snapshot['question']?['run'] &&
        question['id'] == snapshot['question']?['id']) {
      await act('answer', {
        'run': question['run'],
        'id': question['id'],
        ...data,
      });
    }
  }

  Future<void> stop() async {
    _dialog = true;
    final run = snapshot['run'];
    final ok = await showDialog<bool>(
      context: context,
      builder: (ctx) => ListenableBuilder(
        listenable: Listenable.merge([channel.client, _validated]),
        builder: (ctx, _) => AlertDialog(
          title: const Text('Остановить задачу?'),
          content: const Text('Изменённые файлы останутся на компьютере.'),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(ctx, false),
              child: const Text('Продолжить работу'),
            ),
            FilledButton(
              onPressed: canAct && run == snapshot['run']
                  ? () => Navigator.pop(ctx, true)
                  : null,
              child: const Text('Остановить'),
            ),
          ],
        ),
      ),
    );
    _dialog = false;
    if (ok == true && mounted && run == snapshot['run']) {
      await act('stop', {'run': run});
    }
  }

  Future<void> _openProjectFile(String path) async {
    final link = channel;
    if (!link.connected || link.grant?['workspace'] != true) {
      final message = !link.connected
          ? 'Подключись к компьютеру, чтобы открыть файл.'
          : 'Разреши доступ к файлам этого проекта для телефона в разделе «Компьютеры».';
      ScaffoldMessenger.of(context)
        ..hideCurrentSnackBar()
        ..showSnackBar(SnackBar(content: Text(message)));
      return;
    }
    FocusScope.of(context).unfocus();
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => WorkspacePage(
          client: link.client,
          device: link.device,
          projectKey: link.key,
          servers: false,
          initialFile: path,
        ),
      ),
    );
  }

  Widget message(Json msg) {
    final mine = msg['role'] == 'user';
    return Align(
      alignment: mine ? Alignment.centerRight : Alignment.centerLeft,
      child: Container(
        margin: EdgeInsets.only(
          top: 12,
          left: mine ? 30 : 0,
          right: mine ? 0 : 14,
        ),
        padding: const EdgeInsets.all(16),
        decoration: BoxDecoration(
          color: mine ? Hn.wash : Colors.white,
          borderRadius: Hn.card,
        ),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              group([
                mine
                    ? 'Ты'
                    : msg['review'] == true
                    ? 'Ревью'
                    : 'Codex',
                msg['step'],
                if (msg['model'] != 'Codex') msg['model'],
                msg['time'],
              ]),
              style: const TextStyle(
                fontSize: 12,
                color: _hint,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 5),
            if (word(msg['text']).isNotEmpty)
              if (mine)
                SelectableText(word(msg['text']), style: Hn.body)
              else
                ChatMarkdown(
                  text: word(msg['text']),
                  onProjectFile: _openProjectFile,
                ),
            for (final (index, media) in rows(msg['media']).indexed)
              if (id != null)
                _ChatAttachment(
                  key: ValueKey((id, index, media['id'])),
                  channel: channel,
                  task: id!,
                  media: media,
                  queue: _thumbnails,
                ),
          ],
        ),
      ),
    );
  }

  Widget progress() {
    final events = rows(snapshot['rows']);
    final steps = [...rows(snapshot['steps']), ...rows(snapshot['plan'])];
    if (events.isEmpty && steps.isEmpty) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Card(
        child: ExpansionTile(
          initiallyExpanded: active,
          maintainState: true,
          title: const Text(
            'Ход работы',
            style: TextStyle(fontWeight: FontWeight.w600),
          ),
          leading: const Icon(Icons.monitor_heart_outlined, color: _green),
          children: [
            for (final step in steps)
              ListTile(
                dense: true,
                leading: statusIcon(step['state'] ?? step['status']),
                title: Text(word(step['title'] ?? step['step'])),
                subtitle: Text(group([step['model'], stateOf(step)])),
              ),
            for (final event in events.indexed) eventTile(event.$2, event.$1),
          ],
        ),
      ),
    );
  }

  Widget eventTile(Json event, int index) {
    final files = (event['files'] as List? ?? []).whereType<String>();
    final details = [
      word(event['detail']),
      ...files,
    ].where((s) => s.isNotEmpty).join('\n');
    final title = Text(
      word(event['text']).isNotEmpty
          ? event['text']
          : ({'command': 'Команда', 'search': 'Поиск'}[event['type']] ??
                'Действие'),
    );
    if (details.isEmpty) {
      return ListTile(
        dense: true,
        title: title,
        leading: statusIcon(event['state']),
      );
    }
    return ExpansionTile(
      key: ValueKey((index, details)),
      dense: true,
      title: title,
      leading: Icon(event['type'] == 'command' ? Icons.terminal : Icons.search),
      children: [
        Container(
          width: double.infinity,
          color: _bg,
          padding: const EdgeInsets.all(16),
          child: SelectableText(
            details,
            style: const TextStyle(fontFamily: 'monospace', fontSize: 13),
          ),
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    if (channel.grant == null) return _revoked;
    final indices = history.keys.toList()..sort();
    final question = snapshot['question'];
    final partial = word(snapshot['partial']);
    final queued = task['queue'] ?? 0;
    final media = MediaQuery.of(context);
    final keyboard = media.viewInsets.bottom > 0;
    final available =
        media.size.height - media.viewInsets.bottom - media.padding.vertical;
    final compact = available < 440;
    final narrow = available < 260;
    final canStop = canAct && active && word(snapshot['run']).isNotEmpty;
    final stopButton = IconButton(
      tooltip: 'Остановить задачу',
      onPressed: stop,
      icon: const Icon(Icons.stop_circle_outlined, color: Hn.error),
    );
    final status = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16),
      child: Row(
        children: [
          Expanded(
            child: Text(
              group([
                channel.name,
                stateOf(task),
                task['current'],
                if (queued != 0) 'В очереди $queued',
              ]),
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: const TextStyle(color: _hint),
            ),
          ),
          if (canStop) stopButton,
        ],
      ),
    );
    final modeButton = RunSettingsButton(
      info: id != null && snapshot['settings']?['taskInfo'] == true
          ? () => channel.call('taskInfo', {'task': id})
          : null,
      settings: settings,
      data: snapshot['settings'] ?? channel.memory.get(null)?.data['settings'],
      compact: compact,
    );
    final attachButton = IconButton(
      tooltip: 'Прикрепить',
      onPressed: sending || picking ? null : pickFiles,
      icon: picking
          ? const SizedBox.square(
              dimension: 18,
              child: CircularProgressIndicator(strokeWidth: 2),
            )
          : const Icon(Icons.attach_file),
    );
    final sendButton = ValueListenableBuilder(
      valueListenable: editor,
      builder: (_, value, _) => IconButton.filled(
        tooltip: queue ? 'В очередь' : 'Отправить',
        onPressed: canSend && (value.text.trim().isNotEmpty || files.isNotEmpty)
            ? send
            : null,
        icon: sending
            ? const SizedBox.square(
                dimension: 18,
                child: CircularProgressIndicator(strokeWidth: 2),
              )
            : Icon(queue ? Icons.schedule : Icons.arrow_upward),
      ),
    );
    return Scaffold(
      appBar: AppBar(
        title: heading(id ?? 'Новый чат'),
        actions: [
          if (narrow && canStop) stopButton,
          if (narrow && question != null)
            IconButton(
              tooltip: 'Ответить на вопрос',
              onPressed: canAct ? () => answer(question) : null,
              icon: const Icon(Icons.forum_outlined),
            ),
          if (!narrow || !keyboard) ...[syncButton, channel.git(context)],
          if (keyboard)
            IconButton(
              tooltip: 'Скрыть клавиатуру',
              onPressed: () => FocusManager.instance.primaryFocus?.unfocus(),
              icon: const Icon(Icons.keyboard_hide_outlined),
            ),
        ],
      ),
      body: SafeArea(
        child: Column(
          children: [
            if (!compact) banner,
            if (!narrow) status,
            Expanded(
              child: SingleChildScrollView(
                controller: scroll,
                padding: const EdgeInsets.fromLTRB(16, 4, 16, 16),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    if (id == null && _pending == null)
                      note('Задачу выполнит выбранный компьютер.')
                    else ...[
                      if (indices.isNotEmpty && indices.first > 0)
                        TextButton(
                          onPressed: loading ? null : () => refresh(more: true),
                          child: const Text('Предыдущие сообщения'),
                        ),
                      for (final i in indices) tiles[i]!,
                      progress(),
                      if (partial.isNotEmpty)
                        message({
                          'role': 'assistant',
                          'text': partial,
                          'model': task['model'],
                        }),
                      if (word(snapshot['error']).isNotEmpty)
                        note(snapshot['error'], problem: true),
                      if (task['canSend'] == false)
                        note(
                          queued == 10
                              ? 'Очередь заполнена. Дождись выполнения одного из сообщений.'
                              : 'Пока компьютер не принимает новые сообщения. Черновик останется в чате.',
                        )
                      else if (snapshot['task']?['control'] == false)
                        note(
                          acceptsMessages
                              ? 'Можно добавить сообщение в очередь. Для управления текущим запуском проверь права телефона на компьютере.'
                              : 'Управляй этим запуском на компьютере.',
                        ),
                    ],
                    if (_pending != null)
                      message({
                        'role': 'user',
                        'text': _pending,
                        'step': sending ? 'Отправляется…' : 'Отправлено',
                      }),
                    if (compact) banner,
                  ],
                ),
              ),
            ),
            if (!narrow && question != null)
              FilledButton.icon(
                onPressed: canAct ? () => answer(question) : null,
                icon: const Icon(Icons.forum_outlined),
                label: const Text('Ответить на вопрос'),
              ),
            if (acceptsMessages || _pending != null)
              Padding(
                key: const ValueKey('composer'),
                padding: compact
                    ? const EdgeInsets.symmetric(horizontal: 6)
                    : const EdgeInsets.fromLTRB(16, 8, 16, 12),
                child: Card(
                  child: Column(
                    children: [
                      if (files.isNotEmpty)
                        _DraftFiles(
                          channel: channel,
                          files: files,
                          narrow: narrow,
                          uploading: uploading,
                          remove: sending || picking
                              ? null
                              : (file) => setState(() => files.remove(file)),
                        ),
                      TextField(
                        controller: editor,
                        readOnly: sending,
                        keyboardType: TextInputType.multiline,
                        minLines: 1,
                        maxLines: narrow
                            ? 1
                            : compact
                            ? 2
                            : 4,
                        maxLength: 12000,
                        decoration: InputDecoration(
                          counterText: '',
                          border: InputBorder.none,
                          filled: false,
                          enabledBorder: InputBorder.none,
                          focusedBorder: InputBorder.none,
                          contentPadding: compact
                              ? const EdgeInsets.symmetric(
                                  horizontal: 8,
                                  vertical: 6,
                                )
                              : const EdgeInsets.fromLTRB(16, 14, 16, 6),
                          prefixIcon: compact
                              ? Row(
                                  mainAxisSize: MainAxisSize.min,
                                  children: [
                                    attachButton,
                                    modeButton,
                                    if (supportsAccess) _accessButton(),
                                  ],
                                )
                              : null,
                          suffixIcon: compact ? sendButton : null,
                          hintText: queue
                              ? 'В очередь этого чата…'
                              : 'Напиши задачу…',
                        ),
                      ),
                      if (!compact)
                        Row(
                          children: [
                            attachButton,
                            Expanded(child: modeButton),
                            if (supportsAccess) _accessButton(),
                            sendButton,
                            const SizedBox(width: 6),
                          ],
                        ),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }

  static const _accessLabels = {
    'read': 'Только чтение',
    'project': 'Рабочая папка',
    'full': 'Полный доступ',
  };

  Widget _accessButton() => IconButton(
    tooltip: 'Права · ${_accessLabels[access]}',
    icon: Icon(switch (access) {
      'full' => Icons.lock_open,
      'project' => Icons.folder_outlined,
      _ => Icons.visibility_outlined,
    }, color: access == 'full' ? Hn.warning : Hn.green),
    onPressed: sending
        ? null
        : () async {
            _dialog = true;
            final result = await showModalBottomSheet<String>(
              context: context,
              useSafeArea: true,
              showDragHandle: true,
              isScrollControlled: true,
              builder: (context) => ListenableBuilder(
                listenable: channel.client,
                builder: (_, _) => SafeArea(
                  child: SingleChildScrollView(
                    padding: const EdgeInsets.only(bottom: Hn.sm),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        const Text(
                          'Права на следующий запуск',
                          style: Hn.subtitle,
                        ),
                        for (final (key, enabled, detail) in [
                          ('read', true, 'Изучать файлы без изменений'),
                          ('project', projectAccess, 'Менять файлы в проекте'),
                          (
                            'full',
                            fullAllowed,
                            'Работать за пределами проекта. Потребуется подтверждение',
                          ),
                        ])
                          ListTile(
                            enabled: supportsAccess && enabled,
                            title: Text(_accessLabels[key]!),
                            subtitle: Text(detail),
                            trailing: access == key
                                ? const Icon(Icons.check, color: Hn.green)
                                : null,
                            onTap: () => Navigator.pop(context, key),
                          ),
                        if (!fullAllowed)
                          note(
                            'На компьютере открой «Компьютеры» → этот телефон → «Проекты и права». Включи «Запись» и «Полный доступ Codex».',
                          ),
                      ],
                    ),
                  ),
                ),
              ),
            );
            _dialog = false;
            if (!mounted ||
                result == null ||
                !supportsAccess ||
                result == 'full' && !fullAllowed ||
                result == 'project' && !projectAccess) {
              return;
            }
            setState(() => _access = result);
          },
  );

  Future<bool> _confirmFull() async =>
      await showDialog<bool>(
        context: context,
        builder: (context) => ListenableBuilder(
          listenable: channel.client,
          builder: (_, _) => AlertDialog(
            scrollable: true,
            title: const Text('Разрешить полный доступ?'),
            content: Text(
              fullAllowed
                  ? 'Для этого задания в «${channel.name}» Codex сможет выполнять команды и изменять файлы на компьютере за пределами проекта. Разрешение действует один раз.'
                  : 'Доступ отозван на компьютере.',
            ),
            actions: [
              TextButton(
                onPressed: () => Navigator.pop(context, false),
                child: const Text('Отмена'),
              ),
              FilledButton(
                onPressed: fullAllowed && canSend
                    ? () => Navigator.pop(context, true)
                    : null,
                child: const Text('Разрешить один раз'),
              ),
            ],
          ),
        ),
      ) ??
      false;
}

class Questions extends StatefulWidget {
  final List<Json> fields;
  final bool connected;
  const Questions(this.fields, {super.key, this.connected = true});
  @override
  State<Questions> createState() => _QuestionsState();
}

class _QuestionsState extends State<Questions> {
  late final answers = List<dynamic>.filled(widget.fields.length, null);
  late final typed = List<String>.filled(widget.fields.length, '');
  @override
  Widget build(BuildContext context) {
    final valid = answers.every((a) => a is int || word(a).trim().isNotEmpty);
    return Padding(
      padding: EdgeInsets.only(bottom: MediaQuery.viewInsetsOf(context).bottom),
      child: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              for (final entry in widget.fields.indexed)
                field(entry.$1, entry.$2),
              if (!widget.connected)
                note(
                  'Нет связи. Дождись подключения, чтобы отправить ответ.',
                  problem: true,
                ),
              FilledButton(
                onPressed: valid && widget.connected
                    ? () => Navigator.pop(context, {'answers': answers})
                    : null,
                child: const Text('Отправить ответ'),
              ),
              TextButton(
                onPressed: !widget.connected
                    ? null
                    : () => Navigator.pop(context, {'decline': true}),
                child: const Text('Отклонить'),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget field(int index, Json field) {
    final choices = (field['choices'] as List).whereType<String>().toList();
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        Text(
          word(field['question']),
          style: Theme.of(context).textTheme.titleMedium,
        ),
        for (final choice in choices.indexed)
          ListTile(
            contentPadding: EdgeInsets.zero,
            leading: Icon(
              answers[index] == choice.$1
                  ? Icons.radio_button_checked
                  : Icons.radio_button_off,
              color: _green,
            ),
            title: Text(choice.$2),
            onTap: () => setState(() => answers[index] = choice.$1),
          ),
        if (choices.isEmpty || field['other'] == true)
          TextField(
            maxLines: 3,
            minLines: 1,
            maxLength: 4000,
            decoration: const InputDecoration(hintText: 'Свой ответ'),
            onTap: () => setState(() => answers[index] = typed[index]),
            onChanged: (v) => setState(() => answers[index] = typed[index] = v),
          ),
        const SizedBox(height: 14),
      ],
    );
  }
}
