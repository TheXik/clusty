# /// script
# requires-python = ">=3.11"
# dependencies = ["jiwer>=3.0"]
# ///
"""Scores STT bench results against the clip manifest.

  uv run ios/PajamaBench/score.py RESULT.json [RESULT.json ...] [--json OUT.json] [--manifest M.json]

--manifest defaults to the bundled Clips/manifest.json. User clips use their own manifest.

Each RESULT.json is either the phone's stt-bench-*.json (many engines) or a single-engine file
with the same shape ({"engines": [{"engine": ..., "results": [...]}]}).

WER: jiwer over normalized text (lowercase, punctuation dropped, "--force" and "dash dash force"
read the same, "server.ts" and "server dot ts" read the same, camelCase split, spelled letters
"t s x" joined). Jargon: per token in the manifest,
  strict   the written token appears in the raw output (case-insensitive, punctuation exact)
  lenient  the token's letters appear in the output's letters (spaces, dots, dashes and the
           spoken words dash/dot dropped), so "use effect" counts for useEffect.
"""

from __future__ import annotations

import argparse
import json
import re
import unicodedata
from collections import defaultdict
from pathlib import Path

import jiwer

HERE = Path(__file__).resolve().parent
MANIFEST = HERE / "Clips" / "manifest.json"

STANDALONE_LETTERS = {"a", "i", "v", "s", "k", "z", "o", "u"}
SPOKEN_SYMBOLS = {"dash", "dot", "hyphen", "minus", "mínus", "bodka", "tečka", "pomlčka"}


def normalize(text: str) -> str:
    t = unicodedata.normalize("NFC", text)
    t = re.sub(r"([a-z])([A-Z])", r"\1 \2", t)  # useEffect -> use Effect
    t = t.lower()
    t = re.sub(r"(?<=\w)\.(?=\w)", " dot ", t)  # server.ts
    t = re.sub(r"(?:(?<=\s)|^)--(?=\w)", " dash dash ", t)
    t = re.sub(r"(?:(?<=\s)|^)-(?=\w)", " dash ", t)
    t = t.replace("_", " ")
    t = re.sub(r"[^\w\s]", " ", t)
    # Spelled letters join into one word: "t s x" -> "tsx", "r m dash r f" -> "rm dash rf".
    # Letters that are words on their own (a, i, Slovak v, s, k, z, o, u) never start a run.
    out: list[str] = []
    in_run = False
    for w in t.split():
        single = len(w) == 1 and w.isalpha()
        if single and in_run:
            out[-1] += w
        elif single and w not in STANDALONE_LETTERS:
            out.append(w)
            in_run = True
        else:
            out.append(w)
            in_run = False
    return " ".join(out)


def squash(text: str) -> str:
    # Diacritics folded: "Skúšky" counts for the group "Skusky".
    t = "".join(ch for ch in unicodedata.normalize("NFD", text.lower()) if unicodedata.category(ch) != "Mn")
    words = re.findall(r"\w+", t)
    return "".join(w for w in words if w not in SPOKEN_SYMBOLS).replace("_", "")


def strict_hit(token: str, hyp: str) -> bool:
    pattern = r"(?<![\w-])" + re.escape(token.lower()) + r"(?![\w])"
    return re.search(pattern, hyp.lower()) is not None


def lenient_hit(token: str, hyp: str) -> bool:
    return squash(token) in squash(hyp)


def wer(refs: list[str], hyps: list[str]) -> float | None:
    pairs = [(r, h) for r, h in zip(refs, hyps) if r.strip()]
    if not pairs:
        return None
    r, h = zip(*pairs)
    return jiwer.wer(list(r), [x if x.strip() else "<empty>" for x in h])


def score(manifest: dict, engine: dict) -> dict:
    clips = {c["id"]: c for c in manifest["clips"]}
    groups: dict[tuple[str, str], list[tuple[str, str, list[str]]]] = defaultdict(list)
    errors = 0
    for r in engine.get("results", []):
        c = clips.get(r["clip"])
        if c is None:
            continue
        if r.get("error"):
            errors += 1
        hyp = r.get("text") or ""
        for lang in (c["lang"], "all"):
            for var in (r["variant"], "all"):
                groups[(lang, var)].append((c["reference"], hyp, c["jargon"]))
    table = {}
    for (lang, var), rows in sorted(groups.items()):
        refs = [normalize(x[0]) for x in rows]
        hyps = [normalize(x[1]) for x in rows]
        toks = [(t, x[1]) for x in rows for t in x[2]]
        table[f"{lang}/{var}"] = {
            "n": len(rows),
            "wer": wer(refs, hyps),
            "jargon_strict": sum(strict_hit(t, h) for t, h in toks) / len(toks) if toks else None,
            "jargon_lenient": sum(lenient_hit(t, h) for t, h in toks) / len(toks) if toks else None,
            "jargon_n": len(toks),
        }
    # Per token type, all clips: group names vs dev tokens.
    group_names = {"Other Ideas", "Skusky", "CONTENT", "PERSONAL", "Webshop", "BILLING", "SERVER", "HACKATONS", "NEW APP IDEAS", "DEVBOX"}
    per_kind: dict[str, list[bool]] = defaultdict(list)
    per_token: dict[str, list[bool]] = defaultdict(list)
    for r in engine.get("results", []):
        c = clips.get(r["clip"])
        if c is None:
            continue
        for t in c["jargon"]:
            kind = "group" if t in group_names else ("flag" if t.startswith("-") or t == "rm -rf" else ("file" if "." in t or "_" in t else "dev"))
            hit = lenient_hit(t, r.get("text") or "")
            per_kind[kind].append(hit)
            per_token[t].append(hit)
    return {
        "engine": engine["engine"],
        "errors": errors,
        "table": table,
        "jargon_by_kind_lenient": {k: sum(v) / len(v) for k, v in per_kind.items()},
        "jargon_by_token_lenient": {k: round(sum(v) / len(v), 2) for k, v in sorted(per_token.items())},
    }


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("results", nargs="+")
    ap.add_argument("--json")
    ap.add_argument("--manifest", default=str(MANIFEST))
    a = ap.parse_args()
    manifest = json.loads(Path(a.manifest).read_text())
    scored = []
    for path in a.results:
        data = json.loads(Path(path).read_text())
        for e in data.get("engines", []):
            scored.append(score(manifest, e))
    variants = sorted({v for s in scored for k in s["table"] for v in [k.split("/")[1]] if v != "all"})
    cols = ["all/all", "en/all", "sk/all", "mix/all"] + [f"all/{v}" for v in variants]
    print(f"{'engine':28}" + "".join(f"{c:>12}" for c in cols))
    for metric in ("wer", "jargon_strict", "jargon_lenient"):
        print(f"-- {metric}")
        for s in scored:
            vals = []
            for c in cols:
                v = s["table"].get(c, {}).get(metric)
                vals.append("        n/a" if v is None else f"{v * 100:11.1f}%")
            print(f"{s['engine']:28}" + " ".join(vals))
    print("-- jargon lenient by kind")
    for s in scored:
        print(f"{s['engine']:28}", {k: f"{v * 100:.0f}%" for k, v in sorted(s["jargon_by_kind_lenient"].items())}, f"errors={s['errors']}")
    if a.json:
        Path(a.json).write_text(json.dumps(scored, ensure_ascii=False, indent=1) + "\n")


if __name__ == "__main__":
    main()
