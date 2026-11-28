// sapi_test.exe <token id> <out.wav> — drives the BGMTTS engine through SAPI (ISpVoice) like a real program:
// plain text, SAPI XML with a bookmark (NVDA uses those), rate, purge (stop) and the reported events.
//   token id: e.g. HKEY_CURRENT_USER\SOFTWARE\BGMTTS-dev\Tokens\BGMTTS_bgBG_Woman
//             or   HKEY_LOCAL_MACHINE\SOFTWARE\Microsoft\Speech\Voices\Tokens\BGMTTS_bgBG_Woman
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <mmreg.h>
#include <sapi.h>

#include <cstdio>
#include <string>
#include <vector>

static int g_failed = 0;
static void Check(bool ok, const wchar_t* fmt, ...) {
  wchar_t msg[1024];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf_s(msg, _TRUNCATE, fmt, ap);
  va_end(ap);
  wprintf(L"  %s %s\n", ok ? L"ok  " : L"FAIL", msg);
  if (!ok) ++g_failed;
}

struct Result {
  double seconds = 0;       // wall time of Speak
  double audio = 0;         // seconds of audio written
  std::vector<std::pair<long, ULONGLONG>> bookmarks;  // (value, audio stream offset in bytes)
  ULONGLONG end = 0;        // audio stream offset of SPEI_END_INPUT_STREAM
  int sentences = 0;
};

static WAVEFORMATEX Format() {
  WAVEFORMATEX wf{WAVE_FORMAT_PCM, 1, 24000, 48000, 2, 16, 0};
  return wf;
}

// audio=false: output to a WAV file (fast; SAPI then delivers no events to the voice)
// audio=true:  output to the default audio device at volume 0 (real time, with events)
static Result Speak(ISpObjectToken* token, const wchar_t* wav, const wchar_t* text, DWORD flags, long rate,
                    DWORD purgeAfterMs = 0, bool audio = false) {
  Result r;
  ISpVoice* voice = nullptr;
  ISpStream* stream = nullptr;
  CoCreateInstance(CLSID_SpVoice, nullptr, CLSCTX_ALL, IID_ISpVoice, (void**)&voice);
  CoCreateInstance(CLSID_SpStream, nullptr, CLSCTX_ALL, IID_ISpStream, (void**)&stream);
  WAVEFORMATEX wf = Format();
  HRESULT hr = stream->BindToFile(wav, SPFM_CREATE_ALWAYS, &SPDFID_WaveFormatEx, &wf, 0);
  if (FAILED(hr)) { wprintf(L"BindToFile failed 0x%08lx\n", hr); exit(2); }
  if (audio) {
    voice->SetOutput(nullptr, TRUE);
    voice->SetVolume(0);
  } else {
    voice->SetOutput(stream, TRUE);
  }
  hr = voice->SetVoice(token);
  if (FAILED(hr)) { wprintf(L"SetVoice failed 0x%08lx\n", hr); exit(2); }
  voice->SetRate(rate);
  const ULONGLONG interest = SPFEI(SPEI_TTS_BOOKMARK) | SPFEI(SPEI_SENTENCE_BOUNDARY) | SPFEI(SPEI_END_INPUT_STREAM);
  HRESULT hi = voice->SetInterest(interest, interest);
  HRESULT hn = voice->SetNotifyWin32Event();
  if (GetEnvironmentVariableW(L"SAPI_TEST_EVENTS", nullptr, 0)) wprintf(L"    SetInterest 0x%08lx, notify 0x%08lx\n", hi, hn);

  LARGE_INTEGER f, t0, t1;
  QueryPerformanceFrequency(&f);
  QueryPerformanceCounter(&t0);
  hr = voice->Speak(text, flags | SPF_ASYNC, nullptr);
  if (FAILED(hr)) { wprintf(L"Speak failed 0x%08lx\n", hr); exit(2); }

  // collect events while speaking (the queue is read as notifications arrive)
  std::vector<SPEVENT> events;
  auto drain = [&]() {
    SPEVENT e;
    ULONG got = 0;
    for (;;) {
      HRESULT g = voice->GetEvents(1, &e, &got);
      if (GetEnvironmentVariableW(L"SAPI_TEST_EVENTS", nullptr, 0) && (g != S_FALSE || got))
        wprintf(L"    GetEvents 0x%08lx got %lu\n", g, got);
      if (FAILED(g) || got != 1) break;
      events.push_back(e);
    }
  };
  bool purged = false;
  for (;;) {
    voice->WaitForNotifyEvent(50);
    drain();
    QueryPerformanceCounter(&t1);
    double el = double(t1.QuadPart - t0.QuadPart) / f.QuadPart;
    if (purgeAfterMs && !purged && el * 1000 >= purgeAfterMs) {
      purged = true;
      voice->Speak(nullptr, SPF_PURGEBEFORESPEAK, nullptr);
    }
    if (voice->WaitUntilDone(0) == S_OK) break;
    if (el > 120) break;
  }
  drain();
  QueryPerformanceCounter(&t1);
  r.seconds = double(t1.QuadPart - t0.QuadPart) / f.QuadPart;
  SPVOICESTATUS status{};
  voice->GetStatus(&status, nullptr);
  if (FAILED(status.hrLastResult)) wprintf(L"    last result 0x%08lx\n", status.hrLastResult);

  for (SPEVENT& e : events) {
    double at = double(e.ullAudioStreamOffset) / 48000.0;
    if (GetEnvironmentVariableW(L"SAPI_TEST_EVENTS", nullptr, 0))
      wprintf(L"    event %d at %.2f s wParam %lld\n", (int)e.eEventId, at, (long long)e.wParam);
    if (e.eEventId == SPEI_TTS_BOOKMARK) r.bookmarks.push_back({(long)e.wParam, e.ullAudioStreamOffset});
    if (e.eEventId == SPEI_SENTENCE_BOUNDARY) r.sentences++;
    if (e.eEventId == SPEI_END_INPUT_STREAM) r.end = e.ullAudioStreamOffset;
    if (e.elParamType == SPET_LPARAM_IS_STRING || e.elParamType == SPET_LPARAM_IS_TOKEN ||
        e.elParamType == SPET_LPARAM_IS_OBJECT || e.elParamType == SPET_LPARAM_IS_POINTER) {
      if (e.elParamType == SPET_LPARAM_IS_STRING) CoTaskMemFree((void*)e.lParam);
      else if (e.elParamType != SPET_LPARAM_IS_POINTER) ((IUnknown*)e.lParam)->Release();
    }
  }
  stream->Close();
  ULARGE_INTEGER size{};
  WIN32_FILE_ATTRIBUTE_DATA fa;
  if (GetFileAttributesExW(wav, GetFileExInfoStandard, &fa)) {
    size.LowPart = fa.nFileSizeLow;
    size.HighPart = fa.nFileSizeHigh;
  }
  r.audio = (double(size.QuadPart) - 44) / 48000.0;
  stream->Release();
  voice->Release();
  return r;
}

