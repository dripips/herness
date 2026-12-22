import 'package:flutter/material.dart';

import 'theme.dart';

typedef _Map = Map<String, dynamic>;

class ChatSettings {
  String mode = 'auto';
  String? model;
  String? depth;

  Map<String, dynamic> get params => {
    if (mode == 'direct' && model != null && depth != null)
      'choice': {'id': model, 'effort': depth},
  };
}

class RunSettingsButton extends StatefulWidget {
  const RunSettingsButton({
    super.key,
    this.info,
    required this.settings,
    required this.data,
    required this.compact,
  });

  final Future<Map<String, dynamic>> Function()? info;
  final ChatSettings settings;
  final Map<String, dynamic>? data;
  final bool compact;

  @override
  State<RunSettingsButton> createState() => _RunSettingsState();
}

class _RunSettingsState extends State<RunSettingsButton> {
  static const labels = {
    'auto': 'Авто',
    'direct': 'Codex напрямую',
    'eco': 'Эконом',
    'deep': 'С ревью',
  };

  Future<void> open() async {
    final s = widget.settings;
    final result = await showModalBottomSheet<ChatSettings>(
      context: context,
      isScrollControlled: true,
      useSafeArea: true,
      showDragHandle: true,
      backgroundColor: Hn.paper,
      builder: (_) => _SettingsPanel(
        info: widget.info,
        settings: s,
        data: widget.data ?? {},
      ),
    );
    if (result == null || !mounted) return;
    setState(() {
      s.mode = result.mode;
      s.model = result.model;
      s.depth = result.depth;
    });
  }

  @override
  Widget build(BuildContext context) {
    final mode = widget.settings.mode;
    final label = labels[mode]!;
    if (widget.compact) {
      return IconButton(
        tooltip: label,
        onPressed: open,
        icon: const Icon(Icons.tune, color: Hn.green),
      );
    }
    return Align(
      alignment: Alignment.centerLeft,
      child: TextButton.icon(
        style: TextButton.styleFrom(
          foregroundColor: Hn.green,
          padding: const EdgeInsets.symmetric(horizontal: 6),
        ),
        onPressed: open,
        icon: const Icon(Icons.tune, size: 18),
        label: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Flexible(
              child: Text(label, maxLines: 1, overflow: TextOverflow.ellipsis),
            ),
            const Icon(Icons.expand_more, size: 17),
          ],
        ),
      ),
    );
  }
}

class _SettingsPanel extends StatefulWidget {
  const _SettingsPanel({
    required this.info,
    required this.settings,
    required this.data,
  });
  final Future<_Map> Function()? info;
  final ChatSettings settings;
  final _Map data;
  @override
  State<_SettingsPanel> createState() => _PanelState();
}

class _PanelState extends State<_SettingsPanel> {
  Future<_Map>? info;
  late final data = widget.data;
  late final models = (data['models'] as List? ?? [])
      .whereType<_Map>()
      .toList();
  late String mode = widget.settings.mode;
  late String? id = widget.settings.model ?? data['selected'];
  late String? depth = widget.settings.depth ?? data['effort'];

  static const descriptions = {
    'auto': 'Подобрать модель и глубину под задачу',
    'direct': 'Выбрать модель и отправить запрос без оркестратора',
    'eco': 'Снизить расход лимитов',
    'deep': 'Добавить независимую проверку',
  };
  static const efforts = {
    'none': 'Без рассуждений',
    'minimal': 'Минимальная',
    'low': 'Низкая',
    'medium': 'Средняя',
    'high': 'Высокая',
    'xhigh': 'Очень высокая',
    'max': 'Максимальная',
    'ultra': 'Ультра',
    'persistent': 'Длительная',
  };

  String time(int ms, {bool date = false}) {
    final t = DateTime.fromMillisecondsSinceEpoch(ms);
    final local = MaterialLocalizations.of(context);
    return [
      if (date) local.formatShortDate(t),
      local.formatTimeOfDay(
        TimeOfDay.fromDateTime(t),
        alwaysUse24HourFormat: true,
      ),
    ].join(' · ');
  }

