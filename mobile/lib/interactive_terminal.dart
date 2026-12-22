part of 'terminal.dart';

class _InteractiveScreen extends _TerminalScreen {
  const _InteractiveScreen(super.page);
  @override
  State<_TerminalScreen> createState() => _InteractiveState();
}

/// The terminal emulates locally, but the paired desktop owns the PTY, cwd
/// and SSH connection. No keyboard input or scrollback goes to project memory.
class _InteractiveState extends _TerminalHost with WidgetsBindingObserver {
  static const _accent = Color(0xff83e5bb);
  static const _bar = Color(0xff14231f);
  static const _background = Color(0xff101816);
  final view = GlobalKey<x.TerminalViewState>();
  final controller = x.TerminalController();
  late x.Terminal terminal = _emulator();
  Timer? _poll, _flush, _resize;
  String? _session;
  String _pending = '', _problem = '', _ended = '';
  int _seq = 0, _offset = 0;
  bool _opening = false,
      _closing = false,
      _reading = false,
      _writing = false,
      _sizing = false;
  bool _foreground = true,
      _connected = false,
      _ctrl = false,
      _uncertain = false;
  double _font = 13;
  (int, int)? _sentSize;
  (int, int) get _size =>
      (terminal.viewWidth.clamp(10, 500), terminal.viewHeight.clamp(3, 200));
  @override
  bool get allowed => super.allowed && grant?['pty'] == true;
  bool get _active =>
      _session != null && !_closing && _foreground && online && allowed;
  bool get _input => _active && !_uncertain && _problem.isEmpty;
  bool _current(String id) => mounted && id == _session && allowed;

  x.Terminal _emulator() => x.Terminal(
    maxLines: 5000,
    onOutput: _queueInput,
    onResize: (_, _, _, _) => _scheduleResize(),
  );

  @override
  void initState() {
    super.initState();
    _connected = online;
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final active = state == AppLifecycleState.resumed;
    if (_foreground == active) return;
    _foreground = active;
    _sync();
  }

  @override
  void _changed() {
    if (!allowed && !revoked) {
      revoked = true;
      _retire();
      terminal = _emulator();
      setState(() {});
    } else if (_connected != online) {
      _connected = online;
      _sync();
    }
  }

  void _sync() {
    if (!_active) {
      _poll?.cancel();
      _resize?.cancel();
      _flush?.cancel();
      _ctrl = false;
      if (_pending.isNotEmpty) {
        _pending = '';
        _problem =
            'Часть ввода не отправлена. Проверь строку после подключения.';
      }
    } else if (_problem.isEmpty) {
      _scheduleResize();
      unawaited(_read());
    }
    setState(() {});
  }

  void _retire() {
    _poll?.cancel();
    _flush?.cancel();
    _resize?.cancel();
    _pending = '';
    _ctrl = _uncertain = _reading = _writing = _sizing = false;
    _session = null;
    _problem = '';
    view.currentState?.closeKeyboard();
    controller.clearSelection();
  }

