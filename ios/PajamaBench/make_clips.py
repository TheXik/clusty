# /// script
# requires-python = ">=3.11"
# dependencies = ["numpy>=1.26"]
# ///
"""Builds the speech-to-text bench clips with macOS `say` and ffmpeg.

Each line is spoken once, then saved in three variants as 16 kHz mono AAC m4a
(the watch records the same format):
  clean    the TTS voice as is
  cafe     plus synthetic babble (6 overlapping TTS talkers) and pink noise, 10 dB SNR
  airpods  band-pass 300 to 3400 Hz, 8 kHz narrowband round trip, light noise floor (30 dB SNR)

Run from anywhere:  uv run ios/PajamaBench/make_clips.py
Output: ios/PajamaBench/Clips/*.m4a and ios/PajamaBench/Clips/manifest.json
"""

from __future__ import annotations

import json
import shutil
import subprocess
import tempfile
from pathlib import Path

import numpy as np

HERE = Path(__file__).resolve().parent
OUT = HERE / "Clips"
SR = 16_000
SEED = 20261119

EN_VOICES = [
    "Samantha",
    "Daniel",
    "Karen",
    "Moira",
    "Rishi",
    "Tessa",
    "Reed (English (US))",
    "Flo (English (UK))",
]
SK_VOICE = "Laura"

# id, lang, reference text (written form), spoken form for `say`, jargon tokens (written form).
# lang: en (English), sk (Slovak), mix (Slovak sentence with English dev words).
# Spoken forms spell names the way a person says them. The group names are made-up
# examples, swap in your own tab group names to bench your vocabulary.
LINES: list[tuple[str, str, str, str, list[str]]] = [
    ("en01", "en", "spawn a worker in CONTENT to refactor the useEffect hook",
     "spawn a worker in content to refactor the use effect hook", ["CONTENT", "useEffect"]),
    ("en02", "en", "tell DEVBOX to restart the nginx container",
     "tell dev box to restart the engine x container", ["DEVBOX", "nginx"]),
    ("en03", "en", "open a new tab in SERVER and run npm install --force",
     "open a new tab in server and run N P M install dash dash force", ["SERVER", "npm", "--force"]),
    ("en04", "en", "in Webshop ask Claude to fix the type error in server.ts",
     "in web shop, ask Claude to fix the type error in server dot T S", ["Webshop", "Claude", "server.ts"]),
    ("en05", "en", "check what is running in HACKATONS",
     "check what is running in hackatons", ["HACKATONS"]),
    ("en06", "en", "add a dev script to package.json in NEW APP IDEAS",
     "add a dev script to package dot jason in new app ideas", ["package.json", "NEW APP IDEAS"]),
    ("en07", "en", "run git push --dry-run in the PERSONAL group",
     "run git push dash dash dry run in the personal group", ["git push", "--dry-run", "PERSONAL"]),
    ("en08", "en", "delete the build folder with rm -rf build in BILLING",
     "delete the build folder with R M dash R F build in billing", ["rm -rf", "BILLING"]),
    ("en09", "en", "move the Skusky notes into Other Ideas",
     "move the skooshky notes into other ideas", ["Skusky", "Other Ideas"]),
    ("en10", "en", "ask the worker in SERVER to tail the docker logs",
     "ask the worker in server to tail the docker logs", ["SERVER", "docker"]),
    ("en11", "en", "on DEVBOX restart the pajama service with systemctl",
     "on dev box, restart the pajama service with system control", ["DEVBOX", "systemctl"]),
    ("en12", "en", "approve the pending edit in Webshop",
     "approve the pending edit in web shop", ["Webshop"]),
    ("en13", "en", "what is Claude doing in CONTENT right now",
     "what is Claude doing in content right now", ["Claude", "CONTENT"]),
    ("en14", "en", "start Claude in a new tab in NEW APP IDEAS",
     "start Claude in a new tab in new app ideas", ["Claude", "NEW APP IDEAS"]),
    ("en15", "en", "in BILLING run pnpm test --watch",
     "in billing, run P N P M test dash dash watch", ["BILLING", "pnpm", "--watch"]),
    ("en16", "en", "rename useState to useReducer in App.tsx",
     "rename use state to use reducer in app dot T S X", ["useState", "useReducer", "App.tsx"]),
    ("en17", "en", "send escape to the HACKATONS tab and then press enter",
     "send escape to the hackatons tab and then press enter", ["HACKATONS"]),
    ("en18", "en", "tell the PERSONAL tab to run git rebase main",
     "tell the personal tab to run git rebase main", ["PERSONAL", "git rebase"]),
    ("en19", "en", "kill the vite dev server in Other Ideas",
     "kill the veet dev server in other ideas", ["vite", "Other Ideas"]),
    ("en20", "en", "run tsc --noEmit in SERVER and tell me the errors",
     "run T S C dash dash no emit in server and tell me the errors", ["tsc", "--noEmit", "SERVER"]),
    ("sk01", "sk", "pošli do SERVER tabu nech reštartne nginx",
     "pošli do server tabu nech reštartne endžin iks", ["SERVER", "nginx"]),
    ("sk02", "sk", "čo práve robí Claude v skupine Webshop",
     "čo práve robí klód v skupine veb šop", ["Claude", "Webshop"]),
    ("sk03", "sk", "otvor nový tab v skupine Skusky",
     "otvor nový tab v skupine skúšky", ["Skusky"]),
    ("sk04", "sk", "schváľ tú zmenu v CONTENT",
     "schváľ tú zmenu v kontent", ["CONTENT"]),
    ("mx01", "mix", "spusti workera v CONTENT nech refaktoruje ten useEffect hook",
     "spusti vorkera v kontent nech refaktoruje ten júz efekt húk", ["CONTENT", "useEffect"]),
    ("mx02", "mix", "povedz DEVBOX nech reštartne docker kontajner",
     "povedz dev box nech reštartne doker kontajner", ["DEVBOX", "docker"]),
    ("mx03", "mix", "v BILLING spusti npm run build s --force",
     "v biling spusti en pí em ran bild s dêš dêš fórs", ["BILLING", "npm", "--force"]),
    ("mx04", "mix", "pozri sa na server.ts v Webshop a oprav ten bug",
     "pozri sa na server dot tí es v veb šop a oprav ten bag", ["server.ts", "Webshop"]),
    ("mx05", "mix", "zmaž node_modules cez rm -rf v HACKATONS",
     "zmaž nód moduls cez er em dêš er ef v hekatons", ["node_modules", "rm -rf", "HACKATONS"]),
    ("mx06", "mix", "napíš do PERSONAL tabu git push --dry-run",
     "napíš do pérsonal tabu git puš dêš dêš draj ran", ["PERSONAL", "git push", "--dry-run"]),
]