  Widget quota(_Map limit) {
    final minutes = limit['minutes'] as int? ?? 0;
    final reset = limit['reset'] as int? ?? 0;
    final left = (limit['left'] as num).clamp(0, 100);
    final title = minutes == 10080
        ? 'Неделя'
        : minutes <= 0
        ? 'Лимит'
        : minutes % 60 == 0
        ? '${minutes ~/ 60} ч'
        : '$minutes мин';
    return Padding(
      padding: const EdgeInsets.only(top: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          Row(
            children: [
              Expanded(child: Text(title)),
              Text(
                '${left.round()}%',
                style: const TextStyle(fontWeight: FontWeight.w600),
              ),
            ],
          ),
          const SizedBox(height: 6),
          LinearProgressIndicator(
            value: left / 100,
            minHeight: 6,
            color: Hn.green,
            backgroundColor: Hn.wash,
            borderRadius: BorderRadius.circular(4),
          ),
          if (reset > 0)
            Text(
              'Сброс ${time(reset * 1000, date: true)}',
              style: const TextStyle(color: Hn.muted, fontSize: 13),
            ),
        ],
      ),
    );
  }

  Widget field(
    String label,
    String? value,
    Map<String, String> items,
    ValueChanged<String> change,
  ) {
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: InputDecorator(
        decoration: InputDecoration(
          labelText: label,
          contentPadding: const EdgeInsets.symmetric(
            horizontal: 14,
            vertical: 10,
          ),
          border: const OutlineInputBorder(),
        ),
        child: DropdownButtonHideUnderline(
          child: DropdownButton<String>(
            isExpanded: true,
            isDense: true,
            value: items.containsKey(value) ? value : null,
            hint: const Text('Выбери из списка'),
            items: items.entries
                .map(
                  (e) => DropdownMenuItem(
                    value: e.key,
                    child: Text(e.value, overflow: TextOverflow.ellipsis),
                  ),
                )
                .toList(),
            onChanged: (v) {
              if (v != null) setState(() => change(v));
            },
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final selected = models.where((m) => m['id'] == id).firstOrNull;
    final options = (selected?['depths'] as List? ?? []).whereType<String>();
    final limits = (data['limits'] as List? ?? []).whereType<_Map>();
    final direct = mode == 'direct';
    final available = options.contains(depth);
    final at = data['at'] as int? ?? 0;
    return SafeArea(
      top: false,
      child: SingleChildScrollView(
        padding: const EdgeInsets.fromLTRB(20, 0, 20, 20),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            const Text(
              'Режим работы',
              style: TextStyle(fontSize: 21, fontWeight: FontWeight.w600),
            ),
            const SizedBox(height: 6),
            for (final e in _RunSettingsState.labels.entries) ...[
              if (e.key != 'deep' || data.isNotEmpty)
                ListTile(
                  contentPadding: EdgeInsets.zero,
                  title: Text(
                    e.value,
                    style: TextStyle(
                      fontWeight: FontWeight.w600,
                      color: e.key == mode ? Hn.green : Hn.ink,
                    ),
                  ),
                  subtitle: Text(
                    descriptions[e.key]!,
                    style: const TextStyle(color: Hn.muted, fontSize: 13),
                  ),
                  trailing: e.key == mode
                      ? const Icon(Icons.check_circle, color: Hn.green)
                      : const Icon(Icons.circle_outlined, color: Hn.line),
                  selected: e.key == mode,
                  onTap: () => setState(() => mode = e.key),
                ),
              if (e.key == 'direct' && direct && models.isNotEmpty) ...[
                const SizedBox(height: 10),
                field(
                  'Модель',
                  id,
                  {for (final m in models) m['id']: m['name']},
                  (v) {
                    id = v;
                    depth = models.firstWhere((m) => m['id'] == v)['effort'];
                  },
                ),
                field('Глубина рассуждений', depth, {
                  for (final d in options) d: efforts[d] ?? d,
                }, (v) => depth = v),
              ],
              if (e.key == 'direct' && direct && models.isEmpty)
                const Text(
                  'Будет использована модель, выбранная на компьютере.',
                  style: TextStyle(color: Hn.muted),
                ),
            ],
            if (widget.info != null)
              ExpansionTile(
                tilePadding: EdgeInsets.zero,
                title: const Text(
                  'Контекст и история агентов',
                  style: TextStyle(fontSize: 15, fontWeight: FontWeight.w600),
                ),
                leading: const Icon(Icons.history_outlined, color: Hn.green),
                onExpansionChanged: (expanded) {
                  if (expanded) {
                    final request = widget.info!();
                    setState(() {
                      info = request;
                    });
                  }
                },
                children: [
                  FutureBuilder<_Map>(
                    future: info,
                    builder: (context, snapshot) {
                      if (snapshot.hasError) {
                        return const Text(
                          'Не удалось получить историю. Проверь подключение.',
                        );
                      }
                      if (!snapshot.hasData) {
                        return const LinearProgressIndicator();
                      }
                      final details = snapshot.requireData;
                      final skills = (details['skills'] as List).join(', ');
                      final launches = (details['runs'] as List)
                          .whereType<_Map>();
                      const states = {
                        'active': 'В работе',
                        'done': 'Готово',
                        'paused': 'Пауза',
                        'error': 'Ошибка',
                        'stopped': 'Остановлено',
                      };
                      return Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: [
                          Text(
                            'Память проекта · ${details['memory'] == true ? 'Включена' : 'Отключена'}',
                          ),
                          Text('Graphify · ${details['graph']}'),
                          Text(
                            'Навыки · ${skills.isEmpty ? 'Не выбраны' : skills}',
                          ),
                          if (launches.isEmpty) const Text('Запусков пока нет'),
                          for (final run in launches)
                            ListTile(
                              contentPadding: EdgeInsets.zero,
                              dense: true,
                              title: Text(
                                [run['role'], run['model'], run['effort']]
                                    .whereType<String>()
                                    .where((s) => s.isNotEmpty)
                                    .join(' · '),
                              ),
                              subtitle: Text(
                                '${time(run['at'], date: true)} · ${states[run['state']] ?? run['state']}\nДействий ${run['count']} · Файлов ${run['files']} · Ошибок ${run['errors']}',
                              ),
                            ),
                          if ((details['log'] as List).isNotEmpty)
                            const Text(
                              'Журнал действий',
                              style: TextStyle(fontWeight: FontWeight.w600),
                            ),
                          for (final entry
                              in (details['log'] as List).whereType<_Map>())
                            Padding(
                              padding: const EdgeInsets.only(top: 6),
                              child: Text(
                                "${entry['time']} · ${entry['text']}",
                                style: const TextStyle(
                                  color: Hn.muted,
                                  fontSize: 13,
                                ),
                              ),
                            ),
                          const SizedBox(height: 12),
                        ],
                      );
                    },
                  ),
                ],
              ),
            if (limits.isNotEmpty) ...[
              const Divider(height: 24),
              const Text(
                'Остаток подписки',
                style: TextStyle(fontWeight: FontWeight.w600, fontSize: 16),
              ),
              for (final window in limits) quota(window),
              if (at > 0)
                Text(
                  data['stale'] == true
                      ? 'Последние данные от ${time(at, date: true)}'
                      : 'Обновлено в ${time(at)}',
                  style: const TextStyle(color: Hn.muted, fontSize: 13),
                ),
            ],
            const SizedBox(height: 16),
            FilledButton(
              onPressed: direct && models.isNotEmpty && !available
                  ? null
                  : () => Navigator.pop(
                      context,
                      ChatSettings()
                        ..mode = mode
                        ..model = id
                        ..depth = depth,
                    ),
              child: const Text('Выбрать'),
            ),
          ],
        ),
      ),
    );
  }
}
