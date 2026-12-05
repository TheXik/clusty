# Cloud mascot

The "Are you sure?" guardian that pops up over the chat. A soft white cloud with glossy eyes, built in three.js from blended spheres (metaballs).

![All emotions](cloud-emotions.png)

## Files

| File | What it is |
|---|---|
| `cloud-emotions.glb` | Every emotion in one file, one node per emotion (`Cloud_Calm`, `Cloud_Crying`, ...) laid out in a grid |
| `cloud.glb` | The calm cloud alone. Blender: File > Import > glTF 2.0 |
| `cloud.obj` | The calm cloud without materials, for any 3D tool |
| `emotions.json` | List of emotions with node name, body tint and grid position |
| `generate.mjs` | Builds all of the above. Add or change an emotion here |
| `cloud.html` | Live three.js version with idle animation and 4 states (Calm, Are you sure?, Storm, Relief) |
| `cloud-emotions.png`, `cloud-states.png` | Renders |

## Emotions

| Node | Face | Extras |
|---|---|---|
| `Cloud_Calm` | Round eyes, soft smile | |
| `Cloud_Happy` | Closed happy eyes, big smile | Blush |
| `Cloud_Laughing` | `> <` eyes, open mouth with tongue | Joy tears, blush |
| `Cloud_Excited` | Star eyes, open mouth | Sparkles |
| `Cloud_Love` | Heart eyes, small smile | Floating hearts, pink tint |
| `Cloud_Wink` | One eye winks, smirk | Blush |
| `Cloud_Cool` | Sunglasses, smirk | |
| `Cloud_Suspicious` | One eye squints, one brow up, flat mouth | The "Are you sure?" face |
| `Cloud_Confused` | Uneven eyes and brows, wavy mouth | Question mark |
| `Cloud_Thinking` | Eyes look up, small mouth | Thought dots |
| `Cloud_Surprised` | Wide sparkly eyes, raised brows, O mouth | Exclamation mark |
| `Cloud_Scared` | Small eyes, worried brows, wavy mouth | Sweat drop, pale blue tint |
| `Cloud_Embarrassed` | Eyes down, `w` mouth | Strong blush, sweat drop |
| `Cloud_Sad` | Worried brows, frown | One tear, pale blue tint |
| `Cloud_Crying` | Watery eyes, open crying mouth | Tear streams, falling drops |
| `Cloud_Disappointed` | Half-closed eyes, flat mouth | "I'm not mad, I'm disappointed" |
| `Cloud_Angry` | Squint, V brows, frown | Grey storm tint, lightning, rain |
| `Cloud_Furious` | Narrow eyes, steep V brows, shouting mouth | Red tint, steam, anger vein |
| `Cloud_Disgusted` | One eye squints, wavy mouth | Green tint |
| `Cloud_Sleepy` | Closed line eyes, tiny mouth | `Z Z Z` |

## Use it in three.js

```js
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

const gltf = await new GLTFLoader().loadAsync('logo/cloud-emotions.glb');
const cloud = gltf.scene.getObjectByName('Cloud_Suspicious').clone();
cloud.position.set(0, 0, 0); // nodes sit on a grid in the file
scene.add(cloud);
```

To switch emotion, swap the cloud for another node. Every part inside a node has a clear name (`Body`, `Eye_L`, `Brow_R`, `Mouth`, `Tear_R`, `Bolt`, `Z_0`, ...), so it can be animated on its own.

## Notes for the Blender pass

- All clouds share the same body mesh. Only the material (tint) and the face parts change.
- The body is 8 blended spheres (`BALLS` in `generate.mjs`). In Blender the same look comes from metaballs, or a union of spheres with a remesh and smooth modifier.
- The cloud is about 2.4 units wide and the face points to +Z.
- Export back to `.glb` with the same node names and the code above keeps working.

## Regenerate

```bash
npm i --no-save --prefix logo three@0.160.0
node logo/generate.mjs logo
```
