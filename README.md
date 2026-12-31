# BGMTTS — български глас за браузъра и операционната система

> **Неофициален проект** на основата на [bgmtts](https://huggingface.co/monydochev/bgmtts) от
> [monydochev](https://huggingface.co/monydochev). Гласът и моделите са негова работа (MIT); това
> хранилище (`bgmtts-tools`) добавя разширения за браузъри и системен глас за Windows.

Проектът превръща **[bgmtts](https://huggingface.co/monydochev/bgmtts)** — малък български модел за синтез на реч
(жена и мъж, работи на CPU с ONNX) — в глас, който може да се използва навсякъде:

1. **Разширение за Chrome** — чете избран текст и цели страници, и регистрира bgmtts като глас на браузъра
   (`chrome.ttsEngine`), така че и други разширения и сайтове да могат да го ползват.
2. **Разширение за Firefox** — чете избран текст и страници с bgmtts (Firefox няма `ttsEngine` API, затова
   разширението има собствен плейър).
3. **Windows SAPI 5 глас** — инсталатор, който добавя „BGMTTS Симона“, „BGMTTS Симона 2“, „BGMTTS Симона 3“ (жени), „BGMTTS Симеон“ и „BGMTTS Симеон 2“ (мъже) към системните гласове.
   След това ги виждат NVDA, Balabolka, Word, Firefox (Web Speech API) и всяка програма, която ползва SAPI.
   Chrome и Edge показват само OneCore гласовете на Windows, не SAPI 5 — там гласът идва от разширението.
4. **macOS глас** (прототип, [macos/README.md](macos/README.md)) — Speech Synthesis Provider разширение (`AVSpeechSynthesisProviderAudioUnit`,
   macOS 13+), което добавя гласовете в System Settings → Accessibility → Spoken Content.
5. **Android глас** (прототип) — приложение със системна услуга за синтез на говор (`TextToSpeechService`).
   Избира се в Настройки → Достъпност → Синтезиран говор и се ползва от TalkBack, четци на книги, Chrome и др.
6. **Linux глас** — модул за Speech Dispatcher: гласовете се виждат във Firefox (`speechSynthesis`), Orca, `spd-say`
   и всяка програма, която говори през Speech Dispatcher.

Всичко работи **локално и офлайн** — текстът не се изпраща към сървър.

## Моделът bgmtts

| Свойство | Стойност |
| --- | --- |
| Автор | [monydochev](https://huggingface.co/monydochev) — модел: [monydochev/bgmtts](https://huggingface.co/monydochev/bgmtts), демо: [monydochev/bgmtts-demo](https://huggingface.co/spaces/monydochev/bgmtts-demo) |
| Гласове | Симона: `woman` / `жена` / `симона`; Симеон: `man` / `мъж` / `симеон`; Симона 2: `woman2` / `жена2` / `симона2`; Симеон 2: `man2` / `мъж2` / `симеон2`; Симона 3: `woman3` / `жена3` / `симона3` (bgmtts2 0.4.9); в текста `[жена]`, `[мъж]`, `[жена2]`, `[мъж2]`, `[жена3]` (и имената) сменят гласа. Всички платформи са на bgmtts2 ([модел](https://huggingface.co/monydochev/bgmtts2), [демо](https://huggingface.co/spaces/monydochev/bgmtts2-demo)) |
| Изход | float32, 24 kHz, моно |
| Скорост | ~25–30× по-бързо от реално време на лаптоп CPU |
| Файлове | `text.fp16.onnx` (3.9 MB) + `decoder.mix.onnx` (10.9 MB) + модел за ударения `small` (18 MB) + данни за G2P (~1 MB) |
| Лиценз | **MIT** — свободна употреба, включително търговска, при запазване на бележката за авторските права |

Обработката на текста има четири стъпки:

```text
текст → нормализация (числа, дати, мерки, съкращения)
      → ударения (невронен модел, ONNX; постоянно ударение само за числа, месеци и мерки)
      → G2P (графеми → IPA символи)
      → text.fp16.onnx (продължителности) → decoder.mix.onnx (звук, 24 kHz)
      → над скорост 1.2: синтез при 1.0 и ускоряване със запазена височина (WSOLA)
```

Авторът публикува две реализации на една и съща обработка:

- **Python пакет** (`bgmtts2-0.4.9-py3-none-any.whl`) с `onnxruntime`, CLI и API `TTS().synth(...)`;
- **JavaScript в браузъра** (демото): ES модули + `onnxruntime-web` 1.20.1 (WASM), в Web Worker.

Двете реализации определят архитектурата на този проект. Разширенията ползват JS версията, а
Windows гласът ползва Python версията.

## Архитектура

```text
                    ┌──────────────── third_party/ (изтегля се със scripts/fetch_upstream.py) ───────────────┐
                    │  bgmtts2-model/ (ONNX модели, Python wheel)   bgmtts2-demo/ (JS pipeline, ort-web WASM) │
                    └────────────────────────────────────────────────────────────────────────────────────────┘
                                 │                                              │
                 Python бекенд   │                                              │  JS ядро (core/)
                                 ▼                                              ▼
 ┌─────────────────────────────────────────────┐        ┌──────────────────────────────────────────────┐
 │ windows/host  — bgmtts-host.exe              │        │ extensions/chrome                             │
 │   държи моделите заредени, слуша на           │        │   service worker + offscreen document         │
 │   named pipe \\.\pipe\bgmtts                  │        │   chrome.ttsEngine, контекстно меню, popup    │
 └──────────────────────▲──────────────────────┘        ├──────────────────────────────────────────────┤
                        │ текст / PCM                    │ extensions/firefox                            │
 ┌──────────────────────┴──────────────────────┐        │   background page, контекстно меню, popup,    │
 │ windows/sapi-engine — bgmtts_sapi.dll (C++)  │        │   плейър в страницата                         │
 │   COM: ISpTTSEngine + ISpObjectWithToken     │        └──────────────────────────────────────────────┘
 │   x64 и x86, регистрирани гласове в          │
 │   HKLM\SOFTWARE\Microsoft\Speech\Voices      │        macos/ — AVSpeechSynthesisProviderAudioUnit
 └─────────────────────────────────────────────┘                  (прототип)    
```

**Защо SAPI DLL + отделен процес?** SAPI зарежда двигателя в процеса на всяка програма, която говори
(Narrator, Word, 32-битови програми). Ако Python и onnxruntime са вградени в DLL-а, те се зареждат във всеки такъв
процес, за всяка битовост, и всеки път започват „на студено“. Затова DLL-ът е тънък и само препраща текста към един
постоянен процес, `bgmtts-host`. Той държи моделите в паметта и отговаря за ~0,1 s на изречение. Същия подход ползва
[AceCentre/sapi-poc](https://github.com/AceCentre/sapi-poc).

## Структура на репото

```text
README.md, LICENSE, package.json
scripts/
  fetch_upstream.py           изтегля модела и демото от Hugging Face в third_party/ (проверява sha256)
  build_assets.py             сглобява build/assets/ (модели) и build/web/ (ядро + onnxruntime-web + модели)
  compare_frontends.py        регресия: JS ядрото срещу Python пакета (ударения, IPA, дължина на звука)
  browser_check.mjs           headless проверка на ядрото в Chrome и Firefox
  serve.mjs, say.mjs          локален сървър (с COOP/COEP) и CLI за синтез от Node
  audiobook.mjs, dialogue.mjs аудиокнига от .txt: разказвач и реплики с различни гласове, файл на глава
  studio.mjs, studio/         уеб студио за аудиокнигата: проверка и поправка на гласовете, прослушване, запис
core/                         общо JS ядро
  engine.js                   BgmTTS: текст → изречения → PCM 24 kHz; работи с onnxruntime-web и onnxruntime-node;
                              разписва съкращения, които upstream не познава („4000 г. пр. Х.“, „XIX в.“, „вж.“, „г-н“)
  worker.js                   Web Worker: „планиране“ (ударения, изречения) или „глас“ (изречение → PCM)
  client.js                   BgmClient: пул от worker-и, безшевно Web Audio, пауза/стоп, събития по изречения
  node.js                     зареждане от диска + onnxruntime-node (тестове, CLI)
  upstream/                   непроменени JS модули от демото (нормализация, ударения, G2P)
  test.html, bench.html, test/  тестова страница, замерване по етапи, unit тестове, изречения за регресия
extensions/
  shared/                     popup, player (звук), controller (менюта, клавиши, съобщения), иконки
  chrome/                     manifest (MV3), service worker с ttsEngine, offscreen document
  firefox/                    manifest (MV2), background page
  build.mjs                   сглобява dist/chrome, dist/firefox и zip/xpi
scripts/extension_check.mjs   headless тест на готовите разширения в Chrome и Firefox
scripts/make_icons.mjs        иконки от extensions/shared/icons/icon.svg
windows/
  host/                       bgmtts_host.py (named pipe сървър), build_host.py (вграден Python), test_host.py
  sapi-engine/                bgmtts_sapi.dll (C++, CMake, build.ps1), test/sapi_test.cpp (SAPI клиент)
  installer/                  bgmtts.iss (Inno Setup 6), build.ps1
  tools/                      register-dev.ps1 (тест без админ), try-voice.ps1
  build-all.ps1               всичко за Windows → dist/bgmtts-setup-<v>.exe
android/                      Android глас (прототип, Gradle проект)
  js/frontend.js              синхронна обвивка на ядрото за QuickJS (ударенията се смятат в Kotlin)
  app/.../Engine.kt           ONNX модели (onnxruntime-android), frames/pauseFit/WSOLA като в engine.js
  app/.../BgmTtsService.kt    TextToSpeechService: гласове Симона/Симеон, bul-BGR, скорост, стоп
  app/.../MainActivity.kt     тестов екран (и екран за настройки на двигателя)
scripts/build_android.mjs     frontend.js → assets (esbuild) + моделите; --check сравнява с core/engine.js
macos/                        (етап 4)
linux/                        модул за Speech Dispatcher: sd_bgmtts.py (протокол, синтезът е от windows/host/bgmtts_host.py),
                              install.sh (за текущия потребител, без root), test_module.py
third_party/, build/          изтеглени и генерирани файлове, не се пазят в git
```

## Бърз старт (за разработка)

```powershell
npm install                                        # onnxruntime-web/-node, puppeteer-core, web-ext
python scripts/fetch_upstream.py                   # изтегля моделите (~60 MB) в third_party/
python scripts/build_assets.py                     # build/assets/ и build/web/
npm test                                           # unit тестове + синтез в Node
npm run say -- "Здравейте! Днес е 28 ноември." out/hello.wav man

npm run serve                                      # http://127.0.0.1:8765/core/test.html
npm run check:chrome                               # (в друг терминал) headless проверка
npm run check:firefox
```

Регресия срещу Python пакета на автора:

```powershell
python -m venv .venv2
.venv2\Scripts\pip install third_party\bgmtts2-model\bgmtts2-0.4.9-py3-none-any.whl
npm run compare
```

**Нова версия на bgmtts2.** `fetch_upstream.py` тегли точно commit-ите в `PINS`. Авторът пренаписва историята на
хранилищата, затова след негова нова версия старите commit-и дават HTTP 404 и `PINS` трябва да се обновят:
`python scripts/fetch_upstream.py --latest`, новите sha от `third_party/manifest.json` в `PINS`, новият wheel в `.venv2` и в
`windows/host/build_host.py`, `python scripts/build_assets.py --sync-js`, `npm test`, `npm run compare`.

### Използване на ядрото

```js
import { BgmClient } from "./core/client.js";
const tts = new BgmClient(new URL("./core/worker.js", import.meta.url));
await tts.ready;
tts.speak("[жена] Добър ден! [мъж] Здравейте.", { speed: 1.1, onSentence: (i, s) => console.log(s.plain) });
```

`worker.js` очаква до себе си `../vendor/ort/` (onnxruntime-web) и `../assets/` (моделите) — точно
подредбата на `build/web/`.

### Аудиокнига с няколко гласа

`scripts/audiobook.mjs` прави от книга в `.txt` (UTF-8 или Windows-1251, например от chitanka.info) по един MP3 на
глава. Разказвачът и репликите се четат с различни гласове. Изисква `npm run assets`, а за MP3 и `ffmpeg` в PATH
(без него се записва WAV).

```powershell
node scripts/audiobook.mjs kniga.txt                                 # out/kniga/01 Начало.mp3, 02 Глава 1.mp3, ...
node scripts/audiobook.mjs kniga.txt --narrator мъж --dialogue жена2,мъж2 --speed 1.1
node scripts/audiobook.mjs kniga.txt --dry-run                       # само out/kniga/kniga.tagged.txt за проверка
node scripts/audiobook.mjs out/kniga/kniga.tagged.txt --tagged      # книгата от поправения на ръка текст
```

Правилата са в `scripts/dialogue.mjs`. Абзац, който започва с тире (`—`, `–` или `-`), е реплика. Тирета вътре в
него отделят думите на автора, които се четат с гласа на разказвача:

```text
— Здравей — каза тя. — Как си?   →   [жена] Здравей [мъж] каза тя. [жена] Как си?
```

Парче след тире се смята за думи на автора, ако започва с малка буква или ако репликата преди него завършва
изречение. Иначе тирето е пауза в самата реплика („— Аз — никога!“). Скриптът не знае кой говори. Затова с повече
гласове в `--dialogue` те се редуват абзац по абзац, което е добро предположение за разговор на двама, но не винаги
е вярно. За точно разпределение по герои маркираният текст се поправя на ръка: гласът се сменя с таг като `[мъж2]`.

Главите се разпознават по редове като „Глава 3“, „Част II“, „ПЪРВА ГЛАВА“, „XII“, „7.“, „Пролог“. Шаблонът се
сменя с `--chapters`, а с `--one-file` излиза един файл. Данните за книгата, които chitanka добавя в края, се
пропускат. Главите се правят паралелно в отделни процеси (`--jobs`, по подразбиране до 6). На i7-12700H това е
около 11× по-бързо от реално време, тоест около 1 час за 10-часова книга. Готовите глави се пропускат, така че
прекъснато пускане продължава оттам, докъдето е стигнало (`--force` ги прави наново). Ръчно поправеният
`.tagged.txt` се презаписва само при `--dry-run`.

#### Студио: проверка и поправка в браузъра

```powershell
npm run studio            # node scripts/studio.mjs → отваря http://127.0.0.1:8770/
```

Вляво е текстът на книгата (бутон „Отвори .txt“, пускане на файла върху полето или поставяне). „Разпознай →“
маркира гласовете, а вдясно всяко парче е оцветено в цвета на своя глас. Поправките стават директно в маркирания
текст:

| Действие | Как |
| --- | --- |
| Глас на парче | клик → избор в менюто, или клавиши 1–5 (Симона, Симеон, Симона 2, Симеон 2, Симона 3) |
| Глас на всички реплики в абзаца | Shift+1–5, или вторият ред в менюто |
| Тире, взето погрешно за думи на автора | M: слива парчето с предишното |
| Думи на автора вътре в реплика | маркирай ги с мишката → „Отдели маркираното“ (получават другия глас) |
| Текст на парче | „Редактирай текста“ (Enter запазва, Esc отказва) |
| Един глас навсякъде с друг | падащото меню до гласа в легендата |
| Прослушване | ▶ до абзаца или интервал |
| Назад | Ctrl+Z; ↑ ↓ ← → местят избора |

Кликът върху абзац показва мястото му в текста вляво. Проектът се запазва сам в `out/<име>/` (`studio.json` и
`<име>.tagged.txt`) и после се отваря от „Проекти…“. „Запиши всички“ или „Запиши избраните“ (отметките при
главите) пускат `audiobook.mjs` за маркирания текст. Всяка глава показва прогрес, а готовите имат плейър. Глава,
поправена след записа, се отбелязва като „променена след записа“. Сървърът слуша само на 127.0.0.1 и отказва
заявки от други сайтове. Проверка: `npm run check:studio` (headless Chrome).

## Разширенията за браузъри

| Функция | Chrome / Edge (MV3) | Firefox (MV2) |
| --- | --- | --- |
| Контекстно меню | „Прочети с BGMTTS“, „Прочети страницата“, „Спри“ | същото |
| Клавиши | Alt+Shift+R избрано · Alt+Shift+P страница · Alt+Shift+Space пауза · Alt+Shift+S стоп | същото |
| Popup | четеният текст по изречения (клик = чете оттам, ◀ ▶ = предишно/следващо, Ctrl+V = нов текст), текущо изречение, глас, скорост, сила, размер на шрифта, пауза/стоп | същото |
| Системен глас на браузъра | **да** — „BGMTTS Симона“, „BGMTTS Симеон“, „BGMTTS Симона 2“, „BGMTTS Симеон 2“ и „BGMTTS Симона 3“ (`chrome.ttsEngine`) в `chrome.tts` и в `speechSynthesis` на всяка страница | няма такова API във Firefox |
| Синтез | offscreen document, 1 worker × 4 WASM нишки | background page, 3 worker-а × 1 нишка |
| Първи звук / скорост | ~1,4 s / ~5× реално време | ~2,8 s / ~1,3× на изречение, ~3× при дълъг текст |

Всичко работи офлайн. Моделите (~37 MB) и onnxruntime-web (~11 MB) са вътре в пакета, а разширенията не правят
мрежови заявки.

**Ударения.** Моделът за ударенията е вътре в пакета (18 MB). До 0.4.0 можеше да се свалят и по-големи модели; авторът ги
махна в bgmtts2 0.4.1, защото на нов текст малкият се справя по-добре. Ударение може да се сложи и на ръка: `му́зика` или
`муз+ика`; на няколко гласни в дума — всичките се чуват (`дво̀ета̀жен`); U+0331 веднага след дума я чете без ударение.

Във Firefox звукът е по-бавен, защото страниците на разширенията там не могат да са cross-origin isolated. Без
`SharedArrayBuffer` WASM работи само с една нишка. Разширението компенсира с няколко worker-а, които синтезират
изреченията паралелно, а първото дълго изречение се разделя при запетая. На Windows Firefox ще може да ползва и
системния глас BGMTTS (етап 3), който работи с native onnxruntime.

### Сглобяване и инсталиране

```powershell
npm run build:ext            # dist/chrome, dist/firefox, dist/bgmtts-chrome-<v>.zip, dist/bgmtts-firefox-<v>.xpi
npm run check:ext:chrome     # headless: зареждане, синтез, говорене, пауза, ttsEngine в speechSynthesis
npm run check:ext:firefox
npm run check:ext:android    # Firefox без contextMenus и commands, както е под Android
npm run lint:firefox         # web-ext lint (валидаторът на AMO)
```

- **Chrome / Edge:** `chrome://extensions` → „Режим за програмисти“ → „Зареждане на разпакетирано“ → `dist/chrome`.
- **Firefox, временно (до рестарт на Firefox):** `about:debugging#/runtime/this-firefox` → „Зареждане на временна
  добавка…“ → `dist/firefox/manifest.json`.
- **Firefox, постоянно:** обикновеният Firefox инсталира само добавки, подписани от Mozilla. Подписът за
  неизброена (unlisted) добавка е безплатен и автоматичен, а добавката не се публикува в каталога:
  1. Влез в [addons.mozilla.org](https://addons.mozilla.org/developers/) и вземи API ключ от
     [Manage API Keys](https://addons.mozilla.org/developers/addon/api/key/).
  2. `$env:WEB_EXT_API_KEY="user:…"; $env:WEB_EXT_API_SECRET="…"; npm run sign:firefox` → подписан `.xpi` в
     `dist/signed/`. Всяко подписване иска нова версия в `package.json`.
  3. Плъзни `.xpi` в прозорец на Firefox (или отвори файла с Ctrl+O) → „Добави“. Същият файл се инсталира и на
     други машини.
- **Firefox Developer Edition / Nightly / ESR:** `about:config` → `xpinstall.signatures.required` = `false`, после
  `dist/bgmtts-firefox-<v>.xpi` се инсталира без подпис. Обикновената версия пренебрегва тази настройка.
- **Firefox за Android:** няма контекстно меню и клавиши. Чете се от менюто на Firefox → „Разширения“ → BGMTTS:
  „Страницата“ чете страницата, „Прочети“ — избрания текст или текста в полето.

Разширенията могат да стоят до старата инсталация с HTTP сървъра на `127.0.0.1:5005`: имат други ID-та и имена на
гласовете.

## Windows: SAPI 5 глас

Инсталаторът `dist\bgmtts-setup-<версия>.exe` (~75 MB; пълният float32 модел на bgmtts2) добавя гласовете **„BGMTTS Симона“**, **„BGMTTS Симона 2“**, **„BGMTTS Симона 3“** (жени), **„BGMTTS Симеон“** и **„BGMTTS Симеон 2“** (мъже) (bg-BG)
към системните SAPI 5 гласове, за 64- и 32-битови програми. Нужни са права на администратор, защото SAPI изброява
само гласовете в HKLM. Работи с всяка програма, която ползва SAPI 5: NVDA (синтезатор SAPI5), Balabolka,
`System.Speech`, `SAPI.SpVoice`, както и `speechSynthesis` във Firefox. **Chrome** (и вероятно Edge) на Windows
изброява само гласовете „OneCore“ и не вижда нито един SAPI 5 глас. Там BGMTTS се ползва през разширението, чиито
гласове се появяват в `speechSynthesis` на всяка страница. По същата причина Narrator в Windows 11 най-вероятно
няма да покаже BGMTTS (още не е проверено).

Логове: `%LOCALAPPDATA%\BGMTTS\sapi.log` (двигателят в програмите; само грешки, най-много по един ред в минута за
една и съща) и `%LOCALAPPDATA%\BGMTTS\host.log` (фоновият процес). Рестарт на Windows не е нужен. След инсталация
или обновяване трябва да се рестартират само програмите, които вече са били отворени (те кешират списъка с
гласове).

```text
програма ──SAPI──► bgmtts_sapi.dll (x64 или x86, C++)
                       │  \\.\pipe\bgmtts-v1-s<сесия>   (message mode: JSON заявка → PCM по изречения)
                       ▼
                   bgmtts-host.exe  (вграден Python 3.13 + bgmtts + onnxruntime, един на Windows сесия)
```

- **DLL:** `ISpTTSEngine` + `ISpObjectWithToken`. Обединява съседните текстови фрагменти, поддържа rate (−10…+10 →
  ×3^(rate/10)), volume, silence и **bookmark-и** (NVDA разчита на тях). Събитията за изречение и bookmark са на
  точното място в звука. Отказът (purge) се проверява на всеки 25 ms и на всеки 0,1 s звук. Ако host-ът не работи,
  DLL-ът го стартира сам.
- **Host:** зарежда моделите веднъж (~4 s) и работи с ~280 MB памет. По подразбиране ползва 4 нишки без spinning
  и е изключен от EcoQoS (Windows 11 иначе го пуска на енергоспестяващите ядра и синтезът става 2–3 пъти
  по-бавен). Чете произволен текст безопасно (`sanitize`: руска/сръбска/украинска кирилица, „C++“, „2+2“, двойни
  ударения), реже изречения над 250 знака и е ~10–14× по-бърз от реално време. Звукът тръгва на парчета
  (поточният декодер на bgmtts: `decoder_prosody` + `decoder_gen`): първият звук е след ~0,1 s, вместо след цялото
  изречение. Над скорост 1,2 парчетата се ускоряват с поточен WSOLA, който дава същото като `wsola()` на bgmtts —
  при скоростите на екранните четци първият звук е след ~0,06 s вместо ~0,6 s. `BGMTTS_STREAM=0` го изключва. Логът е в
  `%LOCALAPPDATA%\BGMTTS\host.log`, а грешките на DLL-а — в `sapi.log`.
- **Инсталаторът (Inno Setup 6):** записва `Program Files\BGMTTS\{x64,x86,host}`, COM класа и гласовете в двата
  изгледа на регистъра, по желание автостарт на host-а при влизане, и пряк път „Проба на гласа BGMTTS“.
  Деинсталирането спира host-а и маха всичко. Старата инсталация (`bgmtts Woman/Man`, сървър на порт 5005) не се
  засяга.

### Сглобяване

```powershell
powershell -ExecutionPolicy Bypass -File windows\build-all.ps1     # модели, DLL x64/x86, host, инсталатор
```

Стъпките поотделно: `windows\sapi-engine\build.ps1` (MSVC + CMake/NMake), `windows\host\build_host.py --check`
(вграден Python + wheel-ове + модели → `build\win\root`, после тест през pipe-а) и `windows\installer\build.ps1`
(ISCC).

### Тестове без инсталиране (без администраторски права)

```powershell
.venv\Scripts\python -I windows\host\test_host.py --start          # host: ping, говорене, fuzz, отказ, sanitize == JS
powershell -File windows\tools\register-dev.ps1 [-Packaged]        # COM + токени само в HKCU
build\win\sapi\x64\sapi_test.exe HKEY_CURRENT_USER\SOFTWARE\BGMTTS-dev\Tokens\BGMTTS_bgBG_Woman out\t.wav `
                                 HKEY_CURRENT_USER\SOFTWARE\BGMTTS-dev\Tokens\BGMTTS_bgBG_Man
build\win\sapi\x86\sapi_test.exe ...                                # същото от 32-битов процес
powershell -File windows\tools\register-dev.ps1 -Remove            # задължително преди истинска инсталация
```

След инсталиране: `powershell -File "C:\Program Files\BGMTTS\tools\try-voice.ps1"` показва дали 64- и 32-битовите
програми виждат гласовете и ги пуска.

## Android глас (прототип)

Текстът (нормализация, ударения, G2P) се обработва от **същия JS код** като в разширенията, изпълнен в
[QuickJS](https://github.com/HarlonWang/quickjs-wrapper) вътре в услугата. Трите ONNX модела работят в
`onnxruntime-android`. Моделът за ударения се вика от JS синхронно през `__stressRun` и се изпълнява в Kotlin.
Сигналната обработка (`frames`, de-esser, сила по глас, `pauseFit`, WSOLA) е пренесена на Kotlin; `Dsp.kt` се
проверява срещу `core/engine.js` с `.\gradlew testDebugUnitTest`. Гласовете са петте на bgmtts2 (`bg-BG-x-simona-local`, …`simona3-local`).

```powershell
npm run assets                                     # build/assets/
npm run build:android                              # android/app/src/main/assets/ + сравнение с ядрото
cd android; .\gradlew testDebugUnitTest assembleRelease             # app/build/outputs/apk/release/app-<abi>-release.apk
adb install -r app\build\outputs\apk\release\app-arm64-v8a-release.apk
```

**Поверителност.** `onnxruntime-android` носи телеметрия на Microsoft, включена по подразбиране, и достъп до интернет за нея.
`AndroidManifest.xml` ги маха при сглобяване, а `Engine.kt` задава и `ORT_DISABLE_TELEMETRY=1`. След обновяване на
библиотеката провери, че `aapt2 dump permissions <apk>` не показва `INTERNET`.

APK-то е отделно за всяка архитектура (~51 MB за arm64, от които ~35 MB са модели). Минимална версия: Android 8.0.

**Подписване.** Release APK-то се подписва с ключа, посочен в `~/.gradle/gradle.properties` (извън репото):

```properties
BGMTTS_STORE_FILE=C:/Users/<потребител>/.android/bgmtts-release.jks
BGMTTS_STORE_PASSWORD=...
BGMTTS_KEY_ALIAS=bgmtts
BGMTTS_KEY_PASSWORD=...
```

Без тези свойства се ползва debug ключът. Такова APK се инсталира, но не може да обнови подписаното (и обратно).
Обновления на инсталирано приложение изискват **същия** ключ, затова keystore-ът трябва да се пази.

**Диагностика.** Някои телефони (напр. Honor) не показват логовете на приложенията. Двигателят пише и във
`files/diag.log`. При debug версия файлът се чете с `adb shell run-as io.github.bradara.bgmtts cat files/diag.log`.
Проба без системната услуга: `adb shell am start -n io.github.bradara.bgmtts/.MainActivity --ez selftest true`.

## Linux: модул за Speech Dispatcher

```bash
sudo dnf install python3.14                # Fedora с по-нов Python: onnxruntime още няма пакет за 3.15
bash linux/install.sh                      # инсталира или обновява; без root
spd-say -o bgmtts -y 'BGMTTS Симона 3' 'Здравейте!'
bash linux/install.sh --uninstall
```

Нужен е Speech Dispatcher 0.11+ (тествано с 0.12.1 от Fedora 45). Инсталаторът прави `~/.local/share/bgmtts-speechd`
(~300 MB: Python среда и float32 моделите) и добавя отбелязан блок в `~/.config/speech-dispatcher/speechd.conf`. Ако
файлът липсва, се създава и включва системния. Скриптът се пуска от обикновен терминал, не от
терминал във Flatpak (напр. във VSCodium).

- **Firefox** показва само гласовете на модула, който е по подразбиране за него. Затова блокът прави BGMTTS такъв само
  за Firefox, а espeak-ng вече не се вижда в `speechSynthesis` там. `--no-firefox` пропуска тази настройка. След
  инсталиране Firefox се затваря напълно и се пуска отново. `speechSynthesis.pause()` не работи във Firefox под Linux с
  никой глас (ограничение на Firefox).
- **Автоматичен старт:** Speech Dispatcher се пуска при влизане в системата (връзка в
  `~/.config/systemd/user/default.target.wants`). Иначе тръгва чак когато програма го потърси, и първата страница във
  Firefox вижда празен списък с гласове, докато той се зареди. `--no-autostart` пропуска това.
- **Другите програми** остават с досегашния си глас; BGMTTS се избира за български език или по име на модул и глас.
- **Скорост** −100…100 → 0,5×…2,5× (логаритмично, точно обратното на Firefox). Височината на гласа не се променя.
- Моделите се зареждат при първия текст (~0,7 s) и остават в паметта (~235 MB); след това първият звук е след ~0,06 s.
- Лог: `$XDG_RUNTIME_DIR/speech-dispatcher/log/bgmtts.log`. Проверка на инсталирания модул:
  `~/.local/share/bgmtts-speechd/venv/bin/python linux/test_module.py --installed`

## Изисквания за разработка

- Python 3.9+ (тествано с 3.14), Node.js 20+ (тествано с 22)
- Windows: Visual Studio 2022/2026 с C++ (MSVC), Windows SDK (`sapi.h`), CMake, [Inno Setup 6](https://jrsoftware.org/isinfo.php)
- Firefox: [`web-ext`](https://github.com/mozilla/web-ext) за тестване и пакетиране
- macOS етап: Xcode 15+, macOS 13+
- Android: JDK 17, Android SDK (platform 36); Gradle се изтегля от `android/gradlew`

## Лиценз и благодарности

Този проект е под [MIT](https://opensource.org/license/mit) (виж [LICENSE](LICENSE)) — същия лиценз като
bgmtts. Моделите, речникът за ударения и кодът на bgmtts са на **monydochev** (Copyright (c) 2026 Mony Dochev).
Всичко, което проектът разпространява (разширения, инсталатор), съдържа LICENSE с двете бележки за авторските права.
Не използвайте гласовете, за да имитирате реални хора или за подвеждащо съдържание.

Моделите са обучени на [BRAIN++](https://brainplusplus.bg/), българската AI фабрика (EuroHPC).
