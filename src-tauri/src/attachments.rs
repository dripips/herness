//! Only the native picker can supply a path. Pasted and dropped files arrive
//! as bytes. Codex receives fresh, metadata-free images from this process only.
use base64::{engine::general_purpose::STANDARD, Engine};
use crypto_box::aead::{rand_core::RngCore, OsRng};
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata};
use std::io::{Cursor, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tauri::Manager;

type Result<T> = std::result::Result<T, String>;
const MAX_COUNT: usize = 6;
const MAX_FILE: usize = 10 * 1024 * 1024;
const MAX_TEXT: usize = 100 * 1024;
const CACHE: &str = "attachment-images";
const LARGE: &str = "Размер файла превышает 10 МБ.";
const TOO_MANY: &str = "Можно прикрепить до 6 файлов.";
const TOO_LONG: &str = "Текст вложения превышает 100 КБ. Выбери нужный фрагмент.";
const NO_FILE: &str = "Не удалось прочитать вложение. Выбери обычный файл.";
const BAD_IMAGE: &str = "Не удалось открыть изображение. Проверь формат и размеры.";
const BAD_TEXT: &str = "Выбери текст UTF-8, DOCX или изображение PNG, JPEG, WebP, GIF.";
const BAD_DOC: &str = "Не удалось извлечь основной текст из DOCX. Скопируй нужный фрагмент.";
const STORAGE: &str = "Не удалось подготовить временное вложение.";
const EXPIRED: &str = "Изображение изменилось или недоступно. Прикрепи его заново.";

// Serialize decoding to keep peak memory bounded even for simultaneous drops.
static DECODE: Mutex<()> = Mutex::new(());
static IMAGES: Mutex<BTreeMap<String, (PathBuf, [u8; 32])>> = Mutex::new(BTreeMap::new());

fn random_id() -> Result<String> {
    let mut bytes = [0; 16];
    OsRng.try_fill_bytes(&mut bytes).map_err(|_| STORAGE)?;
    Ok(format!("{:032x}", u128::from_be_bytes(bytes)))
}

fn ordinary(m: &Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;
        if m.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return false;
        }
    }
    !m.is_symlink()
}

pub(crate) fn read_file(path: &Path) -> Result<Vec<u8>> {
    let valid = |m: &Metadata| ordinary(m) && m.is_file();
    if !path.symlink_metadata().is_ok_and(|m| valid(&m)) {
        return Err(NO_FILE.into());
    }
    let mut options = File::options();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        use windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT;
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let file = options.open(path).map_err(|_| NO_FILE)?;
    let meta = file.metadata().map_err(|_| NO_FILE)?;
    if !valid(&meta) {
        return Err(NO_FILE.into());
    }
    if meta.len() > MAX_FILE as u64 {
        return Err(LARGE.into());
    }
    let mut bytes = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_FILE as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| NO_FILE)?;
    if bytes.len() > MAX_FILE {
        return Err(LARGE.into());
    }
    Ok(bytes)
}

fn cache(dir: &Path, create: bool) -> Result<PathBuf> {
    let path = dir.join(CACHE);
    if create {
        let mut builder = fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            builder.mode(0o700);
        }
        if let Err(e) = builder.create(&path) {
            if e.kind() != std::io::ErrorKind::AlreadyExists {
                return Err(STORAGE.into());
            }
        }
    }
    let meta = path.symlink_metadata().map_err(|_| STORAGE)?;
    if !dir.is_absolute() || !ordinary(&meta) || !meta.is_dir() {
        return Err(STORAGE.into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o077 != 0 {
            return Err(STORAGE.into());
        }
    }
    Ok(path)
}

