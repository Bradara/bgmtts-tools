#!/bin/bash
# Live logs of the app and the voice extension (Ctrl+C to stop). With --last: the last 10 minutes.
PRED='subsystem == "io.github.bradara.bgmtts" OR (process == "BgmttsVoice") OR (eventMessage CONTAINS[c] "bgmtts")'
if [[ "${1:-}" == "--last" ]]; then
  log show --last 10m --info --debug --style compact --predicate "$PRED"
else
  log stream --level debug --style compact --predicate "$PRED"
fi
