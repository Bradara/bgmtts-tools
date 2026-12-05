// bgmtts_sapi.dll — SAPI 5 text-to-speech engine for the BGMTTS voices ("BGMTTS Симона", "BGMTTS Симеон", "… 2").
//
// The DLL is thin on purpose: SAPI loads it into every program that speaks (Narrator, NVDA, Word, 32- and 64-bit
// programs), so it does not carry the models. It sends the text to bgmtts-host (Python + onnxruntime, one process
// per Windows session) over the message-mode named pipe \\.\pipe\bgmtts-v1-s<session> and writes the PCM it gets
// back to SAPI. The host is started on demand if it is not running. See windows/host/bgmtts_host.py.
//
// Voice token values (HKLM\SOFTWARE\Microsoft\Speech\Voices\Tokens\BGMTTS_bgBG_*):
//   CLSID               {F9FEAB77-A8AB-4585-82BB-9239C11AFEDE}
//   BgmttsVoice         "woman" | "man" | "woman2" | "man2" | "woman3"
//   BgmttsRoot          install folder (host in <root>\host\)
//   BgmttsHostCommand   optional full command line that starts the host (development)
//
// License: MIT (BGMTTS project; voices: bgmtts by monydochev).

#define WIN32_LEAN_AND_MEAN
#define NOMINMAX
#include <windows.h>
#include <mmreg.h>
#include <sapi.h>
#include <sapiddk.h>
#include <shlobj.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <string>
#include <vector>

// {F9FEAB77-A8AB-4585-82BB-9239C11AFEDE}
static const CLSID CLSID_BgmttsEngine = {0xf9feab77, 0xa8ab, 0x4585, {0x82, 0xbb, 0x92, 0x39, 0xc1, 0x1a, 0xfe, 0xde}};
static const wchar_t* kClsidStr = L"{F9FEAB77-A8AB-4585-82BB-9239C11AFEDE}";
static const wchar_t* kFriendly = L"BGMTTS SAPI engine";
static const int kSampleRate = 24000;
static const int kProtocol = 1;

static HMODULE g_module = nullptr;
static std::atomic<long> g_objects{0};
static std::atomic<long> g_locks{0};

// ------------------------------------------------------------------------------------------------ helpers
static std::wstring ModuleDir() {
  wchar_t path[MAX_PATH * 2];
  DWORD n = GetModuleFileNameW(g_module, path, ARRAYSIZE(path));
  std::wstring p(path, n);
  return p.substr(0, p.find_last_of(L"\\/"));
}

static void Log(const wchar_t* fmt, ...) {
  wchar_t msg[1024];
  va_list ap;
  va_start(ap, fmt);
  _vsnwprintf_s(msg, _TRUNCATE, fmt, ap);
  va_end(ap);
  OutputDebugStringW(L"[bgmtts_sapi] ");
  OutputDebugStringW(msg);
  OutputDebugStringW(L"\n");
  wchar_t* local = nullptr;
  if (SUCCEEDED(SHGetKnownFolderPath(FOLDERID_LocalAppData, 0, nullptr, &local))) {
    std::wstring dir = std::wstring(local) + L"\\BGMTTS";
    CoTaskMemFree(local);
    CreateDirectoryW(dir.c_str(), nullptr);
    FILE* f = nullptr;
    if (_wfopen_s(&f, (dir + L"\\sapi.log").c_str(), L"a, ccs=UTF-8") == 0 && f) {
      SYSTEMTIME t;
      GetLocalTime(&t);
      fwprintf(f, L"%04d-%02d-%02d %02d:%02d:%02d pid %lu: %s\n", t.wYear, t.wMonth, t.wDay, t.wHour, t.wMinute,
               t.wSecond, GetCurrentProcessId(), msg);
      fclose(f);
    }
  }
}

static std::string ToUtf8(const std::wstring& w) {
  if (w.empty()) return {};
  int n = WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), nullptr, 0, nullptr, nullptr);
  std::string s(n, '\0');
  WideCharToMultiByte(CP_UTF8, 0, w.data(), (int)w.size(), s.data(), n, nullptr, nullptr);
  return s;
}