fn stage(dir: &Path, id: &str, data: &[u8]) -> Result<()> {
    let path = cache(dir, true)?.join(format!("{id}.png"));
    let mut images = IMAGES.lock().map_err(|_| STORAGE)?;
    let mut options = File::options();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut out = options
        .write(true)
        .create_new(true)
        .open(&path)
        .map_err(|_| STORAGE)?;
    if out.write_all(data).is_err() {
        drop(out);
        let _ = fs::remove_file(path);
        return Err(STORAGE.into());
    }
    images.insert(id.into(), (path, Sha256::digest(data).into()));
    Ok(())
}

fn staged_image(root: &Path, id: &str) -> Result<(PathBuf, Vec<u8>)> {
    let (path, digest) = IMAGES
        .lock()
        .map_err(|_| EXPIRED)?
        .get(id)
        .cloned()
        .ok_or(EXPIRED)?;
    if path.parent() != Some(root) {
        return Err(EXPIRED.into());
    }
    let bytes = read_file(&path).map_err(|_| EXPIRED)?;
    if <[u8; 32]>::from(Sha256::digest(&bytes)) != digest {
        return Err(EXPIRED.into());
    }
    Ok((path, bytes))
}

pub(crate) fn staged_thumbnail(dir: &Path, id: &str) -> Result<Vec<u8>> {
    let (_, bytes) = staged_image(&cache(dir, false)?, id)?;
    let image = decode(&bytes, ImageFormat::Png)?;
    if image.width() <= 768 && image.height() <= 576 {
        png(&image)
    } else {
        png(&image.thumbnail(768, 576))
    }
}

pub fn resolve(dir: &Path, ids: &[String]) -> Result<Vec<String>> {
    if ids.is_empty() {
        return Ok(vec![]);
    }
    if ids.len() > MAX_COUNT {
        return Err(TOO_MANY.into());
    }
    let root = cache(dir, false).map_err(|_| EXPIRED)?;
    let mut result = Vec::new();
    for id in ids {
        let (path, _) = staged_image(&root, id)?;
        if result.contains(&path) {
            return Err(EXPIRED.into());
        }
        result.push(path);
    }
    result
        .iter()
        .map(|p| p.to_str().map(str::to_owned).ok_or_else(|| EXPIRED.into()))
        .collect()
}

// Called after acquiring the exclusive workspace lock. Don't recurse into
// directories or remove unrelated files if the cache ever changes shape.
pub fn clean(dir: &Path) {
    let Ok(root) = cache(dir, false) else { return };
    let Ok(mut images) = IMAGES.lock() else {
        return;
    };
    images.retain(|_, (path, _)| path.parent() != Some(&root));
    let Ok(files) = fs::read_dir(root) else {
        return;
    };
    for file in files.flatten() {
        if file
            .file_name()
            .to_str()
            .and_then(|s| s.strip_suffix(".png"))
            .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
            && file.file_type().is_ok_and(|kind| kind.is_file())
        {
            let _ = fs::remove_file(file.path());
        }
    }
}

fn png(image: &DynamicImage) -> Result<Vec<u8>> {
    let mut output = Cursor::new(Vec::new());
    image
        .write_to(&mut output, ImageFormat::Png)
        .map_err(|_| BAD_IMAGE)?;
    Ok(output.into_inner())
}

fn decode(bytes: &[u8], format: ImageFormat) -> Result<DynamicImage> {
    let _guard = DECODE.lock().map_err(|_| BAD_IMAGE)?;
    let mut reader = ImageReader::with_format(Cursor::new(bytes), format);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(16384);
    limits.max_image_height = Some(16384);
    limits.max_alloc = Some(128 * 1024 * 1024);
    reader.limits(limits);
    let mut decoder = reader.into_decoder().map_err(|_| BAD_IMAGE)?;
    let (width, height) = decoder.dimensions();
    if width == 0
        || height == 0
        || u64::from(width) * u64::from(height) > 25_000_000
        || decoder.total_bytes() > 128 * 1024 * 1024
    {
        return Err(BAD_IMAGE.into());
    }
    let orientation = decoder.orientation().map_err(|_| BAD_IMAGE)?;
    // DynamicImage decodes the first frame for animations. Re-encoding from
    // pixels drops the input's EXIF, embedded text and any trailing data.
    let mut image = DynamicImage::from_decoder(decoder).map_err(|_| BAD_IMAGE)?;
    image.apply_orientation(orientation);
    Ok(image)
}

