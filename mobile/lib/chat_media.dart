import 'dart:convert';
import 'dart:math';
import 'dart:typed_data';

import 'package:file_selector/file_selector.dart';
import 'package:image_picker/image_picker.dart';

import 'client.dart';

const maxChatFiles = 6;
const _mib = 1024 * 1024;
const _chunk = 45 * 1024; // Base64 plus the envelope must fit a Relay message.
const _types = {'image/jpeg', 'image/png', 'image/webp', 'image/gif'};
const _invalid = 'Компьютер прислал некорректное вложение. Попробуй ещё раз.';
const _unsupported = 'Поддерживаются PNG, JPEG, GIF, WebP, DOCX и текст UTF-8.';

enum ChatSource { photos, files }

typedef ChatPicker = Future<List<XFile>> Function(ChatSource, int);
typedef ChatMediaCall = Future<Json> Function(String, Json);

Future<List<XFile>> pickChatFiles(ChatSource source, int available) =>
    source == ChatSource.photos
    ? ImagePicker().pickMultiImage(
        limit: available,
        maxWidth: 2560,
        maxHeight: 2560,
        imageQuality: 92,
        requestFullMetadata: false,
      )
    : openFiles();

class ChatFile {
  ChatFile(this.name, this.bytes, {required this.image});
  final String name;
  final Uint8List bytes;
  final bool image;
  bool get text => !image && !name.toLowerCase().endsWith('.docx');
}

String? _imageType(Uint8List bytes) {
  if (bytes.length < 12) return null;
  final start = String.fromCharCodes(bytes.take(12));
  if (start.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (start.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (start.startsWith('GIF87a') || start.startsWith('GIF89a')) {
    return 'image/gif';
  }
  if (start.startsWith('RIFF') && start.endsWith('WEBP')) return 'image/webp';
  return null;
}

int _sum(Iterable<ChatFile> files) =>
    files.fold(0, (total, file) => total + file.bytes.length);

/// Read local copies only. Nothing leaves the phone before pressing Send.
Future<List<ChatFile>> stageChatFiles(
  List<ChatFile> draft,
  List<XFile> picks,
) async {
  if (draft.length + picks.length > maxChatFiles) {
    throw 'В одном сообщении может быть до 6 вложений.';
  }
  var total = _sum(draft), textSize = _sum(draft.where((f) => f.text));
  final result = <ChatFile>[];
  for (final pick in picks) {
    final name = pick.name;
    if (name.trim().isEmpty ||
        name == '.' ||
        name == '..' ||
        name.length > 255 ||
        name.contains(RegExp(r'[/\\:\x00-\x1f\x7f-\x9f]'))) {
      throw 'Переименуй файл и попробуй снова.';
    }
    final size = await pick.length();
    if (size <= 0) throw 'Файл «$name» пуст.';
    if (size > 10 * _mib) throw 'Файл «$name» больше 10 МБ.';
    total += size;
    if (total > 20 * _mib) {
      throw 'Вложения в одном сообщении занимают больше 20 МБ.';
    }
    final bytes = await pick.readAsBytes();
    if (bytes.length != size) throw 'Файл изменился. Выбери его заново.';
    final file = ChatFile(name, bytes, image: _imageType(bytes) != null);
    final ext = name.toLowerCase().split('.').last;
    if (file.text) {
      if (ext == 'pdf' || String.fromCharCodes(bytes.take(5)) == '%PDF-') {
        throw 'Для PDF приложи скриншот страницы или скопируй нужный текст.';
      }
      if (ext == 'heic' || ext == 'heif') {
        throw 'Выбери снимок через «Фото», чтобы отправить его в JPEG.';
      }
      if (size > 100 * 1024) throw 'В одном файле может быть до 100 КБ текста.';
      try {
        final text = utf8.decode(bytes);
        if (text.trim().isEmpty ||
            text.contains(RegExp(r'[\x00-\x08\x0b\x0e-\x1f\x7f-\x9f]'))) {
          throw _unsupported;
        }
      } on FormatException {
        throw _unsupported;
      }
      textSize += size;
      if (textSize > 140 * 1024) throw 'Во вложениях больше 140 КБ текста.';
    }
    result.add(file);
  }
  return result;
}

Future<List<String>> uploadChatFiles(
  List<ChatFile> files,
  String? task,
  ChatMediaCall call,
  void Function(double) progress,
) async {
  final ids = <String>[];
  final total = _sum(files);
  var sent = 0;
  for (final file in files) {
    final upload = nonce(), size = file.bytes.length;
    for (var offset = 0; offset < size; offset += _chunk) {
      final end = min(offset + _chunk, size);
      final reply = await call('mediaUpload', {
        'task': task,
        'upload': upload,
        'name': file.name,
        'size': size,
        'offset': offset,
        'data': base64Encode(Uint8List.sublistView(file.bytes, offset, end)),
      });
      if (reply['next'] != end ||
          reply['total'] != size ||
          reply['complete'] != (end == size)) {
        throw 'Компьютер не подтвердил загрузку вложения. Попробуй ещё раз.';
      }
      sent += end - offset;
      progress(sent / total);
    }
    ids.add(upload);
  }
  return ids;
}

/// Do not trust declared sizes, formats, or offsets from a paired peer.
Future<Uint8List> readChatImage(
  String task,
  String id,
  ChatMediaCall call,
  void Function(double) progress, {
  required bool preview,
}) async {
  if (!idOk(id, 32)) throw _invalid;
  final limit = (preview ? 4 : 32) * _mib;
  Uint8List? bytes;
  String? mime;
  var offset = 0;
  do {
    final result = await call('mediaRead', {
      'task': task,
      'id': id,
      'offset': offset,
      if (preview) 'preview': true,
    });
    final total = result['total'], data = result['data'];
    mime ??= word(result['mime']);
    if (total is! int ||
        total < 1 ||
        total > limit ||
        (bytes != null && bytes.length != total) ||
        !_types.contains(mime) ||
        mime != result['mime'] ||
        data is! String ||
        data.isEmpty ||
        data.length > _chunk * 4 ~/ 3) {
      throw _invalid;
    }
    final Uint8List part;
    try {
      part = base64Decode(data);
    } on FormatException {
      throw _invalid;
    }
    final next = offset + part.length;
    if (part.isEmpty ||
        next > total ||
        result['next'] != next ||
        (next < total && part.length != _chunk)) {
      throw _invalid;
    }
    bytes ??= Uint8List(total);
    bytes.setRange(offset, next, part);
    offset = next;
    progress(offset / total);
  } while (offset < bytes.length);
  if (_imageType(bytes) != mime) throw _invalid;
  return bytes;
}
