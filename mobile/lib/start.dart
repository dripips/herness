import 'package:flutter/material.dart';

import 'client.dart';
import 'relay.dart';
import 'theme.dart';

const _paper = Hn.soft, _green = Hn.green, _muted = Hn.muted, _rust = Hn.error;
const _gap = SizedBox(height: Hn.md);
const _heading = Hn.titleLarge;
const _note = Hn.note;
typedef OpenProjectCallback = void Function(
  BuildContext context,
  String device,
  Json project,
);

String _code(String id) => id.length < 16
    ? ''
    : '${id.substring(0, 8)} · ${id.substring(id.length - 8)}';

String _route(Companion client, String device) => client.local(device)
    ? 'Локальная сеть'
    : client.realtimeFor(device)
    ? 'Relay · WebSocket'
    : 'Relay · по таймеру';

String _available(int visible, Object? total) =>
    total is int && total >= visible
    ? 'Доступно $visible из $total'
    : counted(visible, 'проект', 'проекта', 'проектов');

class _Logo extends CustomPainter {
  const _Logo();
  @override
  void paint(Canvas canvas, Size size) {
    canvas.scale(size.width / 35, size.height / 32);
    final mark = Path()
      ..moveTo(0, 26)
      ..lineTo(9, 5)
      ..lineTo(16, 5)
      ..lineTo(7, 26)
      ..close()
      ..moveTo(10, 26)
      ..lineTo(15, 14)
      ..lineTo(22, 14)
      ..lineTo(17, 26)
      ..close()
      ..moveTo(19, 26)
      ..lineTo(28, 5)
      ..lineTo(35, 5)
      ..lineTo(26, 26)
      ..close();
    canvas.drawPath(mark, Paint()..color = _green);
  }

  @override
  bool shouldRepaint(_Logo oldDelegate) => false;
}

Widget _panel(Widget child, {double padding = Hn.md}) => Card(
  color: Colors.white,
  elevation: 0,
  margin: const EdgeInsets.only(bottom: 12),
  shape: const RoundedRectangleBorder(borderRadius: Hn.card),
  clipBehavior: Clip.antiAlias,
  child: Padding(padding: EdgeInsets.all(padding), child: child),
);

Widget _list(List<Widget> children, {Future<void> Function()? refresh}) {
  final list = ListView(
    padding: const EdgeInsets.fromLTRB(16, 12, 16, 24),
    physics: const AlwaysScrollableScrollPhysics(),
    keyboardDismissBehavior: ScrollViewKeyboardDismissBehavior.onDrag,
    children: children,
  );
  return SafeArea(
    child: Align(
      alignment: Alignment.topCenter,
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 620),
        child: refresh == null
            ? list
            : RefreshIndicator(color: _green, onRefresh: refresh, child: list),
      ),
    ),
  );
}

Widget _symbol(IconData icon, {bool online = true}) => Container(
  width: 44,
  height: 44,
  decoration: BoxDecoration(
    borderRadius: Hn.radius,
    color: online ? Hn.wash : Hn.fill,
  ),
  child: Icon(icon, color: online ? _green : _muted, size: 22),
);

Future<bool> _confirm(
  BuildContext context,
  String title,
  String message,
  String action,
) async {
  return await showDialog<bool>(
        context: context,
        builder: (context) => AlertDialog(
          scrollable: true,
          title: Text(title),
          content: Text(message),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('Отмена'),
            ),
            TextButton(
              onPressed: () => Navigator.pop(context, true),
              child: Text(action, style: const TextStyle(color: _rust)),
            ),
          ],
        ),
      ) ==
      true;
}

Future<void> _update(BuildContext context, Future<void> Function() work) async {
  try {
    await work();
  } catch (e) {
    if (context.mounted) {
      ScaffoldMessenger.of(context).showSnackBar(
        SnackBar(
          content: Text(
            e is RelayException ? e.message : 'Не удалось сохранить изменения. Проверь связь и повтори попытку.',
          ),
        ),
      );
    }
  }
}

class StartPage extends StatelessWidget {
  const StartPage({super.key, required this.client, required this.openProject});
  final Companion client;
  final OpenProjectCallback openProject;