static std::string JsonString(const std::string& s) {
  std::string o = "\"";
  for (unsigned char c : s) {
    switch (c) {
      case '"': o += "\\\""; break;
      case '\\': o += "\\\\"; break;
      case '\n': o += "\\n"; break;
      case '\r': o += "\\r"; break;
      case '\t': o += "\\t"; break;
      default:
        if (c < 0x20) {
          char b[8];
          sprintf_s(b, "\\u%04x", c);
          o += b;
        } else {
          o += (char)c;
        }
    }
  }
  return o + "\"";
}

static std::wstring PipeName() {
  wchar_t over[256];
  DWORD n = GetEnvironmentVariableW(L"BGMTTS_PIPE", over, ARRAYSIZE(over));  // tests only
  if (n > 0 && n < ARRAYSIZE(over)) return over;
  DWORD session = 0;
  ProcessIdToSessionId(GetCurrentProcessId(), &session);
  return L"\\\\.\\pipe\\bgmtts-v" + std::to_wstring(kProtocol) + L"-s" + std::to_wstring(session);
}

// ------------------------------------------------------------------------------------------------ speak state
struct SpeakState {
  ISpTTSEngineSite* site;
  long baseRate = 0;            // -10..10 from the site
  USHORT baseVolume = 100;      // 0..100 from the site
  ULONGLONG bytes = 0;          // audio written so far (event offsets)
  bool aborted = false;

  // Polls SAPI for abort / rate / volume / skip. True when the caller must stop.
  bool Check() {
    if (aborted) return true;
    DWORD a = site->GetActions();
    if (a & SPVES_ABORT) { aborted = true; return true; }
    if (a & SPVES_RATE) site->GetRate(&baseRate);
    if (a & SPVES_VOLUME) site->GetVolume(&baseVolume);
    if (a & SPVES_SKIP) {
      SPVSKIPTYPE type;
      long count = 0;
      if (SUCCEEDED(site->GetSkipInfo(&type, &count))) site->CompleteSkip(0);  // skipping is not supported
    }
    return false;
  }

  void Event(SPEVENTENUM id, WPARAM w, LPARAM l, SPEVENTLPARAMTYPE type) {
    SPEVENT e{};
    e.eEventId = id;
    e.elParamType = type;
    e.ullAudioStreamOffset = bytes;
    e.wParam = w;
    e.lParam = l;
    HRESULT hr = site->AddEvents(&e, 1);
    if (FAILED(hr)) Log(L"AddEvents(%d) failed: 0x%08lx", (int)id, hr);
  }

  // Writes PCM in 0.1 s pieces so that stopping is quick (Write blocks while the audio device is busy).
  bool Write(const int16_t* pcm, size_t samples, int volume) {
    std::vector<int16_t> buf;
    const size_t step = kSampleRate / 10;
    for (size_t i = 0; i < samples; i += step) {
      if (Check()) return false;
      size_t n = std::min(step, samples - i);
      const int16_t* p = pcm + i;
      if (volume < 100) {
        buf.assign(p, p + n);
        for (auto& s : buf) s = (int16_t)(s * volume / 100);
        p = buf.data();
      }
      ULONG written = 0;
      if (FAILED(site->Write(p, (ULONG)(n * 2), &written))) return false;
      bytes += n * 2;
    }
    return true;
  }

  bool Silence(ULONG ms) {
    std::vector<int16_t> z((size_t)kSampleRate * ms / 1000);
    return Write(z.data(), z.size(), 100);
  }
};

// ------------------------------------------------------------------------------------------------ pipe client
class PipeClient {
 public:
  ~PipeClient() { Close(); }

  void Close() {
    if (h_ != INVALID_HANDLE_VALUE) { CancelIoEx(h_, nullptr); CloseHandle(h_); h_ = INVALID_HANDLE_VALUE; }
    if (ev_) { CloseHandle(ev_); ev_ = nullptr; }
  }

