# Roblox Story Studio

A macOS app that turns a written story into a Roblox-style video (YouTube, Shorts, TikTok, Reels).

## От фильма 16:9 до Shorts и YouTube

Этот маршрут описывает ветку `fix/tts-clean-m4` после сборки №33. В №33 уже есть YouTube. Для проверки проекта, локальных профилей, возврата к импорту и проверки экспорта нужна следующая сборка.

1. **Сценарий.** Выберите 16:9 и язык истории. Создайте сценарий из концепции или импортируйте текст. В «Анализе» проверьте говорящих и границы сцен. Откройте «Проверка проекта» и нажмите на подсказку со стрелкой. После сохранения правок нажмите «Проверить снова».
2. **Персонажи и голос.** Добавьте снимок в «Персонажах», привяжите его в «Анализе». В «Озвучке» выберите голос и откройте «Локальные профили» → «Сохранить профиль». В другом проекте импортируйте тот же снимок, найдите подсказку ★ в списке аватаров и выберите его вручную. В карточке нужной роли выберите профиль → «Применить голос» и подтвердите. Профиль хранится на этом Mac и не содержит изображения.
3. **Фоны.** Нажмите «Следующий фон», проверьте промпт и откройте AI Studio в Edge. Скачайте JPG. Если закрыли диалог, пока проект открыт, нажмите «Продолжить импорт» у нужной локации. Выберите сам файл, проверьте кадр и подтвердите импорт. Повторные сцены одной локации используют общий фон.
4. **Озвучка и фильм.** Нажмите «Доозвучить отсутствующие и изменённые». Можно менять вкладки внутри проекта. Кнопка «Управление очередью» вернёт к прогрессу и паузе. В «Видео» → «Полное видео» проверьте звук, субтитры и кадр, затем экспортируйте MP4 в `renders`.
5. **Shorts.** Выберите трейлер или вариант Shorts Factory. Проверьте финальную реплику на спойлеры и кадрирование 9:16. Экспортируйте выбранный монтаж. «Проверка проекта» сравнивает параметры последнего отслеживаемого фильма, панель Shorts — выбранного варианта. При изменениях пересмотрите файл. Для старых файлов без записи об экспорте актуальность неизвестна. Проверка не анализирует содержимое MP4 и не отслеживает внешние пути.
6. **YouTube.** Отдельно выберите фильм или Shorts, язык и главного героя. Создайте черновик, проверьте предложения по полям и дождитесь сохранения. Для превью покажите референс в Finder, скопируйте промпт и вручную прикрепите снимок в AI Studio. Публикация остаётся ручной.

## Project and script basics
- Create, save, close and reopen projects (stored in `~/Documents/Roblox Story Studio/Projects`).
- Story language (Russian / English) and video format (16:9 / 9:16) per project; Russian and English interface.
- Story text: paste, import `.txt` (UTF-8, UTF-16, Windows-1251) or `.docx`; autosave.
- Character images (PNG / JPG / WEBP): stored byte-for-byte unchanged; rename, replace (old original kept), remove from project (file kept).
- Crash-safe saving with automatic backup/restore of `project.json`.
- **Story analysis** (tab *Analysis*): characters, lines, speakers, emotions, locations, scenes, estimated speech time.
  - Format A (`Name: line`) is analysed fully locally, no key needed. Location markers: `[Location: School | description]`.
  - Literary text: locally, only when a name stands next to the speech (everything else is flagged for review), or with **Gemini** (optional API key stored in the macOS Keychain).
  - Unclear speakers are never guessed: they are flagged "needs review". Everything can be edited by hand; edits autosave.
  - Explicit scene breaks can separate scenes that share a location and background.
  - Details: [docs/SCRIPT_FORMATS.md](docs/SCRIPT_FORMATS.md).

## Install
1. Download the DMG for your Mac from the Releases page or the GitHub Actions artifact:
   `RobloxStoryStudio-<version>-arm64.dmg` (Apple Silicon: M1/M2/M3/M4) or `-x86_64.dmg` (Intel).
2. Open the DMG and drag **Roblox Story Studio** to **Applications**.
3. First launch: the app is **not signed with an Apple Developer ID and not notarized**, so macOS Gatekeeper
   will block it. Right-click the app → **Open** → **Open**. If that is not offered:
   System Settings → Privacy & Security → scroll down → **Open Anyway**.

Requires macOS 12 or newer.

## Build from source
Needs Node 22+, Rust (stable) and Xcode command line tools.
```
npm ci
npm test            # unit + UI tests
npm run tauri build # produces .app and .dmg under src-tauri/target/release/bundle
```
Normal users do not need this: GitHub Actions builds the DMGs (`.github/workflows/build-macos.yml`).

## Releasing
Push a tag like `v0.1.0` (or run the workflow manually). The workflow tests, builds arm64 and Intel DMGs on
`macos-15` / `macos-15-intel`, uploads them as artifacts and, for tags, attaches them to the GitHub Release.

## Signing
Builds are ad-hoc signed only (required for Apple Silicon to run the app). Developer ID signing and notarization
need a paid Apple Developer account and are not configured.

## Docs
[Architecture](docs/ARCHITECTURE.md) · [Third-party licenses](THIRD_PARTY_LICENSES.md) · [Status](STATUS.md)

License: MIT (see LICENSE). Never commit API keys; see `.env.example`.