  void _edit(BuildContext context, {bool invitation = false}) {
    Navigator.push(
      context,
      MaterialPageRoute<void>(
        builder: (_) => Scaffold(
          backgroundColor: _paper,
          appBar: AppBar(
            backgroundColor: _paper,
            title: Text(invitation ? 'Новый компьютер' : 'Настройки Relay'),
          ),
          body: _Setup(client: client, invitation: invitation, pushed: true),
        ),
      ),
    );
  }

  Widget _device(BuildContext context, Json peer) {
    final id = word(peer['id']);
    final online = client.online(id);
    final hello = client.presence[id];
    final platform = word(hello?['platform']);
    final projects = client.projects(id);
    final waiting = projects.any(
      (p) => rows(p['events']).any((t) => t['state'] == 'waiting'),
    );
    final name = word(peer['name']);
    return _panel(
      ListTile(
        leading: _symbol(
          platform == 'Windows'
              ? Icons.desktop_windows_outlined
              : Icons.laptop_mac,
          online: online,
        ),
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
        title: Text(name, style: Hn.row),
        subtitle: Text(
          [
            if (platform.isNotEmpty) platform,
            if (online) _route(client, id) else 'Нет связи',
            if (online && waiting) 'Нужен ответ',
            if (online) _available(projects.length, hello?['totalProjects']),
          ].join(' · '),
          style: TextStyle(color: online ? _green : _muted, fontSize: 13),
        ),
        trailing: const Icon(Icons.chevron_right, color: _muted),
        onTap: () => Navigator.push(
          context,
          MaterialPageRoute<void>(
            builder: (_) => _Projects(
              client: client,
              device: id,
              name: name,
              openProject: openProject,
            ),
          ),
        ),
      ),
      padding: 0,
    );
  }

  Widget _home(BuildContext context) {
    final pending = client.pending;
    final devices = client.devices;
    return _list([
      const Text('Компьютеры', style: _heading),
      const SizedBox(height: 5),
      Wrap(
        spacing: 8,
        runSpacing: 4,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(Uri.tryParse(client.address)?.authority ?? '', style: _note),
          if (client.failure.isEmpty && devices.isEmpty)
            Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(
                  Icons.circle,
                  size: 7,
                  color: client.realtime ? _green : _muted,
                ),
                const SizedBox(width: 5),
                Text(
                  client.realtime ? 'В реальном времени' : 'По таймеру',
                  style: Hn.label.copyWith(
                    color: client.realtime ? _green : _muted,
                  ),
                ),
              ],
            ),
        ],
      ),
      _gap,
      if (client.failure.isNotEmpty)
        _panel(
          Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(client.failure, style: const TextStyle(color: _rust)),
              TextButton.icon(
                onPressed: client.signInRequired
                    ? () => _edit(context)
                    : client.tick,
                icon: Icon(client.signInRequired ? Icons.login : Icons.refresh),
                label: Text(client.signInRequired ? 'Войти снова' : 'Обновить'),
              ),
            ],
          ),
        ),
      for (final peer in devices) _device(context, peer),
      if (pending != null)
        _panel(
          Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              const Text(
                'Ждём подтверждения',
                style: TextStyle(fontWeight: FontWeight.w600, fontSize: 18),
              ),
              const SizedBox(height: 8),
              const Text(
                'На компьютере сверь код телефона и нажми «Подтвердить устройство».',
                style: _note,
              ),
              _gap,
              Text(
                _code(client.id),
                style: const TextStyle(
                  fontFamily: 'monospace',
                  fontWeight: FontWeight.w600,
                  fontSize: 17,
                  color: _green,
                ),
              ),
              const SizedBox(height: 6),
              TextButton(
                onPressed: () => _update(context, client.cancelPair),
                child: const Text('Отменить запрос'),
              ),
            ],
          ),
        )
      else ...[
        if (devices.isEmpty)
          _panel(
            Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                _symbol(Icons.devices_outlined),
                _gap,
                const Text(
                  'Свяжи телефон с компьютером',
                  style: TextStyle(fontSize: 18, fontWeight: FontWeight.w600),
                ),
                const SizedBox(height: 7),
                const Text(
                  'В Herness на компьютере открой «Компьютеры» и нажми «Создать приглашение». Вставь код здесь в течение 10 минут.',
                  style: _note,
                ),
              ],
            ),
          ),
        FilledButton.icon(
          style: FilledButton.styleFrom(
            backgroundColor: _green,
            minimumSize: const Size(0, 52),
          ),
          onPressed: () => _edit(context, invitation: true),
          icon: const Icon(Icons.add),
          label: const Text('Добавить компьютер'),
        ),
      ],
      _gap,
      _panel(
        SwitchListTile.adaptive(
          value: client.searchLan,
          onChanged: (enabled) =>
              _update(context, () => client.setSearchLan(enabled)),
          title: const Text('Локальная сеть', style: Hn.row),
          subtitle: Text(
            client.searchLan
                ? 'Искать связанные компьютеры в этой сети. Если компьютер недоступен напрямую, подключаться через Relay.'
                : 'Подключаться только через Relay.',
            style: _note,
          ),
        ),
        padding: 0,
      ),
      if (client.searchLan && client.lanNotice.isNotEmpty)
        Text(client.lanNotice, style: Hn.note.copyWith(color: Hn.warning)),
    ], refresh: client.tick);
  }

  @override
  Widget build(BuildContext context) => _VisiblePage(
    client: client,
    builder: (context) => Scaffold(
      backgroundColor: _paper,
      appBar: AppBar(
        backgroundColor: _paper,
        centerTitle: false,
        titleSpacing: 16,
        title: const Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            CustomPaint(size: Size(31, 28), painter: _Logo()),
            SizedBox(width: 9),
            Text(
              'Herness',
              style: TextStyle(
                fontSize: 21,
                fontWeight: FontWeight.w700,
                letterSpacing: -.6,
              ),
            ),
          ],
        ),
        actions: [
          if (client.ready && client.address.isNotEmpty)
            IconButton(
              onPressed: () => _edit(context),
              icon: const Icon(Icons.tune),
              tooltip: 'Настройки Relay',
            ),
          const SizedBox(width: 8),
        ],
      ),
      body: !client.ready
          ? const Center(child: CircularProgressIndicator(color: _green))
          : client.address.isEmpty
          ? _Setup(client: client)
          : _home(context),
    ),
  );
}

