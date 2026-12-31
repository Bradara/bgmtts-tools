#!/usr/bin/env bash
# BGMTTS voices for Speech Dispatcher (Firefox, Orca, spd-say), for the current user only; no root needed.
#
#   linux/install.sh                 install or update
#   linux/install.sh --no-firefox    do not make BGMTTS the voices of Firefox
#   linux/install.sh --no-autostart  do not start Speech Dispatcher at login, only when a program first speaks
#   linux/install.sh --uninstall     remove everything
#   PYTHON=/path/to/python linux/install.sh
#
# Writes only ~/.local/share/bgmtts-speechd, one marked block in ~/.config/speech-dispatcher/speechd.conf and a link in
# ~/.config/systemd/user/default.target.wants (start at login).
set -euo pipefail

VERSION=0.4.9
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
MODELS="$ROOT/third_party/bgmtts2-model"
WHEEL="$MODELS/bgmtts2-$VERSION-py3-none-any.whl"
DEST="${XDG_DATA_HOME:-$HOME/.local/share}/bgmtts-speechd"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/speech-dispatcher"
CONF="$CONF_DIR/speechd.conf"
SYS_CONF="${SPEECHD_SYS_CONF:-/etc/speech-dispatcher/speechd.conf}"
BEGIN="# >>> BGMTTS >>>"
END="# <<< BGMTTS <<<"
CREATED="# Created by BGMTTS linux/install.sh: the system settings plus the BGMTTS voices."
FILES=(text.onnx decoder.onnx stress_small.onnx decoder_prosody.onnx decoder_gen.onnx)

die() { echo "Грешка: $*" >&2; exit 1; }

remove_block() {  # our block out of speechd.conf; the file too, if this script made it and nothing was added
  [ -f "$CONF" ] || return 0
  if grep -qxF "$BEGIN" "$CONF"; then
    grep -qxF "$END" "$CONF" || die "в $CONF има \"$BEGIN\" без \"$END\"; поправи файла на ръка"
    local tmp; tmp="$(mktemp)"
    awk -v b="$BEGIN" -v e="$END" '$0==b{skip=1} !skip{print} $0==e{skip=0}' "$CONF" > "$tmp"
    cat "$tmp" > "$CONF"; rm -f "$tmp"
  fi
  if grep -qxF "$CREATED" "$CONF" &&
     ! grep -vxF -e "$CREATED" -e "Include \"$SYS_CONF\"" "$CONF" | grep -q '[^[:space:]]'; then
    rm -f "$CONF"
  fi
}

stop_server() {  # and wait for its end: it removes its socket then, which must not be the one of the next server
  systemctl --user stop speech-dispatcher.service speech-dispatcher.socket 2>/dev/null || true
  pkill -u "$(id -u)" -x speech-dispatch 2>/dev/null || true  # the kernel keeps 15 characters of the name
  local i
  for i in {1..50}; do
    pgrep -u "$(id -u)" -x speech-dispatch >/dev/null || return 0
    sleep 0.1
  done
}

WANTS="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/default.target.wants/speech-dispatcher.service"
MARKER="$DEST/autostart"  # the link is ours: do not remove one the user made

autostart_off() {
  [ ! -e "$MARKER" ] || systemctl --user disable speech-dispatcher.service 2>/dev/null || true
}

autostart_on() {  # the unit is static (cannot be enabled), hence add-wants; it brings its socket with it
  if [ ! -L "$WANTS" ]; then
    systemctl --user add-wants default.target speech-dispatcher.service 2>/dev/null || return 1
    touch "$MARKER"
  fi
  systemctl --user start speech-dispatcher.service
}

FIREFOX=1
AUTOSTART=1
for a in "$@"; do
  case "$a" in
    --no-firefox) FIREFOX=0 ;;
    --no-autostart) AUTOSTART=0 ;;
    --uninstall)
      remove_block
      autostart_off
      rm -rf -- "$DEST"
      stop_server
      echo "BGMTTS е премахнат от Speech Dispatcher. Рестартирай Firefox."
      exit 0 ;;
    *) sed -n '2,11p' "${BASH_SOURCE[0]}"; exit 2 ;;
  esac
done

