# Как доработать Herness

Создай ветку в своём форке. Команды ниже выполняй из корня клона. Для начала выбери ту часть приложения, которую меняешь.

## Настольное приложение

Нужны Node.js 24 с npm, стабильный Rust от 1.94 с Cargo и [системные зависимости Tauri](https://v2.tauri.app/start/prerequisites/). Для браузерных тестов установи Google Chrome.

```sh
npm ci
npm ci --prefix relay --omit=dev --ignore-scripts
npm run build
npm run tauri -- dev
```

Исходники интерфейса лежат в `ui/`, код Tauri в `src-tauri/src/`. После изменения интерфейса повтори `npm run build` перед отдельными тестами. Каталог `dist/` генерируется автоматически. Для реальных задач нужен настроенный Codex CLI.

Отладочная сборка запускается без встроенного Graphify. Для графа, семантического поиска и сборки релиза подготовь среду с помощью Python 3.10+ и curl. Скрипт загружает зависимости и модель из [списка версий](scripts/graph-runtime.lock.json), проверяет SHA-256 и сохраняет их в `.tools/graph-bundles/`.

| Платформа | Подготовка среды | Сборка приложения |
| --- | --- | --- |
| macOS 14+ на Apple Silicon | `python3 scripts/graph-runtime.py mac` | `npm run tauri build -- --bundles app` |
| [Windows x64](WINDOWS.md) | `python scripts/graph-runtime.py win` | `npm run tauri build -- --bundles nsis` |

Готовый пакет появится в `src-tauri/target/release/bundle/`. Для повторной подготовки среды с заполненным кэшем добавь `--offline` к команде Python.

## Проверки

Для тестов мастера Relay понадобятся Bash и tar. `node tests/relay-install.mjs` выполняет сценарии в изолированных каталогах с имитацией системных команд. Для локальных TLS-тестов `npm run test:relay-mobile` понадобятся OpenSSL, Flutter и тестовый мост из `node tests/link-harness.mjs --build`.

| Что изменилось | Что запустить |
| --- | --- |
| Прокрутка окна | `node tests/overscroll.mjs` в Chrome. Для WebKit задай `HERNESS_TEST_BROWSER=webkit`, при необходимости укажи `HERNESS_WEBKIT_PATH`. |
| Управление чатом, вложения и терминалы телефона | `node tests/phone-control.mjs`, `node tests/phone-media.mjs` и `node tests/phone-terminal.mjs` |
| Редактор и просмотр документов | `node tests/workbench.mjs` и `node tests/preview.mjs` |
| Профили серверов и доступ с телефона | `node tests/servers.mjs` и `node tests/phone-workspace.mjs` |
| Rust | `cargo test --locked --manifest-path src-tauri/Cargo.toml` |
| Rust со встроенным Graphify | После подготовки среды запусти `cargo test --release --locked --manifest-path src-tauri/Cargo.toml` |
| [Relay](relay/README.md) | `npm test --prefix relay` |
| Весь настольный интерфейс | Собери мост командой `node tests/link-harness.mjs --build`, затем запусти `npm test`. Без моста часть проверок связи пропускается. |

Для [мобильного клиента](mobile/README.md) нужен Flutter от 3.47 с Dart от 3.13.3. В каталоге `mobile/` последовательно выполни `flutter pub get`, `flutter analyze` и `flutter test`. Для сквозного теста вернись в корень проекта, собери интерфейс и мост, затем запусти `npm run test:relay-mobile`. Тест использует временный локальный Relay.

## Перед отправкой pull request

Опиши проблему, способ воспроизведения и ожидаемый результат. Для исправления ошибки добавь проверку, которая её воспроизводит. Укажи ОС, выполненные команды и что осталось непроверенным. Для изменений интерфейса приложи снимок с тестовыми данными.

Проверь `git diff --cached` и вложения. Убери ключи, пароли, коды сопряжения, реальные адреса серверов, базы данных, переписку и данные подписи приложений. Не включай в коммит зависимости, кэш или готовые сборки.
