# BGMTTS за macOS (етап 4, прототип)

Системен глас за macOS 14+: „BGMTTS Симона“, „BGMTTS Симеон“, „BGMTTS Симона 2“, „BGMTTS Симеон 2“ и „BGMTTS Симона 3“ (bgmtts2 0.4.0) в System Settings → Accessibility → Spoken Content,
за VoiceOver, „Speak Selection“, Safari/Chrome (Web Speech API) и всяка програма с `AVSpeechSynthesizer`.

```text
BGMTTS.app                       тестов екран: „Директно“ (двигателят в приложението) и „Чрез системата“
└─ Contents/PlugIns/BgmttsVoice.appex
     AVSpeechSynthesisProviderAudioUnit (ausp/bgmt/Brdr), 24 kHz моно float
     Resources/model/  ONNX модели + frontend.js + данни (от scripts/build_mac.mjs)
```

- Текстът (нормализация, ударения, G2P) е същият JS като в Android (`android/js/frontend.js`), но тук в
  **JavaScriptCore**. Моделите вървят в **onnxruntime** 1.31.1 през неговия C API (`Shared/ORT.swift`).
  `libonnxruntime.1.dylib` и хедърите идват от официалния NuGet пакет `Microsoft.ML.OnnxRuntime` (`fetch_onnxruntime.sh`,
  с фиксиран sha256) и се вграждат веднъж, в `BGMTTS.app/Contents/Frameworks`. Swift пакетът
  `onnxruntime-swift-package-manager` беше махнат от GitHub през ноември 2026.
  Звуковата обработка (`frames`, `deEss`, `applyGain`, `pauseFit`, `wsola`) е пренесена от `core/engine.js` в `Shared/Engine.swift`.
- Swift обвивката подава само float/int64/uint8 тензори, затова `build_mac.mjs` прави `stress_small.u8.onnx`:
  входът `vmask` е uint8 и има Cast възел. `--check` проверява, че резултатът е същият като на оригинала.
- Extension-ът няма достъп до мрежата и всичко е в bundle-а.

## Изисквания

- Apple Silicon, macOS 14+ (пробвано на 15), Xcode 16+ (`sudo xcode-select -s /Applications/Xcode.app`)
- `brew install node xcodegen`; Python 3 (идва с Command Line Tools)

## Билд

```bash
git pull
macos/build.sh --install
```

Скриптът прави следното:
1. `npm install`, при нужда изтегля моделите (`fetch_upstream.py`, `build_assets.py`) и пуска `build_mac.mjs --check`.
2. Пуска `xcodegen`, който прави `BGMTTS.xcodeproj` (не е в git).
3. Пуска `xcodebuild` (Release, arm64). Изходът е в `macos/build/xcodebuild.log`. При грешка скриптът показва редовете с `error:`.
4. С `--install` копира приложението в `/Applications`, отваря го и показва `pluginkit` и `auval` за extension-а.
   С `--release` вместо това прави `dist/bgmtts-macos-<версия>.zip` за GitHub Releases.

За работа в Xcode: `cd macos && xcodegen generate && open BGMTTS.xcodeproj`.

## Проба

1. В BGMTTS натисни **Директно**. Това проверява моделите, JavaScriptCore и звука без системата.
2. Разделът **Регистрация** трябва да показва „AU компонент: Bradara: BGMTTS“ и петте гласа. Тогава натисни
   **Чрез системата**.
3. Отвори System Settings → Accessibility → Spoken Content → System voice → Manage Voices… → Bulgarian.
4. Пусни `macos/logs.sh` в отделен терминал. Показва дневника на приложението и на extension-а (`BgmttsVoice`).
   Важни редове: `request:` (какъв SSML пристига), `first render:` (кога системата поиска звук), `done:`.

## Подписване

Без Apple Developer акаунт билдът се подписва ad hoc („Sign to Run Locally“). Това стига за този Мак. Ако
системата не зареди extension-а, добави безплатен Apple ID в Xcode → Settings → Accounts. Това създава
„Personal Team“. След това пусни:

```bash
BGMTTS_TEAM=<Team ID> macos/build.sh --install
```

Team ID се вижда в Xcode → Settings → Accounts или с
`security find-identity -v -p codesigning`.

Разпространение към други Мак-ове (Developer ID, нотаризация) иска платен акаунт. Това е за по-късно.
