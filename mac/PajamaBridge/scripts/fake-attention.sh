#!/bin/bash
# Writes a sample ~/.pajama/attention.json (PAJAMA_HOME overrides) so the Mac bubble shows without the bridge.
#   fake-attention.sh          one waiting item
#   fake-attention.sh done     one done item (auto-hides after 12 s)
#   fake-attention.sh many     three waiting items (the bubble says "+2 more")
#   fake-attention.sh clear    no items
# Every run uses a new `since`, so the bubble shows again even after "Later".
# The real bridge rewrites this file on its next change.
set -euo pipefail
HOME_DIR="${PAJAMA_HOME:-$HOME/.pajama}"
FILE="$HOME_DIR/attention.json"
MODE="${1:-waiting}"
NOW=$(($(date +%s) * 1000))
SID="FAKE0000-0000-4000-8000-00000000A77E"

item() { # kind n title subtitle detail where since
  local detail="null"
  [[ -n "$5" ]] && detail="\"$5\""
  printf '{"id":"%s-%s:%s:%s","sessionId":"%s-%s","tabId":"fake-tab-%s","kind":"%s","title":"%s","subtitle":"%s","detail":%s,"where":"%s","since":%s,"canFocus":true}' \
    "$SID" "$2" "$1" "$7" "$SID" "$2" "$2" "$1" "$3" "$4" "$detail" "$6" "$7"
}

case "$MODE" in
  waiting)
    ITEMS="$(item waiting 1 "Apple Watch terminal notifications" "phone-agent · feat/attention-labels" "Bash: npm test" "Tab 3 · iTerm2" "$NOW")" ;;
  done)
    ITEMS="$(item done 1 "Apple Watch terminal notifications" "phone-agent · feat/attention-labels" "" "Tab 3 · iTerm2" "$NOW")" ;;
  many)
    ITEMS="$(item waiting 1 "Apple Watch terminal notifications" "phone-agent · feat/attention-labels" "Bash: npm test" "Tab 3 · iTerm2" "$NOW"),$(item waiting 2 "Fix the relay reconnect" "pajama-relay · main" "Edit: src/room.ts" "Tab 5 · iTerm2" "$((NOW - 4000))"),$(item done 3 "Release notes" "phone-agent · main" "" "Tab 7 · iTerm2" "$((NOW - 9000))")" ;;
  clear)
    ITEMS="" ;;
  *) echo "usage: $0 [waiting|done|many|clear]" >&2; exit 2 ;;
esac

mkdir -p "$HOME_DIR"
chmod 700 "$HOME_DIR" 2>/dev/null || true
TMP="$FILE.tmp-$$"
(umask 077; printf '{"v":1,"at":%s,"machine":"%s","items":[%s]}\n' "$NOW" "Fake Mac" "$ITEMS" > "$TMP")
mv -f "$TMP" "$FILE"
echo "Wrote $FILE ($MODE)"