class _Setup extends StatefulWidget {
  const _Setup({
    required this.client,
    this.invitation = false,
    this.pushed = false,
  });
  final Companion client;
  final bool invitation, pushed;
  @override
  State<_Setup> createState() => _SetupState();
}

class _SetupState extends State<_Setup> {
  late final address = TextEditingController(text: widget.client.address);
  final input = TextEditingController();
  late final login = TextEditingController(text: widget.client.relay.loginName);
  late bool password = widget.client.address.isEmpty || login.text.isNotEmpty;
  bool reveal = false;
  String error = '';
  bool busy = false;

  @override
  void dispose() {
    address.dispose();
    input.dispose();
    login.dispose();
    super.dispose();
  }

  Future<void> _submit({bool reset = false}) async {
    if (busy) return;
    FocusScope.of(context).unfocus();
    final client = widget.client;
    final url = address.text.trim();
    final different =
        client.address.isNotEmpty &&
        url.replaceFirst(RegExp(r'/$'), '') != client.address;
    if (reset || (!widget.invitation && different)) {
      final ok = await _confirm(
        context,
        reset ? 'Отключить Relay?' : 'Сменить сервер?',
        'Связи с компьютерами на телефоне будут удалены. Для повторного подключения понадобятся новые приглашения. Доступ на самих компьютерах можно отозвать в Herness.',
        reset ? 'Отключить' : 'Сменить сервер',
      );
      if (!ok || !mounted) return;
    }
    setState(() {
      busy = true;
      error = '';
    });
    try {
      if (reset) {
        await client.reset();
      } else if (widget.invitation) {
        await client.join(input.text.trim());
      } else if (password) {
        await client.signIn(url, login.text, input.text);
      } else {
        await client.configure(url, input.text.trim());
      }
      if (mounted && widget.pushed) Navigator.pop(context);
    } catch (e) {
      if (mounted) {
        setState(
          () => error = e is RelayException
              ? e.message
              : e is String
              ? e
              : 'Не удалось подключиться. Проверь данные и повтори попытку.',
        );
      }
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final pairing = widget.invitation;
    return PopScope(
      canPop: !busy,
      child: _list([
        if (!widget.pushed) ...[
          const Text('Подключение', style: _heading),
          const SizedBox(height: 6),
          const Text(
            'Войди в тот же Relay, что и на компьютере.',
            style: _note,
          ),
          _gap,
        ],
        _panel(
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (pairing) ...[
                Align(
                  alignment: Alignment.centerLeft,
                  child: _symbol(Icons.link),
                ),
                _gap,
                const Text('Одноразовое приглашение', style: Hn.title),
                const SizedBox(height: 6),
                const Text(
                  'Создай приглашение в разделе «Компьютеры» на нужном устройстве. Код действует 10 минут.',
                  style: _note,
                ),
              ] else ...[
                LoginSegment(
                  password: password,
                  onChanged: busy
                      ? null
                      : (mode) {
                          FocusScope.of(context).unfocus();
                          setState(() {
                            input.clear();
                            reveal = false;
                            password = mode;
                            error = '';
                          });
                        },
                ),
                _gap,
                AuthField(
                  'Адрес сервера',
                  address,
                  enabled: !busy,
                  hint: 'https://relay.example.com',
                  keyboard: TextInputType.url,
                ),
                if (password) ...[
                  _gap,
                  AuthField(
                    'Логин',
                    login,
                    enabled: !busy,
                    hint: 'Логин от Relay',
                  ),
                ],
              ],
              _gap,
              AuthField(
                pairing
                    ? 'Приглашение'
                    : password
                    ? 'Пароль'
                    : 'Ключ сервера',
                input,
                enabled: !busy,
                secret: !reveal,
                hint: pairing
                    ? 'HN1.…'
                    : password
                    ? 'Пароль от Relay'
                    : 'От 32 символов',
                keyboard: TextInputType.visiblePassword,
                toggle: !pairing && password
                    ? () => setState(() => reveal = !reveal)
                    : null,
                submit: _submit,
              ),
              if (error.isNotEmpty ||
                  !widget.pushed && widget.client.failure.isNotEmpty) ...[
                const SizedBox(height: 10),
                Text(
                  error.isEmpty ? widget.client.failure : error,
                  style: const TextStyle(color: _rust),
                ),
              ],
              _gap,
              FilledButton(
                onPressed: busy ? null : () => _submit(),
                child: Text(
                  busy
                      ? 'Подключение…'
                      : pairing
                      ? 'Запросить подключение'
                      : widget.pushed
                      ? 'Сохранить'
                      : 'Подключить Relay',
                ),
              ),
            ],
          ),
        ),
        if (!pairing)
          const Padding(
            padding: EdgeInsets.symmetric(horizontal: 4, vertical: 4),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Icon(Icons.wifi_outlined, size: 18, color: Hn.muted),
                SizedBox(width: 8),
                Expanded(
                  child: Text(
                    'Для первого подключения нужен Relay. Затем телефон сможет находить связанные компьютеры в локальной сети.',
                    style: Hn.note,
                  ),
                ),
              ],
            ),
          ),
        if (!pairing && widget.pushed)
          TextButton(
            onPressed: busy ? null : () => _submit(reset: true),
            child: const Text(
              'Отключить Relay',
              style: TextStyle(color: _rust),
            ),
          ),
      ]),
    );
  }
}

