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