[ ! -e /.flatpak-info ] || [ -n "${BGMTTS_ALLOW_FLATPAK:-}" ] ||
  die "това е терминал във Flatpak (напр. VSCodium). Пусни скрипта от обикновен терминал, напр. Konsole."
command -v speech-dispatcher >/dev/null || [ -n "${BGMTTS_ALLOW_FLATPAK:-}" ] ||
  die "няма speech-dispatcher (Fedora: sudo dnf install speech-dispatcher speech-dispatcher-utils)"
[ -f "$CONF" ] || [ -f "$SYS_CONF" ] || die "няма $SYS_CONF"

# onnxruntime has no wheels for the newest Python for some time after its release
PY="${PYTHON:-}"
if [ -z "$PY" ]; then
  for v in 3.14 3.13 3.12 3.11; do
    if command -v "python$v" >/dev/null; then PY="python$v"; break; fi
  done
fi
[ -n "$PY" ] || die "нужен е Python 3.11–3.14 (Fedora: sudo dnf install python3.14)"

missing=0
for f in "$WHEEL" "${FILES[@]/#/$MODELS/}"; do [ -f "$f" ] || missing=1; done
if [ "$missing" = 1 ]; then
  echo "== Изтегляне на моделите"
  "$PY" -I "$ROOT/scripts/fetch_upstream.py"
fi

echo "== Python среда ($PY) в $DEST"
mkdir -p "$DEST/models"
"$PY" -m venv --clear "$DEST/venv"
"$DEST/venv/bin/python" -m pip install --quiet --disable-pip-version-check "$WHEEL"

echo "== Модели и модул"
for f in "${FILES[@]}"; do cp -- "$MODELS/$f" "$DEST/models/$f"; done
cp -- "$ROOT/linux/sd_bgmtts.py" "$ROOT/windows/host/bgmtts_host.py" "$ROOT/LICENSE" "$DEST/"
cat > "$DEST/sd_bgmtts" <<SH
#!/bin/sh
exec "$DEST/venv/bin/python" -I "$DEST/sd_bgmtts.py" "\$@"
SH
chmod 755 "$DEST/sd_bgmtts"
printf 'INIT\nQUIT\n' | "$DEST/sd_bgmtts" | grep -q '^299 OK' || die "модулът не тръгва: $DEST/sd_bgmtts"

echo "== Настройки: $CONF"
mkdir -p "$CONF_DIR"
remove_block
if [ ! -f "$CONF" ]; then  # a user file replaces the system one, so it includes it
  printf '%s\nInclude "%s"\n' "$CREATED" "$SYS_CONF" > "$CONF"
elif [ ! -e "$CONF.before-bgmtts" ]; then
  cp -- "$CONF" "$CONF.before-bgmtts"
fi
{
  echo "$BEGIN"
  # without any AddModule the server finds its modules by itself; with ours it no longer does
  if ! grep -qiE '^[[:space:]]*AddModule' "$CONF" &&
     ! { grep -qF "Include \"$SYS_CONF\"" "$CONF" && grep -qiE '^[[:space:]]*AddModule' "$SYS_CONF"; }; then
    echo 'AddModule "espeak-ng" "sd_espeak-ng" "espeak-ng.conf"'
  fi
  echo "AddModule \"bgmtts\" \"$DEST/sd_bgmtts\" \"bgmtts.conf\""
  echo 'LanguageDefaultModule "bg" "bgmtts"'
  if [ "$FIREFOX" = 1 ]; then
    echo '# Firefox lists only the voices of its default module'
    echo 'BeginClient "*:firefox:*"'
    echo '  DefaultModule bgmtts'
    echo 'EndClient'
  fi
  echo "$END"
} >> "$CONF"
stop_server  # without autostart it starts by itself at the next program that speaks
if [ "$AUTOSTART" = 1 ]; then
  echo "== Старт при влизане в системата"
  autostart_on || echo "Внимание: автоматичният старт не успя; гласовете ще се зареждат при първото ползване." >&2
else
  autostart_off
fi

echo
echo "Готово. Проба:  spd-say -o bgmtts -y 'BGMTTS Симона 3' 'Здравейте!'"
[ "$FIREFOX" = 0 ] || echo "Затвори Firefox напълно и го пусни отново, за да види гласовете."