pub(crate) fn generated_png(bytes: &[u8]) -> Result<(Vec<u8>, Vec<u8>, u32, u32)> {
    let format = image::guess_format(bytes).map_err(|_| BAD_IMAGE)?;
    if !matches!(
        format,
        ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP
    ) {
        return Err(BAD_IMAGE.into());
    }
    let image = decode(bytes, format)?;
    let preview = png(&image.thumbnail(768, 576))?;
    let full = png(&image)?;
    if full.len() > 32 * 1024 * 1024 {
        return Err(BAD_IMAGE.into());
    }
    Ok((full, preview, image.width(), image.height()))
}

fn picture(bytes: &[u8], format: ImageFormat) -> Result<(Vec<u8>, String)> {
    let mut image = decode(bytes, format)?;
    if image.width().max(image.height()) > 4096 {
        image = image.thumbnail(4096, 4096);
    }
    if image.color().bits_per_pixel() > 32 {
        image = DynamicImage::ImageRgba8(image.into_rgba8());
    }
    let preview = png(&image.thumbnail(160, 120))?;
    let mut data = png(&image)?;
    if data.len() > MAX_FILE {
        data = png(&image.thumbnail(1536, 1536))?;
    }
    if data.len() > MAX_FILE {
        return Err(LARGE.into());
    }
    Ok((
        data,
        format!("data:image/png;base64,{}", STANDARD.encode(preview)),
    ))
}

// Read just Word's main story. Relationships, headers, media and other ZIP
// members never leave the archive. No DTDs or custom entities.
fn docx(bytes: &[u8]) -> Result<String> {
    use quick_xml::{
        events::Event,
        name::{Namespace, ResolveResult},
        reader::NsReader,
    };
    const MAX_XML: u64 = 2 * 1024 * 1024;
    let mut zip = zip::ZipArchive::new(Cursor::new(bytes)).map_err(|_| BAD_DOC)?;
    let document = zip.by_name("word/document.xml").map_err(|_| BAD_DOC)?;
    if !document.is_file() || document.encrypted() || document.size() > MAX_XML {
        return Err(BAD_DOC.into());
    }
    let mut xml = String::new();
    document
        .take(MAX_XML + 1)
        .read_to_string(&mut xml)
        .map_err(|_| BAD_DOC)?;
    if xml.len() as u64 > MAX_XML {
        return Err(BAD_DOC.into());
    }
    let mut reader = NsReader::from_str(&xml);
    reader.config_mut().expand_empty_elements = true;
    let mut text = String::new();
    let mut inside = false;
    let mut depth = 0u32;
    loop {
        let (ns, event) = reader.read_resolved_event().map_err(|_| BAD_DOC)?;
        let word = matches!(
            ns,
            ResolveResult::Bound(Namespace(
                "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
                    | "http://purl.oclc.org/ooxml/wordprocessingml/main"
            ))
        );
        match event {
            Event::Start(e) => {
                depth += 1;
                if depth > 128 {
                    return Err(BAD_DOC.into());
                }
                if word {
                    match e.local_name().as_ref() {
                        "t" => inside = true,
                        "tab" => text.push('\t'),
                        "br" | "cr" => text.push('\n'),
                        _ => (),
                    }
                }
            }
            Event::End(e) => {
                depth = depth.checked_sub(1).ok_or(BAD_DOC)?;
                if word {
                    match e.local_name().as_ref() {
                        "t" => inside = false,
                        "p" => text.push('\n'),
                        _ => (),
                    }
                }
            }
            Event::Text(s) if inside => text.push_str(&s),
            Event::CData(s) if inside => text.push_str(&s),
            Event::GeneralRef(s) if inside => {
                if let Some(ch) = s.resolve_char_ref().map_err(|_| BAD_DOC)? {
                    text.push(ch);
                } else {
                    text.push_str(quick_xml::escape::resolve_xml_entity(&s).ok_or(BAD_DOC)?);
                }
            }
            Event::DocType(_) => return Err(BAD_DOC.into()),
            Event::Eof if depth == 0 => break,
            Event::Eof => return Err(BAD_DOC.into()),
            _ => (),
        }
        if text.len() > MAX_TEXT + 1 {
            return Err(TOO_LONG.into());
        }
    }
    if text.trim().is_empty() {
        return Err(BAD_DOC.into());
    }
    if text.ends_with('\n') {
        text.pop();
    }
    Ok(text)
}

