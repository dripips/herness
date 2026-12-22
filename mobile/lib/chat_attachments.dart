part of 'main.dart';

Future<ChatSource?> _chooseFiles(BuildContext context) =>
    showModalBottomSheet<ChatSource>(
      context: context,
      useSafeArea: true,
      showDragHandle: true,
      isScrollControlled: true,
      builder: (context) => SafeArea(
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              ListTile(
                leading: const Icon(
                  Icons.photo_library_outlined,
                  color: Hn.green,
                ),
                title: const Text('Фото'),
                subtitle: const Text('Снимки и скриншоты из медиатеки'),
                onTap: () => Navigator.pop(context, ChatSource.photos),
              ),
              ListTile(
                leading: const Icon(Icons.folder_outlined, color: Hn.green),
                title: const Text('Файлы'),
                subtitle: const Text('Изображения, текст, код и DOCX'),
                onTap: () => Navigator.pop(context, ChatSource.files),
              ),
              note(
                'До 6 файлов по 10 МБ, всего до 20 МБ. До 100 КБ текста в одном файле, суммарно до 140 КБ.',
              ),
            ],
          ),
        ),
      ),
    );

String _fileSize(dynamic bytes) {
  if (bytes is! int || bytes < 1) return '';
  if (bytes < 1024) return '$bytes Б';
  if (bytes < 1048576) return '${(bytes / 1024).ceil()} КБ';
  return '${(bytes / 1048576).toStringAsFixed(1)} МБ';
}

void _showAttachment(
  BuildContext context,
  ProjectLink channel,
  String name,
  Widget body,
) {
  Navigator.push(
    context,
    MaterialPageRoute<void>(
      fullscreenDialog: true,
      builder: (_) => ListenableBuilder(
        listenable: channel.client,
        builder: (_, _) => channel.grant == null
            ? _revoked
            : Scaffold(
                appBar: AppBar(
                  leading: const CloseButton(),
                  title: Text(
                    name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                  ),
                ),
                body: SafeArea(child: SizedBox.expand(child: body)),
              ),
      ),
    ),
  );
}

Widget _zoom(Uint8List bytes, String name) => ColoredBox(
  color: Colors.black,
  child: InteractiveViewer(
    maxScale: 8,
    child: Image.memory(
      bytes,
      semanticLabel: name,
      fit: BoxFit.contain,
      errorBuilder: (_, _, _) => const Center(
        child: Text(
          'Не удалось открыть изображение',
          style: TextStyle(color: Colors.white),
        ),
      ),
    ),
  ),
);

class _DraftFiles extends StatelessWidget {
  const _DraftFiles({
    required this.channel,
    required this.files,
    required this.narrow,
    required this.uploading,
    required this.remove,
  });
  final ProjectLink channel;
  final List<ChatFile> files;
  final bool narrow;
  final double? uploading;
  final void Function(ChatFile)? remove;

  void _open(BuildContext context, ChatFile file) => _showAttachment(
    context,
    channel,
    file.name,
    file.image
        ? _zoom(file.bytes, file.name)
        : SingleChildScrollView(
            padding: const EdgeInsets.all(Hn.md),
            child: SelectableText(utf8.decode(file.bytes), style: Hn.body),
          ),
  );