class _Projects extends StatelessWidget {
  const _Projects({
    required this.client,
    required this.device,
    required this.name,
    required this.openProject,
  });
  final Companion client;
  final String device, name;
  final OpenProjectCallback openProject;

  Future<void> _forget(BuildContext context) async {
    final ok = await _confirm(
      context,
      'Забыть «$name»?',
      'Телефон потеряет доступ к проектам. Если компьютер без связи, отзови доступ и на нём. Для нового подключения понадобится приглашение.',
      'Забыть',
    );
    if (!ok || !context.mounted) return;
    await _update(context, () async {
      await client.forget(device);
      if (context.mounted) Navigator.pop(context);
    });
  }

  Widget _project(BuildContext context, Json project) {
    final git = project['git'];
    final branch = git is Json ? word(git['branch']) : '';
    final access = project['access'] == 'project'
        ? 'Работа в проекте'
        : 'Только чтение';
    return _panel(
      ListTile(
        leading: _symbol(Icons.folder_outlined),
        contentPadding: const EdgeInsets.symmetric(horizontal: 16, vertical: 4),
        title: Text(word(project['name']), style: Hn.row),
        subtitle: Text(
          [
            access,
            if (project['busy'] == true) 'Идёт работа',
            if (project['forge'] == true) branch.isEmpty ? 'Git' : branch,
          ].join(' · '),
          style: _note,
        ),
        trailing: const Icon(Icons.chevron_right, color: _muted),
        onTap: () {
          final current = client.grant(device, word(project['key']));
          if (client.online(device) && current != null) {
            openProject(context, device, current);
          }
        },
      ),
      padding: 0,
    );
  }