fn prepare(dir: &Path, name: &str, bytes: Vec<u8>) -> Result<Value> {
    if name.trim().is_empty()
        || name.len() > 1024
        || name == "."
        || name == ".."
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
        || bytes.is_empty()
    {
        return Err(NO_FILE.into());
    }
    let size = bytes.len();
    if size > MAX_FILE {
        return Err(LARGE.into());
    }
    let ext = name
        .rsplit_once('.')
        .map(|(_, e)| e.to_ascii_lowercase())
        .unwrap_or_default();
    let id = random_id()?;
    if let Ok(format) = image::guess_format(&bytes) {
        if !matches!(
            format,
            ImageFormat::Png | ImageFormat::Jpeg | ImageFormat::WebP | ImageFormat::Gif
        ) {
            return Err(BAD_TEXT.into());
        }
        let (data, preview) = picture(&bytes, format)?;
        stage(dir, &id, &data)?;
        return Ok(json!({"id":id,"name":name,"size":size,"kind":"image","preview":preview}));
    }
    if ext == "pdf" || bytes.starts_with(b"%PDF-") {
        return Err("Для PDF приложи скриншот страницы или скопируй нужный текст.".into());
    }
    if matches!(ext.as_str(), "png" | "jpg" | "jpeg" | "gif" | "webp") {
        return Err(BAD_IMAGE.into());
    }
    let text = if ext == "docx" {
        docx(&bytes)?
    } else {
        if size > MAX_TEXT {
            return Err(TOO_LONG.into());
        }
        String::from_utf8(bytes).map_err(|_| BAD_TEXT)?
    };
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    if text.len() > MAX_TEXT {
        return Err(TOO_LONG.into());
    }
    if text.trim().is_empty()
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}'))
    {
        return Err(BAD_TEXT.into());
    }
    Ok(json!({"id":id,"name":name,"size":size,"kind":"text","text":text}))
}

fn selected(dir: &Path, files: &[PathBuf]) -> Result<Vec<Value>> {
    if files.len() > MAX_COUNT {
        return Err(TOO_MANY.into());
    }
    let mut items = Vec::new();
    for file in files {
        let item = read_file(file).and_then(|bytes| {
            let name = file.file_name().and_then(|s| s.to_str()).ok_or(NO_FILE)?;
            prepare(dir, name, bytes)
        });
        match item {
            Ok(item) => items.push(item),
            Err(error) => {
                if let Ok(mut images) = IMAGES.lock() {
                    for item in items {
                        if let Some((path, _)) =
                            item["id"].as_str().and_then(|id| images.remove(id))
                        {
                            let _ = fs::remove_file(path);
                        }
                    }
                }
                return Err(error);
            }
        }
    }
    Ok(items)
}

fn pasted(dir: &Path, name: &str, encoded: &str) -> Result<Value> {
    if encoded.len() > MAX_FILE.div_ceil(3) * 4 {
        return Err(LARGE.into());
    }
    prepare(dir, name, STANDARD.decode(encoded).map_err(|_| NO_FILE)?)
}