  @override
  Widget build(BuildContext context) {
    final progress = uploading;
    if (progress != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: Hn.md, vertical: 6),
        child: Column(
          children: [
            Text(
              progress == 1
                  ? 'Отправляю сообщение…'
                  : 'Загружаю вложения · ${(progress * 100).floor()} %',
              style: Hn.note,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
            ),
            const SizedBox(height: 4),
            LinearProgressIndicator(value: progress),
          ],
        ),
      );
    }
    return SizedBox(
      height: narrow ? 44 : 64,
      child: ListView(
        padding: EdgeInsets.fromLTRB(8, narrow ? 0 : 8, 0, 0),
        scrollDirection: Axis.horizontal,
        children: [
          for (final file in files)
            Container(
              margin: const EdgeInsets.only(right: 6),
              decoration: const BoxDecoration(
                color: Hn.fill,
                borderRadius: Hn.radius,
              ),
              child: Row(
                children: [
                  InkWell(
                    onTap: file.image || file.text
                        ? () => _open(context, file)
                        : null,
                    child: Padding(
                      padding: const EdgeInsets.only(left: 6),
                      child: Row(
                        children: [
                          if (file.image)
                            ClipRRect(
                              borderRadius: Hn.radius,
                              child: Image.memory(
                                file.bytes,
                                width: 36,
                                height: 36,
                                fit: BoxFit.cover,
                                cacheWidth: 120,
                                cacheHeight: 120,
                                errorBuilder: (_, _, _) =>
                                    const Icon(Icons.broken_image_outlined),
                              ),
                            )
                          else
                            const Icon(
                              Icons.description_outlined,
                              color: Hn.green,
                            ),
                          const SizedBox(width: 8),
                          SizedBox(
                            width: 108,
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              mainAxisAlignment: MainAxisAlignment.center,
                              children: [
                                Text(
                                  file.name,
                                  style: Hn.label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                                if (!narrow &&
                                    MediaQuery.textScalerOf(context)
                                            .scale(13) <=
                                        16)
                                  Text(
                                    _fileSize(file.bytes.length),
                                    style: Hn.note,
                                    maxLines: 1,
                                  ),
                              ],
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  IconButton(
                    tooltip: 'Убрать ${file.name}',
                    onPressed: remove == null ? null : () => remove!(file),
                    icon: const Icon(Icons.close, size: 18),
                  ),
                ],
              ),
            ),
        ],
      ),
    );
  }
}

// A long history can contain many images. Queue their small previews while
// keeping full-resolution transfers and chat commands independent.
class _Thumbnails {
  Future<void> last = Future<void>.value();
  void load(Future<void> Function() next) {
    last = last.then((_) => next());
  }
}

class _ChatAttachment extends StatelessWidget {
  const _ChatAttachment({
    super.key,
    required this.channel,
    required this.task,
    required this.media,
    required this.queue,
  });
  final ProjectLink channel;
  final String task;
  final Json media;
  final _Thumbnails queue;

  @override
  Widget build(BuildContext context) {
    final name = word(media['name']);
    final image = media['type'] == 'image' && idOk(media['id'], 32);
    return Padding(
      padding: const EdgeInsets.only(top: 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (image)
            ClipRRect(
              borderRadius: Hn.radius,
              child: SizedBox(
                height: 184,
                width: double.infinity,
                child: _RemoteImage(
                  channel: channel,
                  task: task,
                  media: media,
                  queue: queue,
                ),
              ),
            ),
          Row(
            children: [
              if (!image) ...[
                const Icon(
                  Icons.description_outlined,
                  size: 18,
                  color: Hn.muted,
                ),
                const SizedBox(width: 6),
              ],
              Flexible(
                child: Text(
                  group([
                    name,
                    _fileSize(media['size']),
                    if (media['previewOnly'] == true) 'Миниатюра',
                  ]),
                  maxLines: 2,
                  overflow: TextOverflow.ellipsis,
                  style: Hn.note,
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}

class _RemoteImage extends StatefulWidget {
  const _RemoteImage({
    required this.channel,
    required this.task,
    required this.media,
    this.queue,
  });
  final ProjectLink channel;
  final String task;
  final Json media;
  final _Thumbnails? queue;
  @override
  State<_RemoteImage> createState() => _RemoteImageState();
}

class _RemoteImageState extends State<_RemoteImage> {
  Uint8List? bytes;
  bool failed = false;
  double progress = 0;
  bool get preview => widget.queue != null;
  String get name => word(widget.media['name']);

  @override
  void initState() {
    super.initState();
    if (preview) {
      widget.queue!.load(load);
    } else {
      unawaited(load());
    }
  }

  Future<void> load() async {
    if (!mounted) return;
    if (failed) {
      setState(() {
        progress = 0;
        failed = false;
        bytes = null;
      });
    }
    try {
      final result = await readChatImage(
        widget.task,
        widget.media['id'],
        (action, data) {
          if (!mounted || !widget.channel.connected) throw 'Нет связи';
          return widget.channel.call(action, data);
        },
        (value) {
          if (mounted) setState(() => progress = value);
        },
        preview: preview,
      );
      if (mounted && widget.channel.grant != null) {
        setState(() => bytes = result);
      }
    } catch (_) {
      if (mounted) setState(() => failed = true);
    }
  }

  Widget _error() => Center(
    child: TextButton.icon(
      onPressed: load,
      icon: const Icon(Icons.refresh),
      label: const Text('Загрузить изображение ещё раз'),
    ),
  );

  @override
  Widget build(BuildContext context) {
    final data = bytes;
    if (failed) return _error();
    if (data == null) {
      return ColoredBox(
        color: Hn.fill,
        child: Center(
          child: CircularProgressIndicator(
            strokeWidth: 2,
            value: progress > 0 ? progress : null,
            semanticsLabel: 'Загрузка изображения',
          ),
        ),
      );
    }
    if (!preview) return _zoom(data, name);
    return Semantics(
      button: true,
      label: 'Открыть $name',
      child: GestureDetector(
        onTap: () => _showAttachment(
          context,
          widget.channel,
          name,
          widget.media['previewOnly'] == true
              ? _zoom(data, name)
              : _RemoteImage(
                  channel: widget.channel,
                  task: widget.task,
                  media: widget.media,
                ),
        ),
        child: ColoredBox(
          color: Hn.fill,
          child: Image.memory(
            data,
            fit: BoxFit.contain,
            errorBuilder: (_, _, _) => _error(),
          ),
        ),
      ),
    );
  }
}