# Babble talkers read unrelated text, so their words never match a reference line.
BABBLE_TEXT = [
    "I think the quarterly numbers look fine but marketing wants another review before Friday.",
    "Did you see the game last night, the second half was completely different from the first.",
    "We should book the flights early this year because prices always jump in December.",
    "The oat milk latte here is good but the croissants sell out before nine every morning.",
    "My sister moved to Lisbon and says the rent is still lower than in Amsterdam.",
    "Can you send me the slides again, the link from the meeting expired yesterday.",
]


def run(cmd: list[str]) -> None:
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def say_to_wav(text: str, voice: str, wav: Path, tmp: Path) -> None:
    aiff = tmp / (wav.stem + ".aiff")
    run(["say", "-v", voice, "-o", str(aiff), text])
    run(["ffmpeg", "-y", "-i", str(aiff), "-ac", "1", "-ar", str(SR), "-c:a", "pcm_s16le", str(wav)])


def read_wav(path: Path) -> np.ndarray:
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-i", str(path), "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"],
        check=True, capture_output=True,
    ).stdout
    return np.frombuffer(raw, dtype=np.float32).copy()


def write_m4a(x: np.ndarray, path: Path, extra_filter: str | None = None) -> None:
    peak = float(np.max(np.abs(x))) or 1.0
    if peak > 0.97:
        x = x * (0.97 / peak)
    cmd = ["ffmpeg", "-y", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-"]
    if extra_filter:
        cmd += ["-af", extra_filter]
    cmd += ["-c:a", "aac", "-b:a", "32k", "-ar", str(SR), "-ac", "1", "-movflags", "+faststart", str(path)]
    subprocess.run(cmd, input=x.astype(np.float32).tobytes(), check=True)


def filter_pcm(x: np.ndarray, af: str) -> np.ndarray:
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-f", "f32le", "-ar", str(SR), "-ac", "1", "-i", "-",
         "-af", af, "-f", "f32le", "-ac", "1", "-ar", str(SR), "-"],
        input=x.astype(np.float32).tobytes(), check=True, capture_output=True,
    ).stdout
    y = np.frombuffer(out, dtype=np.float32).copy()
    return y[: len(x)] if len(y) >= len(x) else np.pad(y, (0, len(x) - len(y)))