#[tauri::command]
pub async fn choose_attachments(app: tauri::AppHandle) -> Result<Vec<Value>> {
    let Some(files) = rfd::AsyncFileDialog::new()
        .set_title("Прикрепить файлы")
        .pick_files()
        .await
    else {
        return Ok(vec![]);
    };
    let paths: Vec<_> = files.iter().map(|file| file.path().to_owned()).collect();
    let dir = app.path().app_data_dir().map_err(|_| STORAGE)?;
    tauri::async_runtime::spawn_blocking(move || selected(&dir, &paths))
        .await
        .map_err(|_| STORAGE)?
}

#[tauri::command]
pub async fn paste_attachment(
    app: tauri::AppHandle,
    name: String,
    base64: String,
) -> Result<Value> {
    let dir = app.path().app_data_dir().map_err(|_| STORAGE)?;
    tauri::async_runtime::spawn_blocking(move || pasted(&dir, &name, &base64))
        .await
        .map_err(|_| STORAGE)?
}

// A phone can close or lose its grant between uploading an image and sending
// the message. Only retire an exact, process-local handle in our cache.
fn discard(dir: &Path, id: &str) -> Result<()> {
    let root = cache(dir, false)?;
    let mut images = IMAGES.lock().map_err(|_| STORAGE)?;
    let (path, _) = images.get(id).ok_or(EXPIRED)?;
    if path.parent() != Some(&root) {
        return Err(EXPIRED.into());
    }
    fs::remove_file(path).map_err(|_| STORAGE)?;
    images.remove(id);
    Ok(())
}

#[tauri::command]
pub async fn discard_attachment(app: tauri::AppHandle, id: String) -> Result<()> {
    let dir = app.path().app_data_dir().map_err(|_| STORAGE)?;
    discard(&dir, &id)
}

#[cfg(test)]
mod tests {
    use super::*;
    use zip::write::SimpleFileOptions;