  // Connects to the host, starting it once if the pipe does not exist. Gives up after ~30 s or on abort.
  bool Connect(SpeakState& st, const std::wstring& hostCommand, const std::wstring& workDir) {
    const std::wstring name = PipeName();
    bool started = false;
    const ULONGLONG t0 = GetTickCount64();
    for (;;) {
      h_ = CreateFileW(name.c_str(), GENERIC_READ | GENERIC_WRITE, 0, nullptr, OPEN_EXISTING, FILE_FLAG_OVERLAPPED,
                       nullptr);
      if (h_ != INVALID_HANDLE_VALUE) break;
      DWORD err = GetLastError();
      if (err == ERROR_PIPE_BUSY) {
        WaitNamedPipeW(name.c_str(), 200);
      } else if (err == ERROR_FILE_NOT_FOUND) {
        if (!started) {
          started = true;
          StartHost(hostCommand, workDir);
        }
        Sleep(100);
      } else {
        // at most one line a minute: some programs call Speak for every word and would flood the log
        static std::atomic<ULONGLONG> lastLog{0};
        ULONGLONG now = GetTickCount64();
        if (now - lastLog.load() > 60000) {
          lastLog = now;
          if (err == ERROR_ACCESS_DENIED)
            Log(L"cannot open %s: access denied. bgmtts-host.exe probably runs with other rights (started from an "
                L"elevated program by an older version); end it in Task Manager or sign out and in again",
                name.c_str());
          else
            Log(L"cannot open %s: error %lu", name.c_str(), err);
        }
        return false;
      }
      if (st.Check()) return false;
      if (GetTickCount64() - t0 > 30000) {
        Log(L"the host did not start in 30 s (%s)", hostCommand.c_str());
        return false;
      }
    }
    DWORD mode = PIPE_READMODE_MESSAGE;
    SetNamedPipeHandleState(h_, &mode, nullptr, nullptr);
    ev_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    return ev_ != nullptr;
  }

  bool Send(const std::string& msg) {
    OVERLAPPED ov{};
    ov.hEvent = ev_;
    ResetEvent(ev_);
    if (!WriteFile(h_, msg.data(), (DWORD)msg.size(), nullptr, &ov) && GetLastError() != ERROR_IO_PENDING) return false;
    DWORD n = 0;
    return GetOverlappedResult(h_, &ov, &n, TRUE) && n == msg.size();
  }

  // One whole message. 1 = ok, 0 = aborted by SAPI, -1 = pipe error / closed.
  int Receive(std::vector<char>& out, SpeakState& st) {
    out.clear();
    char buf[64 * 1024];
    for (;;) {
      OVERLAPPED ov{};
      ov.hEvent = ev_;
      ResetEvent(ev_);
      if (!ReadFile(h_, buf, sizeof buf, nullptr, &ov)) {
        DWORD e = GetLastError();
        if (e != ERROR_IO_PENDING && e != ERROR_MORE_DATA) return -1;
      }
      while (WaitForSingleObject(ev_, 25) == WAIT_TIMEOUT) {
        if (st.Check()) {
          CancelIoEx(h_, &ov);
          DWORD n;
          GetOverlappedResult(h_, &ov, &n, TRUE);
          return 0;
        }
      }
      DWORD n = 0;
      BOOL ok = GetOverlappedResult(h_, &ov, &n, FALSE);
      DWORD e = ok ? 0 : GetLastError();
      out.insert(out.end(), buf, buf + n);
      if (ok) return 1;
      if (e != ERROR_MORE_DATA) return -1;
    }
  }

 private:
  static void StartHost(const std::wstring& command, const std::wstring& workDir) {
    if (command.empty()) {
      Log(L"no host command (token value BgmttsRoot is missing)");
      return;
    }
    std::wstring cmd = command;  // CreateProcessW may modify the buffer
    STARTUPINFOW si{};
    si.cb = sizeof si;
    PROCESS_INFORMATION pi{};
    DWORD flags = CREATE_NO_WINDOW | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP;
    DWORD attr = workDir.empty() ? INVALID_FILE_ATTRIBUTES : GetFileAttributesW(workDir.c_str());
    const wchar_t* dir = (attr != INVALID_FILE_ATTRIBUTES && (attr & FILE_ATTRIBUTE_DIRECTORY)) ? workDir.c_str() : nullptr;
    // break away from the caller's job object so the host outlives the program that started it
    BOOL ok = CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, FALSE, flags | CREATE_BREAKAWAY_FROM_JOB, nullptr,
                             dir, &si, &pi);
    if (!ok) {
      cmd = command;
      ok = CreateProcessW(nullptr, cmd.data(), nullptr, nullptr, FALSE, flags, nullptr, dir, &si, &pi);
    }
    if (!ok) {
      Log(L"cannot start the host: error %lu: %s", GetLastError(), command.c_str());
      return;
    }
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    Log(L"started the host: %s", command.c_str());
  }

  HANDLE h_ = INVALID_HANDLE_VALUE;
  HANDLE ev_ = nullptr;
};