  // Also close an opening request if the user left before it was acknowledged.
  Future<void> _release(TerminalPage page, String id) async {
    if (!memory.allowed(page.client)) return;
    try {
      await page.client.call(page.device, page.projectKey, 'ptyStop', {
        'id': id,
      });
    } catch (_) {
      // The desktop expires abandoned sessions after two idle minutes.
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    final id = _session;
    if (id != null && !_closing) unawaited(_release(page, id));
    _retire();
    controller.dispose();
    super.dispose();
  }

  Future<void> _open() async {
    if (_opening || _session != null || !allowed || !online || !_foreground) {
      return;
    }
    final page = this.page;
    final size = _size;
    setState(() {
      _opening = true;
      _problem = '';
    });
    try {
      final result = await client.call(
        page.device,
        page.projectKey,
        'ptyOpen',
        {
          if (remote) 'server': server!['id'],
          'cols': size.$1,
          'rows': size.$2,
          'confirmed': true,
        },
      );
      final id = word(result['id']);
      if (!idOk(id, 32)) throw 'Компьютер не подтвердил открытие терминала.';
      if (!mounted || !allowed || !_foreground) {
        unawaited(_release(page, id));
        return;
      }
      _session = id;
      _sentSize = size;
      _seq = _offset = 0;
      _ended = '';
      _scheduleResize();
      unawaited(_read());
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (_current(id) && _input) view.currentState?.requestKeyboard();
      });
    } catch (e) {
      if (mounted && allowed) {
        _problem = e is String ? e : 'Не удалось открыть сеанс.';
      }
    } finally {
      if (mounted) setState(() => _opening = false);
    }
  }

  Future<void> _stop() async {
    final id = _session;
    if (id == null || _closing) return;
    setState(() => _closing = true);
    var message = 'Сеанс закрыт';
    try {
      final result = await _call('ptyStop', {'id': id});
      if (result['ok'] != true) throw 'Сеанс не подтверждён';
    } catch (_) {
      message = 'Закрытие не подтверждено. Проверь сеанс на компьютере.';
    }
    if (!_current(id)) return;
    _retire();
    setState(() {
      _closing = false;
      _ended = message;
    });
  }

  Future<void> _read() async {
    final id = _session;
    if (id == null || !_active || _reading || _problem.isNotEmpty) return;
    _poll?.cancel();
    _reading = true;
    try {
      final result = await _call('ptyRead', {'id': id, 'offset': _offset});
      if (!_current(id) || _closing) return;
      final text = result['text'], next = result['next'];
      // Offsets are opaque byte positions, independent of String.length.
      if (text is! String ||
          next is! int ||
          next < _offset ||
          (next == _offset && (text.isNotEmpty || result['more'] == true)) ||
          result['done'] is! bool) {
        throw 'Некорректный ответ терминала.';
      }
      if (result['dropped'] == true) {
        terminal.write('\r\n\x1b[33mЧасть вывода пропущена\x1b[0m\r\n');
      }
      if (text.isNotEmpty) terminal.write(text);
      _offset = next;
      if (result['done'] == true) {
        final code = result['exit'];
        _retire();
        setState(
          () => _ended = code is int ? 'Код выхода $code' : 'Сеанс завершён',
        );
      } else if (_active) {
        _poll = Timer(
          text.isNotEmpty || result['more'] == true
              ? Duration.zero
              : const Duration(milliseconds: 50),
          _read,
        );
      }
    } catch (e) {
      if (_current(id) && _active) {
        _flush?.cancel();
        _pending = '';
        _ctrl = false;
        setState(
          () => _problem = e is String ? e : 'Не удалось прочитать вывод.',
        );
      }
    } finally {
      if (_current(id)) _reading = false;
    }
  }

  // Collect nearby keystrokes to avoid one Relay round trip per character.
  // Never send a later batch before the previous sequence is acknowledged.
  void _queueInput(String data) {
    if (data.isEmpty || !_input) return;
    if (data == '\n') data = '\r';
    if (_ctrl && data.length == 1) {
      final code = data.toUpperCase().codeUnitAt(0);
      if (code >= 64 && code <= 95) data = String.fromCharCode(code & 31);
      setState(() => _ctrl = false);
    }
    if (utf8.encode(_pending + data).length > 32768) {
      _notice('Слишком много ввода. Вставь текст частями.');
      return;
    }
    _pending += data;
    if (!_writing && _flush?.isActive != true) {
      _flush = Timer(const Duration(milliseconds: 20), _write);
    }
  }

  Future<void> _write() async {
    final id = _session;
    if (id == null || !_input || _writing || _pending.isEmpty) return;
    // Split only at Unicode scalar boundaries. Even a pasted four-byte
    // character must reach the PTY intact.
    var count = 0, units = 0;
    for (final rune in _pending.runes) {
      count += rune < 128
          ? 1
          : rune < 2048
          ? 2
          : rune < 65536
          ? 3
          : 4;
      if (count > 8192) break;
      units += rune > 65535 ? 2 : 1;
    }
    final text = _pending.substring(0, units);
    _pending = _pending.substring(units);
    _writing = true;
    try {
      final result = await _call('ptyWrite', {
        'id': id,
        'seq': _seq,
        'text': text,
      });
      if (!_current(id)) return;
      if (result['ok'] != true || result['next'] != _seq + 1) {
        throw 'Не подтверждено';
      }
      _seq++;
    } catch (_) {
      if (_current(id)) {
        // An unknown receipt can mean the command already ran. Do not retry
        // or forward anything typed after it into an unknown prompt.
        _pending = '';
        setState(() => _uncertain = true);
      }
    } finally {
      if (_current(id)) {
        _writing = false;
        if (_pending.isNotEmpty && _input) unawaited(_write());
      }
    }
  }

  void _scheduleResize() {
    _resize?.cancel();
    if (_session == null || _sizing) return;
    _resize = Timer(const Duration(milliseconds: 110), () async {
      final id = _session, size = _size;
      if (id == null || !_active || size == _sentSize) return;
      _sizing = true;
      try {
        final result = await _call('ptyResize', {
          'id': id,
          'cols': size.$1,
          'rows': size.$2,
        });
        if (!_current(id)) return;
        if (result['ok'] != true) throw 'Размер не принят';
        _sentSize = size;
      } catch (_) {
        if (_current(id) && _active) {
          _notice('Компьютер не принял размер окна.');
        }
      } finally {
        if (_current(id)) {
          _sizing = false;
          if (_size != size) _scheduleResize();
        }
      }
    });
  }

  void _notice(String text) {
    ScaffoldMessenger.of(context)
      ..hideCurrentSnackBar()
      ..showSnackBar(
        SnackBar(content: Text(text), duration: const Duration(seconds: 2)),
      );
  }

  Future<void> _copy() async {
    final selected = controller.selection;
    final text = selected == null
        ? terminal.buffer.getText().trimRight()
        : terminal.buffer.getText(selected);
    if (!allowed || text.isEmpty) return;
    await Clipboard.setData(ClipboardData(text: text));
    if (mounted && allowed) {
      controller.clearSelection();
      _notice('Скопировано');
    }
  }

  Future<void> _paste() async {
    final id = _session;
    if (id == null || !_input) return;
    final data = await Clipboard.getData(Clipboard.kTextPlain);
    if (!_current(id) || !_input) return;
    final value = (data?.text ?? '').replaceFirst(RegExp(r'[\r\n]+$'), '');
    if (value.isEmpty) return;
    if (value.contains(RegExp(r'[\x00-\x1f\x7f]'))) {
      _notice('Вставляй по одной строке без управляющих символов.');
      return;
    }
    controller.clearSelection();
    terminal.paste(value);
  }

  void _key(x.TerminalKey key) {
    final ctrl = _ctrl;
    if (ctrl) setState(() => _ctrl = false);
    controller.clearSelection();
    terminal.keyInput(key, ctrl: ctrl);
  }

  Widget _keys() => LayoutBuilder(
    builder: (context, bounds) {
      // Keep a whole number of keys between the keyboard toggle and Enter.
      final width = (bounds.maxWidth - 96).clamp(0.0, bounds.maxWidth);
      final visible = ((width + 5) ~/ 48).clamp(1, 18);
      final keyWidth = ((width + 5) / visible - 5).clamp(40.0, 60.0);
      Widget button(
        String label,
        VoidCallback onTap, {
        bool selected = false,
      }) => TextButton(
        style: TextButton.styleFrom(
          foregroundColor: selected ? _background : Colors.white,
          backgroundColor: selected ? _accent : const Color(0xff2a3a35),
          minimumSize: Size(keyWidth, 42),
          tapTargetSize: MaterialTapTargetSize.shrinkWrap,
          padding: const EdgeInsets.symmetric(horizontal: 5),
          shape: RoundedRectangleBorder(borderRadius: BorderRadius.circular(9)),
        ),
        onPressed: _input ? onTap : null,
        child: Text(label, style: const TextStyle(fontSize: 14)),
      );
      return ColoredBox(
        color: _bar,
        child: Row(
          children: [
            IconButton(
              tooltip: MediaQuery.viewInsetsOf(context).bottom > 0
                  ? 'Скрыть клавиатуру'
                  : 'Показать клавиатуру',
              onPressed: !_input
                  ? null
                  : () {
                      final state = view.currentState;
                      if (MediaQuery.viewInsetsOf(context).bottom > 0) {
                        state?.closeKeyboard();
                      } else {
                        state?.requestKeyboard();
                      }
                    },
              icon: Icon(
                MediaQuery.viewInsetsOf(context).bottom > 0
                    ? Icons.keyboard_hide_outlined
                    : Icons.keyboard_outlined,
                color: _accent,
              ),
            ),
            Expanded(
              child: SingleChildScrollView(
                scrollDirection: Axis.horizontal,
                child: Row(
                  spacing: 5,
                  children: [
                    button(
                      'Ctrl',
                      () => setState(() => _ctrl = !_ctrl),
                      selected: _ctrl,
                    ),
                    button('Tab', () => _key(x.TerminalKey.tab)),
                    button('Esc', () => _key(x.TerminalKey.escape)),
                    button('^C', () => _queueInput('\x03')),
                    for (final entry in const {
                      '↑': x.TerminalKey.arrowUp,
                      '↓': x.TerminalKey.arrowDown,
                      '←': x.TerminalKey.arrowLeft,
                      '→': x.TerminalKey.arrowRight,
                      'Home': x.TerminalKey.home,
                      'End': x.TerminalKey.end,
                      'Del': x.TerminalKey.delete,
                      'PgUp': x.TerminalKey.pageUp,
                      'PgDn': x.TerminalKey.pageDown,
                    }.entries)
                      button(entry.key, () => _key(entry.value)),
                    button(
                      'A−',
                      () => setState(() => _font = (_font - 1).clamp(10, 20)),
                    ),
                    button(
                      'A+',
                      () => setState(() => _font = (_font + 1).clamp(10, 20)),
                    ),
                    const SizedBox(width: 4),
                  ],
                ),
              ),
            ),
            IconButton(
              tooltip: 'Enter',
              onPressed: _input ? () => _key(x.TerminalKey.enter) : null,
              icon: const Icon(Icons.keyboard_return, color: _accent),
            ),
          ],
        ),
      );
    },
  );

  Widget _openPanel() => ColoredBox(
    color: _background,
    child: Center(
      child: SingleChildScrollView(
        padding: const EdgeInsets.all(24),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(
              Icons.terminal,
              size: 38,
              color: root ? Colors.orangeAccent : _accent,
            ),
            const SizedBox(height: 16),
            Text(
              target,
              textAlign: TextAlign.center,
              style: Hn.subtitle.copyWith(color: Colors.white),
            ),
            const SizedBox(height: 10),
            Text(
              _problem.isNotEmpty
                  ? _problem
                  : root
                  ? 'Команды будут выполняться с правами root. Проверь адрес сервера.'
                  : 'Ввод с клавиатуры сразу поступает на выбранное устройство. После двух минут без связи сеанс закрывается.',
              textAlign: TextAlign.center,
              style: Hn.note.copyWith(
                color: _problem.isNotEmpty || root
                    ? Colors.orangeAccent
                    : Colors.white70,
              ),
            ),
            const SizedBox(height: 22),
            FilledButton.icon(
              onPressed: _opening || !online ? null : _open,
              icon: const Icon(Icons.power_settings_new),
              label: Text(
                _opening
                    ? 'Подключение…'
                    : root
                    ? 'Открыть от root'
                    : 'Открыть терминал',
              ),
            ),
          ],
        ),
      ),
    ),
  );

  @override
  Widget build(BuildContext context) {
    if (!allowed) {
      return Scaffold(
        appBar: AppBar(),
        body: const Center(child: Text('Доступ отозван на компьютере.')),
      );
    }
    final started = _session != null || _ended.isNotEmpty;
    final status = !online
        ? 'Нет связи'
        : _closing
        ? 'Закрытие…'
        : _ended.isNotEmpty
        ? _ended
        : _session != null
        ? 'Подключено'
        : remote
        ? 'SSH'
        : 'Терминал';
    return Scaffold(
      backgroundColor: _background,
      appBar: AppBar(
        titleSpacing: 0,
        backgroundColor: _bar,
        foregroundColor: Colors.white,
        iconTheme: const IconThemeData(color: Colors.white),
        actionsIconTheme: const IconThemeData(color: Colors.white),
        title: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            Text(
              target,
              style: Hn.row.copyWith(
                color: root ? Colors.orangeAccent : Colors.white,
              ),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            Text(
              status,
              style: Hn.note.copyWith(color: _accent),
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
          ],
        ),
        actions: [
          if (started)
            ListenableBuilder(
              listenable: controller,
              builder: (_, _) => IconButton(
                tooltip: controller.selection == null
                    ? 'Копировать вывод'
                    : 'Копировать выделение',
                icon: const Icon(Icons.copy_outlined, size: 20),
                onPressed: _copy,
              ),
            ),
          if (_session != null) ...[
            IconButton(
              tooltip: 'Вставить',
              onPressed: _input ? _paste : null,
              icon: const Icon(Icons.paste_outlined, size: 20),
            ),
            IconButton(
              tooltip: 'Закрыть сеанс',
              onPressed: _closing ? null : _stop,
              icon: const Icon(
                Icons.stop_circle_outlined,
                color: Colors.deepOrangeAccent,
              ),
            ),
          ],
        ],
      ),
      body: SafeArea(
        child: Stack(
          fit: StackFit.expand,
          children: [
            Column(
              children: [
                Expanded(
                  child: ColoredBox(
                    color: _background,
                    child: x.TerminalView(
                      terminal,
                      key: view,
                      controller: controller,
                      backgroundOpacity: 0,
                      keyboardType: TextInputType.visiblePassword,
                      readOnly: !_input,
                      deleteDetection: true,
                      padding: const EdgeInsets.all(6),
                      textStyle: x.TerminalStyle(fontSize: _font, height: 1.28),
                      shortcuts: const {},
                      onKeyEvent: (_, event) {
                        if (event is KeyDownEvent &&
                            HardwareKeyboard.instance.isMetaPressed) {
                          if (event.logicalKey == LogicalKeyboardKey.keyC) {
                            unawaited(_copy());
                            return KeyEventResult.handled;
                          }
                          if (event.logicalKey == LogicalKeyboardKey.keyV) {
                            unawaited(_paste());
                            return KeyEventResult.handled;
                          }
                        }
                        return KeyEventResult.ignored;
                      },
                    ),
                  ),
                ),
                if (_ended.isNotEmpty)
                  TextButton(
                    onPressed: () => setState(() {
                      terminal = _emulator();
                      _ended = '';
                    }),
                    child: const Text(
                      'Новый сеанс',
                      style: TextStyle(color: _accent),
                    ),
                  )
                else
                  _keys(),
              ],
            ),
            if (!started)
              _openPanel()
            else if (_problem.isNotEmpty || _uncertain)
              Align(
                alignment: Alignment.topCenter,
                child: Material(
                  color: const Color(0xff4b3529),
                  child: Row(
                    children: [
                      Expanded(
                        child: Padding(
                          padding: const EdgeInsets.all(8),
                          child: Text(
                            _uncertain
                                ? 'Ввод не подтверждён. Проверь результат и открой новый сеанс.'
                                : _problem,
                            maxLines: 3,
                            overflow: TextOverflow.ellipsis,
                            style: Hn.note.copyWith(color: Colors.white),
                          ),
                        ),
                      ),
                      if (!_uncertain)
                        TextButton(
                          onPressed: !online
                              ? null
                              : () {
                                  setState(() => _problem = '');
                                  unawaited(_read());
                                },
                          child: const Text(
                            'Обновить',
                            style: TextStyle(color: _accent),
                          ),
                        ),
                    ],
                  ),
                ),
              ),
            if (!_foreground)
              const ColoredBox(
                color: _background,
                child: Center(child: Icon(Icons.lock_outline, color: _accent)),
              ),
          ],
        ),
      ),
    );
  }
}