    struct Scratch(PathBuf);
    impl Scratch {
        fn new() -> Self {
            let path = std::env::temp_dir().join(format!("herness-files-{}", random_id().unwrap()));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }
    impl Drop for Scratch {
        fn drop(&mut self) {
            clean(&self.0);
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn sample(format: ImageFormat) -> Vec<u8> {
        let mut bytes = Cursor::new(Vec::new());
        DynamicImage::new_rgb8(320, 180)
            .write_to(&mut bytes, format)
            .unwrap();
        bytes.into_inner()
    }

    #[test]
    fn text_stays_in_memory_and_names_are_not_paths() {
        let tmp = Scratch::new();
        let outside = Scratch::new();
        let file = outside.0.join("проект.rs");
        let text = "fn main() { println!(\"Привет\"); }\n";
        fs::write(&file, format!("\u{feff}{text}")).unwrap();
        let item = selected(&tmp.0, &[file]).unwrap().pop().unwrap();
        assert_eq!(item["name"], "проект.rs");
        assert_eq!(item["kind"], "text");
        assert_eq!(item["text"], text);
        assert_eq!(item["size"], text.len() + 3);
        assert!(!item.to_string().contains(outside.0.to_str().unwrap()));
        assert!(resolve(&tmp.0, &[item["id"].as_str().unwrap().into()]).is_err());
        assert_eq!(fs::read_dir(&tmp.0).unwrap().count(), 0);
        for name in [
            "../note.txt",
            "/path/key",
            "C:\\path\\file",
            "bad\nname",
            "",
        ] {
            assert!(pasted(&tmp.0, name, &STANDARD.encode(text)).is_err());
        }
        assert!(pasted(&tmp.0, "file.txt", "?bad-base64").is_err());
        assert!(pasted(&tmp.0, "file.txt", &STANDARD.encode(text)).is_ok());
        assert!(resolve(&tmp.0, &[]).unwrap().is_empty());
    }

    #[test]
    fn images_are_decoded_reencoded_and_scoped_to_workspace() {
        let tmp = Scratch::new();
        let other = Scratch::new();
        let mut ids = Vec::new();
        for format in [
            ImageFormat::Png,
            ImageFormat::Jpeg,
            ImageFormat::WebP,
            ImageFormat::Gif,
        ] {
            let mut data = sample(format);
            if format == ImageFormat::Png {
                data.extend_from_slice(b"trailing_payload");
            }
            let item = pasted(&tmp.0, "снимок", &STANDARD.encode(&data)).unwrap();
            assert_eq!(item["kind"], "image");
            assert!(item.get("text").is_none());
            assert!(!item.to_string().contains(tmp.0.to_str().unwrap()));
            let thumb = STANDARD
                .decode(
                    item["preview"]
                        .as_str()
                        .unwrap()
                        .strip_prefix("data:image/png;base64,")
                        .unwrap(),
                )
                .unwrap();
            let preview = image::load_from_memory(&thumb).unwrap();
            assert_eq!((preview.width(), preview.height()), (160, 90));
            let id = item["id"].as_str().unwrap().to_owned();
            assert_eq!(id.len(), 32);
            assert!(!ids.contains(&id));
            ids.push(id);
        }
        let paths = resolve(&tmp.0, &ids).unwrap();
        assert_eq!(paths.len(), 4);
        for (path, id) in paths.iter().zip(&ids) {
            assert_eq!(Path::new(path), tmp.0.join(CACHE).join(format!("{id}.png")));
            let data = fs::read(path).unwrap();
            assert_eq!(image::guess_format(&data).unwrap(), ImageFormat::Png);
            assert!(!data.ends_with(b"trailing_payload"));
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                assert_eq!(
                    fs::metadata(path).unwrap().permissions().mode() & 0o777,
                    0o600
                );
                assert_eq!(
                    fs::metadata(tmp.0.join(CACHE))
                        .unwrap()
                        .permissions()
                        .mode()
                        & 0o777,
                    0o700
                );
            }
        }
        cache(&other.0, true).unwrap();
        assert!(resolve(&other.0, &ids).is_err());
        assert!(staged_thumbnail(&other.0, &ids[0]).is_err());
        let thumb = staged_thumbnail(&tmp.0, &ids[0]).unwrap();
        let image = image::load_from_memory(&thumb).unwrap();
        assert!(image.width() <= 768 && image.height() <= 576);
        assert!(discard(&other.0, &ids[1]).is_err());
        assert!(discard(&tmp.0, "../workspace.lock").is_err());
        assert!(resolve(&tmp.0, &vec![ids[0].clone(); 2]).is_err());
        assert!(resolve(&tmp.0, &["../workspace.lock".into()]).is_err());
        let mut altered = fs::read(&paths[0]).unwrap();
        altered[10] ^= 1;
        fs::write(&paths[0], altered).unwrap();
        assert!(resolve(&tmp.0, &ids).is_err());
        assert!(staged_thumbnail(&tmp.0, &ids[0]).is_err());
        discard(&tmp.0, &ids[1]).unwrap();
        assert!(!Path::new(&paths[1]).exists());
        assert!(resolve(&tmp.0, &ids[1..2]).is_err());
        let keep = tmp.0.join(CACHE).join("unrelated.png");
        fs::write(&keep, b"other").unwrap();
        clean(&tmp.0);
        assert!(keep.is_file());
        assert!(paths.iter().all(|p| !Path::new(p).exists()));
        assert!(resolve(&tmp.0, &ids[1..]).is_err());
    }