// ------------------------------------------------------------------------------------------------ engine
class Engine final : public ISpTTSEngine, public ISpObjectWithToken {
 public:
  Engine() { ++g_objects; }
  ~Engine() {
    if (token_) token_->Release();
    --g_objects;
  }

  // IUnknown
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == __uuidof(ISpTTSEngine)) {
      *ppv = static_cast<ISpTTSEngine*>(this);
    } else if (riid == __uuidof(ISpObjectWithToken)) {
      *ppv = static_cast<ISpObjectWithToken*>(this);
    } else {
      *ppv = nullptr;
      return E_NOINTERFACE;
    }
    AddRef();
    return S_OK;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return InterlockedIncrement(&ref_); }
  STDMETHODIMP_(ULONG) Release() override {
    ULONG r = InterlockedDecrement(&ref_);
    if (r == 0) delete this;
    return r;
  }

  // ISpObjectWithToken
  STDMETHODIMP SetObjectToken(ISpObjectToken* token) override {
    if (!token) return E_INVALIDARG;
    if (token_) token_->Release();
    token_ = token;
    token_->AddRef();
    voice_ = Value(L"BgmttsVoice", L"woman");
    std::wstring root = Value(L"BgmttsRoot", L"");
    if (root.empty()) root = ModuleDir() + L"\\..";  // <root>\x64\bgmtts_sapi.dll
    hostDir_ = root + L"\\host";
    hostCommand_ = Value(L"BgmttsHostCommand", L"");
    if (hostCommand_.empty())
      hostCommand_ = L"\"" + hostDir_ + L"\\python\\bgmtts-host.exe\" \"" + hostDir_ + L"\\bgmtts_host.py\"";
    return S_OK;
  }
  STDMETHODIMP GetObjectToken(ISpObjectToken** pp) override {
    if (!pp) return E_POINTER;
    *pp = token_;
    if (!token_) return S_FALSE;
    token_->AddRef();
    return S_OK;
  }

  // ISpTTSEngine
  STDMETHODIMP GetOutputFormat(const GUID*, const WAVEFORMATEX*, GUID* pOutputFormatId,
                               WAVEFORMATEX** ppCoMemOutputWaveFormatEx) override {
    if (!pOutputFormatId || !ppCoMemOutputWaveFormatEx) return E_POINTER;
    auto* wf = static_cast<WAVEFORMATEX*>(CoTaskMemAlloc(sizeof(WAVEFORMATEX)));
    if (!wf) return E_OUTOFMEMORY;
    wf->wFormatTag = WAVE_FORMAT_PCM;
    wf->nChannels = 1;
    wf->nSamplesPerSec = kSampleRate;
    wf->wBitsPerSample = 16;
    wf->nBlockAlign = 2;
    wf->nAvgBytesPerSec = kSampleRate * 2;
    wf->cbSize = 0;
    *pOutputFormatId = SPDFID_WaveFormatEx;
    *ppCoMemOutputWaveFormatEx = wf;
    return S_OK;
  }

  STDMETHODIMP Speak(DWORD, REFGUID, const WAVEFORMATEX*, const SPVTEXTFRAG* frags,
                     ISpTTSEngineSite* site) override {
    if (!site) return E_INVALIDARG;
    SpeakState st{site};
    site->GetRate(&st.baseRate);
    site->GetVolume(&st.baseVolume);

    // consecutive text fragments with the same rate/volume are spoken as one request (keeps the prosody)
    std::wstring text;
    const SPVTEXTFRAG* first = nullptr;
    auto flush = [&]() -> bool {
      bool ok = true;
      if (first && text.find_first_not_of(L" \t\r\n") != std::wstring::npos) ok = SpeakText(st, text, *first);
      text.clear();
      first = nullptr;
      return ok;
    };

    for (const SPVTEXTFRAG* f = frags; f; f = f->pNext) {
      if (st.Check()) return S_OK;
      switch (f->State.eAction) {
        case SPVA_Speak:
        case SPVA_SpellOut:
        case SPVA_Pronounce:
          if (first && (f->State.RateAdj != first->State.RateAdj || f->State.Volume != first->State.Volume)) {
            if (!flush()) return S_OK;
          }
          if (!first) first = f;
          if (f->pTextStart && f->ulTextLen) {
            if (!text.empty() && !iswspace(text.back())) text += L' ';
            text.append(f->pTextStart, f->ulTextLen);
          }
          break;
        case SPVA_Silence:
          if (!flush() || !st.Silence(f->State.SilenceMSecs)) return S_OK;
          break;
        case SPVA_Bookmark: {
          if (!flush()) return S_OK;
          // wParam: the bookmark as a number, lParam: the bookmark string (SAPI copies it)
          std::wstring mark(f->pTextStart ? std::wstring(f->pTextStart, f->ulTextLen) : std::wstring());
          st.Event(SPEI_TTS_BOOKMARK, (WPARAM)_wtol(mark.c_str()), (LPARAM)mark.c_str(), SPET_LPARAM_IS_STRING);
          break;
        }
        default:
          break;  // SPVA_Section, SPVA_ParseUnknownTag: nothing to say
      }
    }
    flush();
    return S_OK;
  }

 private:
  std::wstring Value(const wchar_t* name, const wchar_t* def) {
    wchar_t* v = nullptr;
    std::wstring out = def;
    if (token_ && SUCCEEDED(token_->GetStringValue(name, &v)) && v) {
      out = v;
      CoTaskMemFree(v);
    }
    return out;
  }

  bool SpeakText(SpeakState& st, const std::wstring& text, const SPVTEXTFRAG& frag) {
    long rate = std::clamp(st.baseRate + frag.State.RateAdj, -10L, 10L);
    double speed = std::pow(3.0, rate / 10.0);  // SAPI: +10 ~ 3x faster, -10 ~ 3x slower
    int volume = (int)st.baseVolume * (int)std::min<ULONG>(frag.State.Volume, 100) / 100;

    st.Event(SPEI_SENTENCE_BOUNDARY, (WPARAM)text.size(), (LPARAM)frag.ulTextSrcOffset, SPET_LPARAM_IS_UNDEFINED);
    PipeClient pipe;
    if (!pipe.Connect(st, hostCommand_, hostDir_)) return !st.aborted;
    char sp[32];
    sprintf_s(sp, "%.3f", speed);
    std::string req = "{\"op\":\"speak\",\"voice\":" + JsonString(ToUtf8(voice_)) + ",\"speed\":" + sp +
                      ",\"tags\":false,\"text\":" + JsonString(ToUtf8(text)) + "}";
    if (!pipe.Send(req)) {
      Log(L"cannot send the request");
      return true;
    }
    std::vector<char> msg;
    for (;;) {
      int r = pipe.Receive(msg, st);
      if (r == 0) return false;  // aborted: closing the pipe tells the host to stop
      if (r < 0 || msg.empty()) {
        Log(L"the host closed the pipe");
        return true;
      }
      switch (msg[0]) {
        case 'A':
          if (!st.Write(reinterpret_cast<const int16_t*>(msg.data() + 1), (msg.size() - 1) / 2, volume)) return false;
          break;
        case 'E':
          Log(L"host: %S", std::string(msg.begin() + 1, msg.end()).c_str());
          break;
        case 'D':
          return true;
        default:
          break;  // 'S' sentence text: informational
      }
    }
  }

  LONG ref_ = 1;
  ISpObjectToken* token_ = nullptr;
  std::wstring voice_ = L"woman";
  std::wstring hostDir_;
  std::wstring hostCommand_;
};

