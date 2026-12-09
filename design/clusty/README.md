# Clusty

The Clusty cloud mascot, from the clusterbusters hackathon. Used by the Mac island app and the iOS app.

## Moods (1024 px, transparent)

Every mood uses the same frame, so the body sits in the same spot in every file and moods can crossfade without a jump.

| File | Mood | Used for |
|---|---|---|
| `clusty-calm.png` | Calm | running, no phone |
| `clusty-happy.png` | Happy | running, phone connected |
| `clusty-thinking.png` | Thinking | starting |
| `clusty-sleepy.png` | Sleepy | stopped |
| `clusty-angry.png` | Angry | error |
| `clusty-surprised.png` | Surprised | spare |
| `clusty-laughing.png` | Laughing. Squeezed shut eyes, open mouth and small tears of joy. | spare |
| `clusty-excited.png` | Excited. Star eyes with sparkles floating around the cloud. | spare |
| `clusty-love.png` | Love. Heart eyes, a pink tint and small hearts above. | spare |
| `clusty-wink.png` | Wink. One eye winks over a small smile and pink cheeks. | spare |
| `clusty-cool.png` | Cool. Black sunglasses and a small smirk. | spare |
| `clusty-suspicious.png` | Suspicious. One eye narrowed under a raised brow. | spare |
| `clusty-confused.png` | Confused. Worried brows, a wavy mouth and a question mark. | spare |
| `clusty-scared.png` | Scared. Pale blue tint, small eyes, a wavy mouth and a sweat drop. | spare |
| `clusty-embarrassed.png` | Embarrassed. Blushing cheeks, a wavy smile and a sweat drop. | spare |
| `clusty-sad.png` | Sad. Pale blue tint, a frown and a single tear. | spare |
| `clusty-crying.png` | Crying. Pale blue tint, open mouth and tear streams dripping below. | spare |
| `clusty-disappointed.png` | Disappointed. Half closed eyes and a flat mouth. | spare |
| `clusty-furious.png` | Furious. Red tint, angry brows, a vein mark and steam puffs on both sides. | spare |
| `clusty-disgusted.png` | Disgusted. Green tint, a squint and a wavy mouth. | spare |

The last 14 have no app state yet. Clouds with extras (sparkles, hearts, tears, steam, Zzz) take up more of the frame, but the body sits in the same spot as in the first 6.

The 512 px copies in `mac/PajamaBridge/Sources/PajamaBridge/Resources/` were made with `magick clusty-<mood>.png -resize 512x512 PNG32:<out>`.

## App icon masters (1024 px)

| File | What it is |
|---|---|
| `clusty-icon-macos-1024.png` | macOS: 824 px rounded square on a transparent 1024 canvas, with drop shadow (Big Sur grid). Source for the .icns |
| `clusty-icon-ios-1024.png` | iOS: full bleed, opaque, no rounded corners. iOS applies the mask |

## Source and render

| Path | What it is |
|---|---|
| `source/` | Copy of the hackathon `logo/` folder: `cloud-emotions.glb`, `cloud.glb`, `emotions.json`, `generate.mjs`, original `README.md` and `cloud-emotions.png` |
| `render/render.mjs`, `render/render.html` | Headless three.js render with the same lights, environment and ACES tone mapping as the hackathon `cloud.html` |

Rerender from the repo root:

```bash
npm i --no-save --prefix design/clusty/render three@0.160.0 playwright-core@1.56.1
node design/clusty/render/render.mjs design/clusty
magick design/clusty/clusty-icon-ios-1024.png -alpha off design/clusty/clusty-icon-ios-1024.png
```

`READY` is a marker file for the iOS worker.