    #[test]
    fn reject_invalid_large_binary_and_incomplete_selection() {
        let tmp = Scratch::new();
        for (name, data) in [
            ("bad.webp", b"not an image".to_vec()),
            ("bad.png", b"\x89PNG\r\n\x1a\n".to_vec()),
            ("file.bin", vec![65, 0, 66]),
            ("file.dat", vec![0xff, 0xff]),
            ("report.pdf", b"%PDF-1.6".to_vec()),
            ("file.txt", vec![65; MAX_TEXT + 1]),
            ("file.jpg", vec![65; MAX_FILE + 1]),
        ] {
            assert!(prepare(&tmp.0, name, data).is_err(), "{name}");
        }
        assert!(selected(&tmp.0, &vec![tmp.0.clone(); MAX_COUNT + 1]).is_err());
        assert!(read_file(&tmp.0).is_err());
        let valid = tmp.0.join("test.png");
        fs::write(&valid, sample(ImageFormat::Png)).unwrap();
        let invalid = tmp.0.join("invalid.png");
        fs::write(&invalid, [0u8]).unwrap();
        assert!(selected(&tmp.0, &[valid, invalid]).is_err());
        assert_eq!(fs::read_dir(tmp.0.join(CACHE)).unwrap().count(), 0);
    }

    #[cfg(unix)]
    #[test]
    fn cannot_follow_symlinks_or_clean_another_directory() {
        use std::os::unix::fs::symlink;
        let tmp = Scratch::new();
        let other = Scratch::new();
        let src = other.0.join("a".repeat(32) + ".png");
        fs::write(&src, sample(ImageFormat::Png)).unwrap();
        symlink(&other.0, tmp.0.join(CACHE)).unwrap();
        assert!(prepare(&tmp.0, "shot.png", fs::read(&src).unwrap()).is_err());
        clean(&tmp.0);
        assert!(src.exists());
        fs::remove_file(tmp.0.join(CACHE)).unwrap();
        let alias = tmp.0.join("alias.png");
        symlink(&src, &alias).unwrap();
        assert!(selected(&tmp.0, &[alias]).is_err());
        let item = selected(&tmp.0, &[src]).unwrap().remove(0);
        let ids = [item["id"].as_str().unwrap().to_owned()];
        let path = resolve(&tmp.0, &ids).unwrap().remove(0);
        let copied = other.0.join("identical.png");
        fs::rename(&path, &copied).unwrap();
        symlink(&copied, &path).unwrap();
        assert!(resolve(&tmp.0, &ids).is_err());
    }

    fn document(body: &str) -> Vec<u8> {
        let mut archive = zip::ZipWriter::new(Cursor::new(Vec::new()));
        for (name, content) in [
            ("word/document.xml", body),
            (
                "word/_rels/document.xml.rels",
                "https://unused.invalid/metadata",
            ),
            ("word/comments.xml", "ignored"),
        ] {
            archive
                .start_file(name, SimpleFileOptions::default())
                .unwrap();
            archive.write_all(content.as_bytes()).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    #[test]
    fn docx_reads_only_main_text_and_limits_expansion() {
        let tmp = Scratch::new();
        let xml = |s: &str| {
            format!(
                r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>{s}</w:body></w:document>"#
            )
        };
        let data=document(&xml("<w:p><w:r><w:t>Заказ &amp; оплата</w:t><w:tab/><w:t>&#x2116;3</w:t></w:r></w:p><w:p><w:t>Готово</w:t></w:p>"));
        let size = data.len();
        let result = prepare(&tmp.0, "Отчёт.DOCX", data).unwrap();
        assert_eq!(result["text"], "Заказ & оплата\t№3\nГотово");
        assert_eq!(result["size"], size);
        assert!(docx(&document(&format!("<!DOCTYPE x>{}", xml("<w:t>foo</w:t>")))).is_err());
        assert!(docx(&document(&xml("<w:t>&custom;</w:t>"))).is_err());
        assert!(docx(&document(&xml("<w:t>missing end"))).is_err());
        assert!(docx(&document(&xml(&format!(
            "<w:t>{}</w:t>",
            "Я".repeat(MAX_TEXT)
        ))))
        .is_err());
        assert!(docx(&document(&xml(&" ".repeat(2 * 1024 * 1024)))).is_err());
    }
}