int wmain(int argc, wchar_t** argv) {
  if (argc < 3) {
    wprintf(L"usage: sapi_test <token id> <out.wav> [man token id]\n");
    return 2;
  }
  CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  ISpObjectToken* token = nullptr;
  CoCreateInstance(CLSID_SpObjectToken, nullptr, CLSCTX_ALL, IID_ISpObjectToken, (void**)&token);
  HRESULT hr = token->SetId(nullptr, argv[1], FALSE);
  if (FAILED(hr)) { wprintf(L"token %s: 0x%08lx\n", argv[1], hr); return 2; }
  wchar_t* name = nullptr;
  token->GetStringValue(nullptr, &name);
  wprintf(L"%d-bit process, voice \"%s\"\n", (int)sizeof(void*) * 8, name ? name : L"?");
  CoTaskMemFree(name);
  std::wstring wav = argv[2];

  // 1. plain text (the first call may start the host)
  Result a = Speak(token, wav.c_str(), L"Здравейте! Това е българският глас BGMTTS, който работи през SAPI.", 0, 0);
  Check(a.audio > 2, L"plain text: %.2f s audio in %.2f s, %d sentence event(s)", a.audio, a.seconds, a.sentences);
  a = Speak(token, wav.c_str(), L"Здравейте! Това е българският глас BGMTTS, който работи през SAPI.", 0, 0);
  Check(a.audio > 2 && a.seconds < a.audio, L"again (host warm): %.2f s audio in %.2f s (%.1fx)", a.audio, a.seconds,
        a.audio / a.seconds);

  // 2. SAPI XML with a bookmark between two sentences (audio device at volume 0: events need a real device)
  std::wstring xmlWav = wav.substr(0, wav.size() - 4) + L"-xml.wav";
  Result b = Speak(token, xmlWav.c_str(), L"Първото изречение е тук. <bookmark mark=\"42\"/> А това е второто изречение.",
                   SPF_IS_XML, 0, 0, true);
  double pos = b.end && !b.bookmarks.empty() ? double(b.bookmarks[0].second) / double(b.end) : -1;
  bool bmOk = b.bookmarks.size() == 1 && b.bookmarks[0].first == 42 && pos > 0.2 && pos < 0.8;
  Check(bmOk, L"XML bookmark: %zu event(s)%s at %.0f%% of the audio, %d sentence event(s)", b.bookmarks.size(),
        b.bookmarks.empty() ? L"" : (b.bookmarks[0].first == 42 ? L" (mark 42)" : L" (wrong mark)"), pos * 100,
        b.sentences);

  // 3. rate
  std::wstring fastWav = wav.substr(0, wav.size() - 4) + L"-fast.wav";
  Result c = Speak(token, fastWav.c_str(), L"Здравейте! Това е българският глас BGMTTS, който работи през SAPI.", 0, 5);
  Check(c.audio < a.audio * 0.75, L"rate +5: %.2f s audio (normal %.2f s)", c.audio, a.audio);

  // 4. stop: purge 1.5 s into a long text
  std::wstring text;
  for (int i = 0; i < 40; i++) text += L"Това е дълъг текст, който трябва да бъде спрян по средата. ";
  std::wstring stopWav = wav.substr(0, wav.size() - 4) + L"-stop.wav";
  Result d = Speak(token, stopWav.c_str(), text.c_str(), 0, 0, 1500);
  Check(d.seconds < 2.5, L"purge after 1.5 s: Speak returned after %.2f s with %.2f s audio", d.seconds, d.audio);

  // 5. the man voice
  if (argc > 3) {
    ISpObjectToken* man = nullptr;
    CoCreateInstance(CLSID_SpObjectToken, nullptr, CLSCTX_ALL, IID_ISpObjectToken, (void**)&man);
    man->SetId(nullptr, argv[3], FALSE);
    std::wstring manWav = wav.substr(0, wav.size() - 4) + L"-man.wav";
    Result m = Speak(man, manWav.c_str(), L"Добър ден, аз съм мъжкият глас.", 0, 0);
    Check(m.audio > 1, L"man voice: %.2f s audio", m.audio);
    man->Release();
  }

  token->Release();
  CoUninitialize();
  wprintf(g_failed ? L"FAILED\n" : L"OK\n");
  return g_failed ? 1 : 0;
}
