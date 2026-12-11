# Лицензирование локального движка Piper и голосовых моделей

Этот документ фиксирует лицензионные условия для опционального локального синтеза речи на базе **Piper** в **Roblox Story Studio**.

> **Важно:** Roblox Story Studio (`LICENSE`: MIT) **не включает** бинарники Piper, `espeak-ng`, `onnxruntime` или голосовые модели `.onnx` внутрь установочного macOS DMG. Тем не менее отдельная установка пользователем **не отменяет автоматически** обязательства GPL-3.0 при публикации и распространении бинарного архива Piper — они описаны ниже.

---

## 1. Компоненты движка Piper

| Компонент | Официальный источник | Лицензия | Где хранится у пользователя |
|---|---|---|---|
| Piper (`libpiper` / CLI) | `https://github.com/OHF-Voice/piper1-gpl` | **GPL-3.0-or-later** | `~/Library/Application Support/app.robloxstorystudio.desktop/piper/bin/` |
| `espeak-ng` (фонетизатор, встроен в сборку Piper) | `https://github.com/espeak-ng/espeak-ng` | **GPL-3.0-or-later** | `.../piper/bin/espeak-ng-data/` |
| ONNX Runtime (`libonnxruntime.dylib`) | `https://github.com/microsoft/onnxruntime` | **MIT** | `.../piper/bin/` |

### Обязательства при публикации отдельного архива `piper-macos-arm64.tar.gz`
Поскольку официальные релизы `OHF-Voice/piper1-gpl` не содержат готового standalone macOS ARM64 бинарника без Python, воспроизводимая сборка выполняется через workflow [.github/workflows/build-piper-macos.yml](../.github/workflows/build-piper-macos.yml).

При публикации архива `piper-macos-arm64.tar.gz` в отдельном GitHub Release необходимо соблюдать требования GPL-3.0-or-later:
1. Включать текст лицензии `GPL-3.0` (`LICENSE-PIPER-GPL-3.0.txt`) внутрь архива.
2. Сохранять точный идентификатор исходного коммита (`SOURCE_COMMIT.txt`) и тег версии (`VERSION`).
3. Обеспечивать доступность Corresponding Source для точной собранной версии `OHF-Voice/piper1-gpl` и `espeak-ng`, а также скриптов сборки (`build-piper-macos.yml`).
4. Публиковать файл контрольных сумм `SHA256SUMS.txt`.

> **Юридическое замечание:** отдельная загрузка (Вариант A) исключает GPL-бинарники из самого MIT-DMG приложения, однако распространитель архива `piper-macos-arm64.tar.gz` обязан соблюдать GPL-3.0 для этого архива. Данный документ не является юридической консультацией; при коммерческом распространении рекомендуется независимая проверка юристом.

---

## 2. Русские голосовые модели (первый этап)

Модели **не встраиваются** в DMG и загружаются пользователем напрямую с официального репозитория Hugging Face `rhasspy/piper-voices` (тег `v1.0.0`). При загрузке сохраняются все три файла: `.onnx`, `.onnx.json` и `MODEL_CARD`, а их целостность проверяется по официальным `size_bytes` и `md5_digest` из `rhasspy/piper-voices/v1.0.0/voices.json` + локальному `SHA-256` в `meta.json`.

| Модель | Датасет | Лицензия датасета | Коммерческое использование | Статус в каталоге |
|---|---|---|---|---|
| `ru_RU-dmitri-medium` | `OHF-Voice/voice-datasets` | **CC0** (Public Domain) | Разрешено | Включена |
| `ru_RU-denis-medium` | `NabuCasa/voice-datasets` | **CC0** (Public Domain) | Разрешено | Включена |
| `ru_RU-irina-medium` | `RHVoice/RHVoice` | **Unknown** (не подтверждена) | Не подтверждено | **Исключена** |
| `ru_RU-ruslan-medium` | RUSLAN corpus | **CC BY-NC-SA 4.0** (Non-Commercial) | Запрещено (NC) | **Исключена** |

---

## 3. Хранение и изоляция от проектов
- Бинарники и модели хранятся в общей папке `~/Library/Application Support/app.robloxstorystudio.desktop/piper/`.
- Удаление движка или модели удаляет только файлы внутри `piper/` и **никогда** не затрагивает проекты и уже сгенерированные WAV-файлы в `<project>/audio/lines/`.
