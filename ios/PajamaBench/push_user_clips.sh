#!/bin/bash
# Pushes 10 of your own recordings to the iPhone and runs the STT bench on them.
#
#   ios/PajamaBench/push_user_clips.sh <folder-of-m4a> [device-id]
#
# device-id: the iPhone's UDID (xcrun devicectl list devices), else $CLUSTY_DEVICE.
#
# The folder must hold exactly 10 audio files, one per reference line below. They are sorted by
# recording time (creation_time tag, else file birth time): the oldest is line 1.
# ORDER=name sorts by file name instead. REF1="..." replaces reference line 1 (a self-correction, say).
# ENGINES=apple-en,whisperkit-turbo limits the engines (default all).
# Each file becomes 16 kHz mono AAC m4a, a manifest.json in the bench format is written next to them,
# both are copied to the app's Documents/user-clips/, and the bench is launched with -STTBenchUserClips 1.
#
# HARD RULE: this script and the bench only transcribe and score. The reference lines are real commands,
# nothing here sends them to the bridge or the agent and nothing executes them. The script talks only to
# the iPhone over devicectl. The bench runs in place of the Face ID gate, so the app never connects.
set -euo pipefail

src="${1:?usage: push_user_clips.sh <folder-of-m4a> [device-id]}"
device="${2:-${CLUSTY_DEVICE:?pass the device id or set CLUSTY_DEVICE (xcrun devicectl list devices)}}"
bundle="com.lukashellesch.pajama"
command -v ffmpeg >/dev/null || { echo "ffmpeg is needed (brew install ffmpeg)" >&2; exit 1; }
command -v ffprobe >/dev/null || { echo "ffprobe is needed (brew install ffmpeg)" >&2; exit 1; }

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
out="$work/user-clips"
mkdir -p "$out"

# Sort by recording time and write the manifest. Python reads only file metadata here.
python3 -I - "$src" "$out" "${ORDER:-time}" "${REF1:-}" <<'PY'
import json, os, shutil, subprocess, sys
from datetime import datetime

src, out, order, ref1 = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]
lines = [
    ("en", "spawn a worker in CONTENT to refactor the useEffect hook", ["CONTENT", "useEffect"]),
    ("en", "tell DEVBOX to restart the nginx container", ["DEVBOX", "nginx"]),
    ("en", "in BILLING run npm install --force", ["BILLING", "npm", "--force"]),
    ("en", "move the Skusky notes into Other Ideas", ["Skusky", "Other Ideas"]),
    ("en", "run git push --dry-run in the PERSONAL group", ["git push", "--dry-run", "PERSONAL"]),
    ("sk", "pošli do SERVER tabu nech reštartne nginx", ["SERVER", "nginx"]),
    ("sk", "čo práve robí Claude v skupine Webshop", ["Claude", "Webshop"]),
    ("mix", "spusti workera v NEW APP IDEAS nech opraví server.ts", ["NEW APP IDEAS", "server.ts"]),
    ("mix", "zmaž node_modules cez rm -rf v HACKATONS", ["node_modules", "rm -rf", "HACKATONS"]),
    ("mix", "povedz DEVBOX nech pustí tsc --noEmit a pošli mi chyby", ["DEVBOX", "tsc", "--noEmit"]),
]
exts = (".m4a", ".mp4", ".mov", ".aac", ".wav", ".caf", ".mp3")
files = [os.path.join(src, f) for f in os.listdir(src) if f.lower().endswith(exts) and not f.startswith(".")]
if len(files) != len(lines):
    sys.exit(f"need exactly {len(lines)} audio files in {src}, found {len(files)}")

def probe(path, key):
    r = subprocess.run(["ffprobe", "-v", "error", "-show_entries", key, "-of", "default=nw=1:nk=1", path],
                       capture_output=True, text=True)
    return r.stdout.strip().splitlines()[0] if r.stdout.strip() else ""

def recorded(path):
    tag = probe(path, "format_tags=creation_time")
    if tag:
        try:
            return datetime.fromisoformat(tag.replace("Z", "+00:00")).timestamp()
        except ValueError:
            pass
    st = os.stat(path)
    return getattr(st, "st_birthtime", st.st_mtime)

if ref1:
    lines[0] = (lines[0][0], ref1, lines[0][2])
files.sort(key=(lambda p: os.path.basename(p)) if order == "name" else recorded)
clips = []
for i, (path, (lang, ref, jargon)) in enumerate(zip(files, lines), start=1):
    cid = f"u{i:02d}"
    name = f"{cid}_phone.m4a"
    fmt = \
        subprocess.run(["ffprobe", "-v", "error", "-select_streams", "a:0", "-show_entries",
                        "stream=codec_name,sample_rate,channels", "-of", "csv=p=0", path],
                       capture_output=True, text=True).stdout.strip()
    if path.lower().endswith(".m4a") and fmt == "aac,16000,1":
        shutil.copyfile(path, os.path.join(out, name))  # already 16 kHz mono AAC, no second encode
    else:
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", path, "-ac", "1", "-ar", "16000",
                        "-c:a", "aac", "-b:a", "32k", os.path.join(out, name)], check=True)
    seconds = float(probe(os.path.join(out, name), "format=duration") or 0)
    clips.append({"id": cid, "lang": lang, "source": os.path.basename(path), "reference": ref,
                  "jargon": jargon, "seconds": round(seconds, 2), "files": {"phone": name}})
    print(f"{cid}  {os.path.basename(path)}  ->  {ref}")
manifest = {"version": 1, "sample_rate": 16000, "format": "AAC m4a 32 kbps mono",
            "variants": {"phone": "the user's own recording"}, "clips": clips}
with open(os.path.join(out, "manifest.json"), "w") as f:
    json.dump(manifest, f, ensure_ascii=False, indent=1)
PY

echo "# copying to $bundle Documents/user-clips"
xcrun devicectl device copy to --device "$device" \
  --source "$out" --destination Documents/user-clips --remove-existing-content true \
  --domain-type appDataContainer --domain-identifier "$bundle"

echo "# launching the bench (transcribe and score only)"
engines=()
[ -n "${ENGINES:-}" ] && engines=(-STTBenchEngines "$ENGINES")
xcrun devicectl device process launch --device "$device" --terminate-existing "$bundle" -- \
  -STTBench 1 -STTBenchUserClips 1 ${engines[@]+"${engines[@]}"}

cat <<EOF
# When the phone shows "done", pull the result:
xcrun devicectl device copy from --device $device --domain-type appDataContainer \\
  --domain-identifier $bundle --source Documents/stt-bench-user-latest.json \\
  --destination ios/PajamaBench/results/iphone-user-clips.json
EOF