  @override
  Widget build(BuildContext context) => _VisiblePage(
    client: client,
    builder: (context) {
      final paired = client.peer(device) != null;
      final online = paired && client.online(device);
      final projects = client.projects(device);
      final total = client.presence[device]?['totalProjects'];
      final incomplete =
          projects.isEmpty || (total is int && projects.length < total);
      return Scaffold(
        backgroundColor: _paper,
        appBar: AppBar(
          backgroundColor: _paper,
          title: Text(name),
          actions: [
            if (paired)
              IconButton(
                icon: const Icon(Icons.link_off),
                tooltip: 'Забыть компьютер',
                onPressed: () => _forget(context),
              ),
          ],
        ),
        body: _list([
          const Text('Проекты', style: _heading),
          const SizedBox(height: 6),
          Text(
            '${online ? _route(client, device) : 'Нет связи'} · ${_code(device)}',
            style: _note,
          ),
          if (online) ...[
            const SizedBox(height: Hn.xs),
            Text(_available(projects.length, total), style: Hn.row),
          ],
          _gap,
          if (!paired)
            _panel(const Text('Связь с этим компьютером удалена.'))
          else if (!online)
            _panel(
              const Text(
                'Открой Herness на компьютере. Проверь локальную сеть или подключение к Relay и потяни вниз для обновления.',
                style: _note,
              ),
            )
          else ...[
            _panel(
              ExpansionTile(
                initiallyExpanded: incomplete,
                shape: const Border(),
                collapsedShape: const Border(),
                title: Text(
                  incomplete
                      ? 'Как открыть все проекты'
                      : 'Как изменить доступ',
                  style: Hn.row,
                ),
                childrenPadding: const EdgeInsets.fromLTRB(16, 0, 16, 16),
                children: const [
                  Text(
                    'На компьютере открой «Компьютеры» → этот iPhone → «Проекты и права» → «Все проекты» → «Сохранить».\n\nТам же включи «Локальная сеть». Для доступа без чата отметь «Файлы» и «Серверы» у нужного проекта. Для редактирования выбери «Запись».',
                    style: _note,
                  ),
                ],
              ),
              padding: 0,
            ),
            for (final project in projects) _project(context, project),
          ],
        ], refresh: client.tick),
      );
    },
  );
}

// Keep route state intact, but skip rebuilding hidden device and project
// selectors for every chat frame. Re-select the latest data on navigation.
class _VisiblePage extends StatefulWidget {
  const _VisiblePage({required this.client, required this.builder});
  final Companion client;
  final WidgetBuilder builder;
  @override
  State<_VisiblePage> createState() => _VisiblePageState();
}

class _VisiblePageState extends State<_VisiblePage> {
  bool foreground = true;
  @override
  void initState() {
    super.initState();
    widget.client.addListener(_changed);
  }

  @override
  void didUpdateWidget(_VisiblePage old) {
    super.didUpdateWidget(old);
    if (old.client != widget.client) {
      old.client.removeListener(_changed);
      widget.client.addListener(_changed);
    }
  }

  void _changed() {
    if (foreground && mounted) setState(() {});
  }

  @override
  Widget build(BuildContext context) {
    foreground = ModalRoute.isCurrentOf(context) ?? true;
    return widget.builder(context);
  }

  @override
  void dispose() {
    widget.client.removeListener(_changed);
    super.dispose();
  }
}
