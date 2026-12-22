import 'package:flutter/material.dart';
import 'package:url_launcher/url_launcher.dart';

import 'theme.dart';

typedef _Data = Map<String, dynamic>;
const _green = Hn.green;
const _mint = Hn.wash;
const _soft = Hn.muted;

class ChangesPage extends StatefulWidget {
  const ChangesPage({super.key, required this.call, required this.canMerge});

  final Future<Map<String, dynamic>> Function(
    String action,
    Map<String, dynamic> params,
  )
  call;
  final bool canMerge;

  @override
  State<ChangesPage> createState() => _ChangesPageState();
}

class _ChangesPageState extends State<ChangesPage> {
  List<String> repos = [];
  String? repo;
  bool branchMode = false, busy = false, partial = false;
  String error = '', notice = '';
  _Data? info, pulls;

  @override
  void initState() {
    super.initState();
    _load();
  }

  _Data get revision => {
    'repo': repo,
    'branch': info!['branch'],
    'sha': info!['sha'],
  };
  List get files => info?['files'] ?? const [];

  Future<void> _run(Future<void> Function() work) async {
    if (busy) return;
    setState(() {
      busy = true;
      error = notice = '';
    });
    try {
      await work();
    } catch (e) {
      error = e.toString().replaceFirst(RegExp(r'^(Exception|Error): '), '');
    } finally {
      if (mounted) setState(() => busy = false);
    }
  }

  Future<void> _load({String? selected, bool? branch}) => _run(() async {
    setState(() {
      info = pulls = null;
      branchMode = branch ?? false;
      if (selected != null) repo = selected;
    });
    if (selected == null && branch == null) {
      final result = await widget.call('repos', {});
      if (!mounted) return;
      repos = List<String>.from(result['repos']);
      partial = result['truncated'] == true;
      if (!repos.contains(repo)) repo = repos.firstOrNull;
    }
    if (repo == null) return;
    info = await widget.call('files', {'repo': repo, 'branchMode': branchMode});
  });