// ------------------------------------------------------------------------------------------------ class factory
class Factory final : public IClassFactory {
 public:
  STDMETHODIMP QueryInterface(REFIID riid, void** ppv) override {
    if (!ppv) return E_POINTER;
    if (riid == IID_IUnknown || riid == IID_IClassFactory) {
      *ppv = this;
      AddRef();
      return S_OK;
    }
    *ppv = nullptr;
    return E_NOINTERFACE;
  }
  STDMETHODIMP_(ULONG) AddRef() override { return 2; }
  STDMETHODIMP_(ULONG) Release() override { return 1; }
  STDMETHODIMP CreateInstance(IUnknown* outer, REFIID riid, void** ppv) override {
    if (outer) return CLASS_E_NOAGGREGATION;
    Engine* e = new (std::nothrow) Engine();
    if (!e) return E_OUTOFMEMORY;
    HRESULT hr = e->QueryInterface(riid, ppv);
    e->Release();
    return hr;
  }
  STDMETHODIMP LockServer(BOOL lock) override {
    lock ? ++g_locks : --g_locks;
    return S_OK;
  }
};
static Factory g_factory;

// ------------------------------------------------------------------------------------------------ exports
BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID) {
  if (reason == DLL_PROCESS_ATTACH) {
    g_module = module;
    DisableThreadLibraryCalls(module);
  }
  return TRUE;
}