def active_rms(x: np.ndarray) -> float:
    """RMS over 20 ms frames louder than -40 dB of the peak frame, so silence does not dilute it."""
    frame = SR // 50
    n = len(x) // frame
    if n == 0:
        return float(np.sqrt(np.mean(x**2)))
    f = x[: n * frame].reshape(n, frame)
    e = np.sqrt(np.mean(f**2, axis=1))
    keep = e > e.max() * 0.01
    return float(np.sqrt(np.mean(f[keep] ** 2)))


def pink(n: int, rng: np.random.Generator) -> np.ndarray:
    white = rng.standard_normal(n)
    spec = np.fft.rfft(white)
    freqs = np.fft.rfftfreq(n, 1 / SR)
    freqs[0] = freqs[1]
    spec /= np.sqrt(freqs)
    y = np.fft.irfft(spec, n)
    return y / (np.std(y) or 1.0)


def mix_at_snr(speech: np.ndarray, noise: np.ndarray, snr_db: float) -> np.ndarray:
    s = active_rms(speech)
    nr = float(np.sqrt(np.mean(noise**2))) or 1.0
    noise = noise * (s / (nr * 10 ** (snr_db / 20)))
    return speech + noise


def main() -> None:
    rng = np.random.default_rng(SEED)
    if OUT.exists():
        shutil.rmtree(OUT)
    OUT.mkdir(parents=True)
    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)

        # One long babble bed: every talker loops its sentence over 40 s with random offsets.
        bed_len = SR * 40
        bed = np.zeros(bed_len, dtype=np.float64)
        for i, text in enumerate(BABBLE_TEXT):
            wav = tmp / f"babble{i}.wav"
            say_to_wav(text, EN_VOICES[(i + 3) % len(EN_VOICES)], wav, tmp)
            v = read_wav(wav)
            v = v / (active_rms(v) or 1.0)
            pos = int(rng.integers(0, SR * 2))
            while pos < bed_len:
                end = min(bed_len, pos + len(v))
                bed[pos:end] += v[: end - pos]
                pos = end + int(rng.integers(SR // 4, SR))
        bed /= np.std(bed) or 1.0

        manifest = []
        en_i = 0
        for cid, lang, ref, spoken, jargon in LINES:
            if lang == "en":
                voice = EN_VOICES[en_i % len(EN_VOICES)]
                en_i += 1
            else:
                voice = SK_VOICE
            wav = tmp / f"{cid}.wav"
            say_to_wav(spoken, voice, wav, tmp)
            x = read_wav(wav)
            x = x / (np.max(np.abs(x)) or 1.0) * 0.7
            # 300 ms of room tone before and after, like a real push-to-talk clip.
            pad = np.zeros(int(SR * 0.3), dtype=np.float32)
            x = np.concatenate([pad, x, pad])
            floor = rng.standard_normal(len(x)) * active_rms(x) * 10 ** (-50 / 20)
            clean = x + floor

            start = int(rng.integers(0, bed_len - len(x)))
            noise = 0.7 * bed[start : start + len(x)] + 0.3 * pink(len(x), rng)
            cafe = mix_at_snr(x, noise, 10.0)

            band = filter_pcm(
                x,
                "highpass=f=300:poles=2,highpass=f=300:poles=2,lowpass=f=3400:poles=2,lowpass=f=3400:poles=2,"
                "aresample=8000,aresample=16000",
            )
            airpods = mix_at_snr(band, rng.standard_normal(len(band)), 30.0)

            files = {}
            for variant, sig in (("clean", clean), ("cafe", cafe), ("airpods", airpods)):
                name = f"{cid}_{variant}.m4a"
                write_m4a(sig, OUT / name)
                files[variant] = name
            manifest.append({
                "id": cid,
                "lang": lang,
                "voice": voice,
                "reference": ref,
                "spoken": spoken,
                "jargon": jargon,
                "seconds": round(len(x) / SR, 2),
                "files": files,
            })
            print(cid, voice, f"{len(x) / SR:.1f}s")

    (OUT / "manifest.json").write_text(json.dumps({
        "version": 1,
        "sample_rate": SR,
        "format": "AAC m4a 32 kbps mono",
        "variants": {
            "clean": "TTS voice, -50 dB noise floor",
            "cafe": "6-talker TTS babble + pink noise at 10 dB SNR",
            "airpods": "band-pass 300-3400 Hz, 8 kHz round trip, white noise at 30 dB SNR",
        },
        "clips": manifest,
    }, ensure_ascii=False, indent=1) + "\n")
    total = sum(p.stat().st_size for p in OUT.iterdir())
    print(f"{len(manifest) * 3} clips, {total / 1e6:.2f} MB")


if __name__ == "__main__":
    main()