  Future<void> _diff(_Data row) => _run(() async {
    final result = await widget.call('diff', {
      ...revision,
      'path': row['path'],
      'scope': row['scope'],
    });
    if (!mounted) return;
    await Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => _DiffPage(path: row['path'], patch: result),
      ),
    );
  });

  Future<void> _requests() => _run(() async {
    setState(() => pulls = null);
    pulls = await widget.call('pulls', revision);
  });

  String _name(_Data row) =>
      '${pulls!['kind'] == 'MR' ? 'MR !' : 'PR #'}${row['number']}';

  Future<void> _open(_Data row) => _run(() async {
    final origin = pulls!['origin'] as String;
    final number = row['number'];
    final gitHub = pulls!['kind'] == 'PR';
    if (!RegExp(r'^[A-Za-z0-9.-]+(:\d+)?(/[A-Za-z0-9_.-]+){2,}$')
            .hasMatch(origin) ||
        origin.split('/').any((part) => part == '.' || part == '..') ||
        number is! int ||
        number < 1 ||
        gitHub != origin.startsWith('github.com/')) {
      throw Exception('Некорректный адрес запроса.');
    }
    final uri = Uri.parse(
      'https://$origin/${gitHub ? 'pull' : '-/merge_requests'}/$number',
    );
    if (!await launchUrl(uri, mode: LaunchMode.externalApplication)) {
      throw Exception('Не удалось открыть запрос.');
    }
  });

  Future<void> _merge(_Data row) async {
    final data = pulls!;
    final name = _name(row);
    final target = row['target'];
    final confirmation = row['approval'];
    if (!widget.canMerge ||
        busy ||
        confirmation == null ||
        info!['sha'] != row['sha']) {
      return;
    }
    bool checked = false;
    final agreed = await showDialog<bool>(
      context: context,
      builder: (context) => StatefulBuilder(
        builder: (context, update) => AlertDialog(
          scrollable: true,
          title: Text('Слияние $name'),
          content: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              Text(data['origin'], style: const TextStyle(color: _soft)),
              const SizedBox(height: 10),
              Text(row['title']),
              const SizedBox(height: 10),
              Text(
                '${info!['branch']} → $target',
                style: const TextStyle(
                  fontWeight: FontWeight.w700,
                  color: _green,
                ),
              ),
              const SizedBox(height: 6),
              Text(
                row['sha'],
                style: const TextStyle(fontFamily: 'monospace', fontSize: 12),
              ),
              CheckboxListTile(
                contentPadding: EdgeInsets.zero,
                controlAffinity: ListTileControlAffinity.leading,
                activeColor: _green,
                title: Text('Подтверждаю слияние в $target на сервере'),
                value: checked,
                onChanged: (v) => update(() => checked = v == true),
              ),
            ],
          ),
          actions: [
            TextButton(
              onPressed: () => Navigator.pop(context, false),
              child: const Text('Отмена'),
            ),
            FilledButton(
              onPressed: checked ? () => Navigator.pop(context, true) : null,
              child: const Text('Подтвердить слияние'),
            ),
          ],
        ),
      ),
    );
    if (!mounted ||
        agreed != true ||
        !checked ||
        !widget.canMerge ||
        pulls != data) {
      return;
    }
    await _run(() async {
      // A timeout may follow a successful write. Never replay it automatically.
      setState(() => pulls = null);
      final result = await widget.call('merge', {
        ...revision,
        'kind': data['kind'],
        'origin': data['origin'],
        'projectId': data['projectId'],
        'target': target,
        'number': row['number'],
        'approval': confirmation,
        'confirmed': true,
      });
      if (result['merged'] != true) {
        throw Exception('Слияние не подтверждено. Обнови запросы.');
      }
      notice = '$name слит в $target.';
    });
  }

  Widget _request(_Data row) {
    final approved =
        widget.canMerge &&
        row['approval'] != null &&
        row['draft'] == false &&
        row['sha'] == info!['sha'];
    return Container(
      padding: const EdgeInsets.fromLTRB(14, 12, 14, 4),
      margin: const EdgeInsets.only(top: 10),
      decoration: BoxDecoration(
        color: Colors.white,
        borderRadius: BorderRadius.circular(14),
        border: Border.all(color: const Color(0xffdce7e1)),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Text(
            '${_name(row)} · ${row['title']}',
            style: const TextStyle(fontWeight: FontWeight.w600),
          ),
          const SizedBox(height: 5),
          Text(
            "${info!['branch']} → ${row['target']}",
            style: const TextStyle(color: _green),
          ),
          if (row['draft'] == true)
            const Text('Черновик', style: TextStyle(color: _soft))
          else if (row['sha'] != info!['sha'])
            const Text('Другая ревизия', style: TextStyle(color: _soft))
          else if (widget.canMerge && !approved)
            const Text(
              'Слияние сейчас недоступно',
              style: TextStyle(color: _soft),
            ),
          Wrap(
            alignment: WrapAlignment.end,
            spacing: 4,
            children: [
              TextButton.icon(
                onPressed: busy ? null : () => _open(row),
                icon: const Icon(Icons.open_in_new, size: 17),
                label: const Text('Открыть'),
              ),
              if (approved)
                TextButton.icon(
                  onPressed: busy ? null : () => _merge(row),
                  icon: const Icon(Icons.merge, size: 18),
                  label: const Text('Слить…'),
                ),
            ],
          ),
        ],
      ),
    );
  }

  Widget _header() {
    final branch = info?['branch'] as String? ?? '';
    final base = info?['base'] as String? ?? '';
    final sha = info?['sha'] as String? ?? '';
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (repos.isNotEmpty)
          InputDecorator(
            decoration: const InputDecoration(
              labelText: 'Репозиторий',
              border: OutlineInputBorder(),
              isDense: true,
            ),
            child: DropdownButtonHideUnderline(
              child: DropdownButton<String>(
                value: repo,
                isDense: true,
                isExpanded: true,
                items: repos
                    .map(
                      (r) => DropdownMenuItem(
                        value: r,
                        child: Text(
                          r == '.' ? 'Корень проекта' : r,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    )
                    .toList(),
                onChanged: busy
                    ? null
                    : (s) {
                        if (s != repo) _load(selected: s);
                      },
              ),
            ),
          )
        else if (!busy && error.isEmpty)
          const Text('Нет доступных репозиториев Git.'),
        if (partial) const Text('Список репозиториев неполный.'),
        if (busy)
          const Padding(
            padding: EdgeInsets.only(top: 14),
            child: LinearProgressIndicator(color: _green),
          ),
        if (error.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Text(
              error,
              style: const TextStyle(color: Color(0xff95371e)),
            ),
          ),
        if (notice.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(top: 10),
            child: Text(notice, style: const TextStyle(color: _green)),
          ),
        if (info != null) ...[
          const SizedBox(height: 16),
          Text(
            "${branch.isEmpty ? 'HEAD' : branch} · ${sha.length >= 8 ? sha.substring(0, 8) : 'без коммитов'}",
            style: const TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
          ),
          if (branch.isNotEmpty && sha.isNotEmpty) ...[
            const SizedBox(height: 10),
            OutlinedButton.icon(
              onPressed: busy ? null : _requests,
              icon: const Icon(Icons.call_merge, size: 18),
              label: Text(
                pulls == null ? 'Проверить MR / PR' : 'Обновить MR / PR',
              ),
            ),
          ],
          if (pulls != null) ...[
            Text(
              pulls!['origin'],
              style: const TextStyle(color: _soft, fontSize: 13),
            ),
            if (pulls!['items'].isEmpty)
              const Text('Нет открытых запросов этой ветки.'),
            for (final row in pulls!['items']) _request(row),
            if (pulls!['truncated'] == true)
              const Text('Показана часть запросов.'),
          ],
          const SizedBox(height: 14),
          const Divider(),
          Wrap(
            spacing: 8,
            children: [
              ChoiceChip(
                label: const Text('Локальные'),
                selected: !branchMode,
                selectedColor: _mint,
                onSelected: busy
                    ? null
                    : (selected) {
                        if (selected) _load(branch: false);
                      },
              ),
              if (base.isNotEmpty && sha.isNotEmpty)
                ChoiceChip(
                  label: Text('От $base', overflow: TextOverflow.ellipsis),
                  selected: branchMode,
                  selectedColor: _mint,
                  onSelected: busy
                      ? null
                      : (selected) {
                          if (selected) _load(branch: true);
                        },
                ),
            ],
          ),
          const SizedBox(height: 6),
          if (info!['hidden'] == true)
            const Text(
              'Конфиденциальные пути скрыты.',
              style: TextStyle(color: _soft),
            ),
          if (info!['truncated'] == true)
            const Text(
              'Список файлов неполный.',
              style: TextStyle(color: _soft),
            ),
          if (files.isEmpty)
            const Text(
              'Нет доступных изменений.',
              style: TextStyle(color: _soft),
            ),
        ],
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    const labels = {
      'untracked': 'Новый файл',
      'unstaged': 'Рабочая копия',
      'staged': 'В индексе',
      'branch': 'В коммитах',
      'conflict': 'Конфликт',
    };
    return Scaffold(
      backgroundColor: const Color(0xfff8faf8),
      appBar: AppBar(
        title: const Text('Изменения'),
        backgroundColor: const Color(0xfff8faf8),
        actions: [
          IconButton(
            onPressed: busy ? null : _load,
            tooltip: 'Обновить',
            icon: const Icon(Icons.refresh),
          ),
        ],
      ),
      body: SafeArea(
        child: ListView.builder(
          padding: const EdgeInsets.all(16),
          itemCount: files.length + 1,
          itemBuilder: (context, index) {
            if (index == 0) return _header();
            final row = files[index - 1];
            return ListTile(
              contentPadding: EdgeInsets.zero,
              leading: CircleAvatar(
                radius: 16,
                backgroundColor: _mint,
                foregroundColor: _green,
                child: Text(row['status']),
              ),
              title: Text(row['path']),
              subtitle: Text(labels[row['scope']] ?? ''),
              trailing: const Icon(Icons.chevron_right, size: 19),
              onTap: busy ? null : () => _diff(row),
            );
          },
        ),
      ),
    );
  }
}

class _DiffPage extends StatelessWidget {
  const _DiffPage({required this.path, required this.patch});
  final String path;
  final _Data patch;

  @override
  Widget build(BuildContext context) {
    final lines = (patch['diff'] as String).split('\n');
    return Scaffold(
      appBar: AppBar(title: Text(path)),
      body: SafeArea(
        child: ListView.builder(
          itemCount: lines.length + 1,
          itemBuilder: (context, index) {
            if (index == lines.length) {
              return patch['truncated'] == true
                  ? const Padding(
                      padding: EdgeInsets.all(16),
                      child: Text(
                        'Показана часть изменений. Полная версия доступна на компьютере.',
                      ),
                    )
                  : const SizedBox.shrink();
            }
            final line = lines[index];
            final add = line.startsWith('+'),
                remove = line.startsWith('-'),
                hunk = line.startsWith('@@');
            return ColoredBox(
              color: add
                  ? _mint
                  : remove
                  ? const Color(0xffffece6)
                  : hunk
                  ? const Color(0xffedf2f7)
                  : Colors.white,
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: 12,
                  vertical: 2,
                ),
                child: Text(
                  lines.length == 1 && line.isEmpty
                      ? 'Нет текстовых отличий.'
                      : line,
                  style: TextStyle(
                    fontFamily: 'monospace',
                    fontSize: 13,
                    height: 1.45,
                    color: add
                        ? _green
                        : remove
                        ? const Color(0xff94331e)
                        : null,
                  ),
                ),
              ),
            );
          },
        ),
      ),
    );
  }
}