STDAPI DllGetClassObject(REFCLSID clsid, REFIID riid, void** ppv) {
  if (clsid != CLSID_BgmttsEngine) return CLASS_E_CLASSNOTAVAILABLE;
  return g_factory.QueryInterface(riid, ppv);
}

STDAPI DllCanUnloadNow() { return (g_objects == 0 && g_locks == 0) ? S_OK : S_FALSE; }

// COM registration of the class only; the voice tokens are written by the installer (or windows/tools/*.ps1).
static HRESULT RegisterClassIn(HKEY root, bool add) {
  std::wstring key = std::wstring(L"Software\\Classes\\CLSID\\") + kClsidStr;
  if (!add) return HRESULT_FROM_WIN32(RegDeleteTreeW(root, key.c_str()));
  wchar_t path[MAX_PATH * 2];
  GetModuleFileNameW(g_module, path, ARRAYSIZE(path));
  HKEY k;
  LSTATUS s = RegCreateKeyExW(root, key.c_str(), 0, nullptr, 0, KEY_WRITE, nullptr, &k, nullptr);
  if (s != ERROR_SUCCESS) return HRESULT_FROM_WIN32(s);
  RegSetValueExW(k, nullptr, 0, REG_SZ, (const BYTE*)kFriendly, (DWORD)(wcslen(kFriendly) + 1) * 2);
  HKEY ip;
  s = RegCreateKeyExW(k, L"InprocServer32", 0, nullptr, 0, KEY_WRITE, nullptr, &ip, nullptr);
  if (s == ERROR_SUCCESS) {
    RegSetValueExW(ip, nullptr, 0, REG_SZ, (const BYTE*)path, (DWORD)(wcslen(path) + 1) * 2);
    const wchar_t* model = L"Both";
    RegSetValueExW(ip, L"ThreadingModel", 0, REG_SZ, (const BYTE*)model, (DWORD)(wcslen(model) + 1) * 2);
    RegCloseKey(ip);
  }
  RegCloseKey(k);
  return HRESULT_FROM_WIN32(s);
}

STDAPI DllRegisterServer() { return RegisterClassIn(HKEY_LOCAL_MACHINE, true); }
STDAPI DllUnregisterServer() { return RegisterClassIn(HKEY_LOCAL_MACHINE, false); }

// regsvr32 /n /i:user bgmtts_sapi.dll  — per-user COM registration (development, no admin rights)
STDAPI DllInstall(BOOL install, LPCWSTR cmd) {
  HKEY root = (cmd && _wcsicmp(cmd, L"user") == 0) ? HKEY_CURRENT_USER : HKEY_LOCAL_MACHINE;
  return RegisterClassIn(root, install != FALSE);
}
