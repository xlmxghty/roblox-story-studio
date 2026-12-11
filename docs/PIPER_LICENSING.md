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

## 2. Русские голосовые модели (ревизия `b955d4c0b44d917ff51af8cd5710545f874ccc54`)

Модели **не встраиваются** в DMG и загружаются пользователем напрямую с официального репозитория Hugging Face `rhasspy/piper-voices` (зафиксированный commit `b955d4c0b44d917ff51af8cd5710545f874ccc54`, без использования плавающей ветки `main`). Требуется Piper версии **1.5.0 или выше** (в приложении используется `v1.9.0`).

При загрузке сохраняются все три файла: `.onnx`, `.onnx.json` и `MODEL_CARD`, а их целостность проверяется по официальным `size_bytes` и `md5_digest` из `voices.json` + закреплённому `SHA-256` для `.onnx` и локальным `SHA-256` в `meta.json`. Ранее установленные модели ревизии `v1.0.0` не удаляются автоматически и остаются работоспособными до явного обновления пользователем.

| Модель | Русский датасет | Базовый checkpoint | Лицензии | Требуемая версия Piper | Статус в каталоге |
|---|---|---|---|---|---|
| `ru_RU-dmitri-medium` | `OHF-Voice/voice-datasets` (**CC0**) | `hifi_tts_92` — NVIDIA Hi-Fi TTS, Reader 92 / Cori Samuel (**CC BY 4.0**) | **CC0** (датасет) + **CC BY 4.0** (база) | `>= 1.5.0` | Включена (требует атрибуции CC BY 4.0) |
| `ru_RU-denis-medium` | `OHF-Voice/voice-datasets` (**CC0**) | `rdh` (`nl_BE`, фламандский диктор, **CC0**) | **CC0** | `>= 1.5.0` | Включена |
| `ru_RU-irina-medium` | `RHVoice/RHVoice` | — | **Unknown** (не подтверждена) | — | **Исключена** |
| `ru_RU-ruslan-medium` | RUSLAN corpus | — | **CC BY-NC-SA 4.0** (Non-Commercial) | — | **Исключена** |

### Атрибуция CC BY 4.0 для `ru_RU-dmitri-medium`

> `ru_RU-dmitri-medium` (Piper voice model from `rhasspy/piper-voices`, commit `b955d4c0b44d917ff51af8cd5710545f874ccc54`): Russian voice dataset from Open Home Foundation (`OHF-Voice/voice-datasets`, CC0). Finetuned from the `hifi_tts_92` base model derived from the NVIDIA Hi-Fi Multi-Speaker English TTS Dataset (Reader 92, Cori Samuel), licensed under Creative Commons Attribution 4.0 International (CC BY 4.0, https://creativecommons.org/licenses/by/4.0/).

> **Примечание:** сведения выше отражают лицензии, указанные в официальных `MODEL_CARD` и репозиториях авторов. Данный документ не является юридической консультацией.

---

## 3. Хранение и изоляция от проектов
- Бинарники и модели хранятся в общей папке `~/Library/Application Support/app.robloxstorystudio.desktop/piper/`.
- Удаление движка или модели удаляет только файлы внутри `piper/` и **никогда** не затрагивает проекты и уже сгенерированные WAV-файлы в `<project>/audio/lines/`.
