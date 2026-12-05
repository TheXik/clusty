// Cloud mascot generator.
// Builds the cloud with every emotion and writes:
//   cloud-emotions.glb  one node per emotion (Cloud_Calm, Cloud_Crying, ...) laid out in a grid
//   cloud.glb           the calm cloud alone
//   cloud.obj           the calm cloud as OBJ
// Run from the repo root:  npm i --no-save --prefix logo three@0.160.0 && node logo/generate.mjs logo
import * as THREE from 'three';
import { MarchingCubes } from 'three/examples/jsm/objects/MarchingCubes.js';
import { mergeVertices } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { OBJExporter } from 'three/examples/jsm/exporters/OBJExporter.js';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import fs from 'node:fs';

// GLTFExporter needs FileReader, which Node lacks
globalThis.FileReader = class {
  readAsArrayBuffer(b) { b.arrayBuffer().then((buf) => { this.result = buf; this.onloadend && this.onloadend(); }); }
  readAsDataURL(b) { b.arrayBuffer().then((buf) => { this.result = `data:${b.type || 'application/octet-stream'};base64,${Buffer.from(buf).toString('base64')}`; this.onloadend && this.onloadend(); }); }
};

const OUT = process.argv[2] || '.';

// ---------- body: 8 blended spheres ----------
const BALLS = [
  [0.535, 0.565, 0.5, 0.155], [0.37, 0.535, 0.5, 0.115], [0.265, 0.44, 0.5, 0.09],
  [0.705, 0.47, 0.5, 0.11], [0.36, 0.385, 0.5, 0.09], [0.5, 0.372, 0.5, 0.095],
  [0.635, 0.385, 0.5, 0.09], [0.5, 0.46, 0.5, 0.12],
];
function bodyGeometry() {
  const mc = new MarchingCubes(128, new THREE.MeshBasicMaterial(), false, false, 300000);
  mc.isolation = 40;
  mc.reset();
  for (const [x, y, z, r] of BALLS) mc.addBall(x, y, z, 80 * r * r, 40);
  mc.update();
  let g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(mc.positionArray.slice(0, mc.count * 3), 3));
  g.setAttribute('normal', new THREE.BufferAttribute(mc.normalArray.slice(0, mc.count * 3), 3));
  g = mergeVertices(g, 1e-4);
  g.scale(2, 2, 2);
  g.normalizeNormals();
  g.computeBoundingSphere();
  return g;
}
const BODY = bodyGeometry();

// ---------- materials ----------
const mat = (name, o) => { const m = new THREE.MeshPhysicalMaterial(o); m.name = name; return m; };
const TINT = {
  White: '#FFFFFF', Storm: '#6B7385', Furious: '#FF8F84', Sick: '#CBE8B5', Pale: '#D6E6FF', Love: '#FFE0EA',
};
const BODY_MAT = Object.fromEntries(Object.entries(TINT).map(([k, c]) => [k, mat(`Cloud${k}`, { color: c, roughness: 0.62, sheen: 1, sheenRoughness: 0.7, sheenColor: new THREE.Color('#ffffff'), clearcoat: 0.15, clearcoatRoughness: 0.6 })]));
const INK = mat('Ink', { color: '#0c0c11', roughness: 0.12, clearcoat: 1, clearcoatRoughness: 0.05 });
const SHINE = new THREE.MeshStandardMaterial({ color: '#ffffff', emissive: '#ffffff', emissiveIntensity: 1 }); SHINE.name = 'Shine';
const BLUSH = mat('Blush', { color: '#FF9DB3', roughness: 0.8, transparent: true, opacity: 0.6 });
const TEAR = mat('Tear', { color: '#5AB0FF', roughness: 0.08, clearcoat: 1, transparent: true, opacity: 0.88 });
const HEART = mat('Heart', { color: '#FF4D7A', roughness: 0.3, clearcoat: 0.8 });
const STAR = new THREE.MeshStandardMaterial({ color: '#FFD23F', emissive: '#FFB000', emissiveIntensity: 0.5, roughness: 0.35 }); STAR.name = 'Star';
const MOUTH_IN = mat('MouthInside', { color: '#4A1420', roughness: 0.4 });
const TONGUE = mat('Tongue', { color: '#FF7A93', roughness: 0.45 });
const VEIN = mat('Vein', { color: '#E5383B', roughness: 0.4 });
const STEAM = mat('Steam', { color: '#F4F6FA', roughness: 0.7, transparent: true, opacity: 0.9 });

// ---------- shapes ----------
const extrude = (shape, depth = 0.2, bevel = 0.06) => { const g = new THREE.ExtrudeGeometry(shape, { depth, bevelEnabled: true, bevelSize: bevel, bevelThickness: bevel, bevelSegments: 3, curveSegments: 18 }); g.center(); return g; };
const heartShape = () => { const s = new THREE.Shape(); s.moveTo(0, -0.45); s.bezierCurveTo(-0.35, -0.22, -0.6, 0.02, -0.55, 0.25); s.bezierCurveTo(-0.5, 0.48, -0.2, 0.55, 0, 0.32); s.bezierCurveTo(0.2, 0.55, 0.5, 0.48, 0.55, 0.25); s.bezierCurveTo(0.6, 0.02, 0.35, -0.22, 0, -0.45); return s; };
const starShape = (points, inner) => { const s = new THREE.Shape(); for (let i = 0; i < points * 2; i++) { const a = Math.PI / 2 + (i * Math.PI) / points, r = i % 2 ? inner : 1; i ? s.lineTo(Math.cos(a) * r, Math.sin(a) * r) : s.moveTo(Math.cos(a) * r, Math.sin(a) * r); } s.closePath(); return s; };
const zShape = () => { const s = new THREE.Shape(); const p = [[-0.5, 0.5], [0.5, 0.5], [0.5, 0.3], [-0.15, -0.3], [0.5, -0.3], [0.5, -0.5], [-0.5, -0.5], [-0.5, -0.3], [0.15, 0.3], [-0.5, 0.3]]; s.moveTo(...p[0]); p.slice(1).forEach((q) => s.lineTo(...q)); s.closePath(); return s; };
const boltShape = () => { const s = new THREE.Shape(); s.moveTo(0.06, 0.5); s.lineTo(-0.2, 0); s.lineTo(-0.02, 0); s.lineTo(-0.13, -0.5); s.lineTo(0.2, 0.08); s.lineTo(0.02, 0.08); s.lineTo(0.16, 0.5); s.closePath(); return s; };
const halfDisk = (w, lower) => { const s = new THREE.Shape(); s.moveTo(-w, 0); if (lower) { s.lineTo(w, 0); s.absarc(0, 0, w, 0, Math.PI, true); } else { s.absarc(0, 0, w, Math.PI, 0, true); s.lineTo(-w, 0); } return s; };
const teardrop = () => new THREE.LatheGeometry([[0, -0.65], [0.28, -0.58], [0.45, -0.4], [0.52, -0.15], [0.5, 0.05], [0.35, 0.4], [0.15, 0.75], [0, 1]].map(([r, y]) => new THREE.Vector2(r, y)), 24);

const G = {
  heart: extrude(heartShape(), 0.16, 0.07),
  star: extrude(starShape(5, 0.45), 0.2, 0.06),
  sparkle: extrude(starShape(4, 0.28), 0.12, 0.04),
  z: extrude(zShape(), 0.18, 0.04),
  bolt: extrude(boltShape(), 0.06, 0.015),
  tear: teardrop(),
};

// ---------- placement on the body ----------
const probe = new THREE.Mesh(BODY, BODY_MAT.White); probe.updateMatrixWorld(true);
const ray = new THREE.Raycaster();
const surf = (x, y) => { ray.set(new THREE.Vector3(x, y, 10), new THREE.Vector3(0, 0, -1)); const h = ray.intersectObject(probe, false)[0]; return h ? h.point.z : 0.5; };
const EX = 0.3, EY = 0.02, ER = 0.13, MY = EY - 0.28;

function add(g, name, geo, m, { pos = [0, 0, 0], rot = [0, 0, 0], scale = [1, 1, 1], onBody = true, dz = 0.004 } = {}) {
  const mesh = new THREE.Mesh(geo, m);
  mesh.name = name;
  mesh.position.set(pos[0], pos[1], onBody ? surf(pos[0], pos[1]) + dz + pos[2] : pos[2]);
  mesh.rotation.set(...rot);
  mesh.scale.set(...scale);
  g.add(mesh);
  return mesh;
}
const side = (sx) => (sx < 0 ? 'L' : 'R');

// eyes
function eyeRound(g, sx, { r = 1, dx = 0, dy = 0, sy = 1.05, sparkle = false } = {}) {
  const x = sx * EX + dx, y = EY + dy, rr = ER * r;
  add(g, `Eye_${side(sx)}`, new THREE.SphereGeometry(rr, 32, 24), INK, { pos: [x, y, -0.025], scale: [1, sy, 0.55] });
  add(g, `Highlight_${side(sx)}`, new THREE.SphereGeometry(rr * 0.3, 16, 12), SHINE, { pos: [x + rr * 0.38, y + rr * 0.44 * Math.min(1, sy), rr * 0.27] });
  if (sparkle) add(g, `Highlight2_${side(sx)}`, new THREE.SphereGeometry(rr * 0.16, 12, 10), SHINE, { pos: [x - rr * 0.3, y - rr * 0.35 * Math.min(1, sy), rr * 0.25] });
}
function eyeArc(g, sx, up = true, { dy = 0, r = 1 } = {}) {
  const A = 2.4, R = ER * 0.85 * r;
  add(g, `Eye_${side(sx)}`, new THREE.TorusGeometry(R, 0.03, 12, 24, A), INK, { pos: [sx * EX, EY + dy + (up ? -0.09 : 0.09), 0], rot: [0, 0, up ? Math.PI / 2 - A / 2 : 1.5 * Math.PI - A / 2] });
}
function eyeLine(g, sx, { rot = 0, dy = 0 } = {}) {
  add(g, `Eye_${side(sx)}`, new THREE.CapsuleGeometry(0.02, 0.15, 4, 8), INK, { pos: [sx * EX, EY + dy, 0.005], rot: [0, 0, Math.PI / 2 + rot] });
}
function eyeChevron(g, sx) {
  // ">" on the left, "<" on the right
  for (const [k, d] of [[1, 0.045], [-1, -0.045]]) {
    add(g, `Eye_${side(sx)}_${k > 0 ? 'top' : 'bottom'}`, new THREE.CapsuleGeometry(0.03, 0.1, 4, 8), INK, { pos: [sx * EX, EY + d, 0.008], rot: [0, 0, Math.PI / 2 + k * sx * 0.6] });
  }
}
function eyeShape(g, sx, geo, m, s) { add(g, `Eye_${side(sx)}`, geo, m, { pos: [sx * EX, EY, 0.01], scale: [s, s, s] }); }
function eyeHalf(g, sx) {
  const x = sx * EX;
  add(g, `Eye_${side(sx)}`, new THREE.SphereGeometry(ER, 32, 16, 0, Math.PI * 2, Math.PI * 0.45, Math.PI * 0.55), INK, { pos: [x, EY + 0.01, -0.025], scale: [1, 1.05, 0.55] });
  add(g, `Lid_${side(sx)}`, new THREE.CapsuleGeometry(0.02, ER * 1.7, 4, 8), INK, { pos: [x, EY + 0.025, 0.004], rot: [0, 0, Math.PI / 2] });
}
// brows: left +rot raises the inner end, right +rot lowers it
function brows(g, l, r) {
  [[-1, l], [1, r]].forEach(([sx, [dy, rot]]) => add(g, `Brow_${side(sx)}`, new THREE.CapsuleGeometry(0.02, 0.12, 4, 8), INK, { pos: [sx * EX, EY + 0.23 + dy, 0.008], rot: [0, 0, Math.PI / 2 + rot] }));
}
// mouths
function mouthArc(g, R, A, tube, smile, { dx = 0, dy = 0, rot = 0, name = 'Mouth' } = {}) {
  const depth = R * (1 - Math.cos(A / 2)), y = MY + dy;
  const m = add(g, name, new THREE.TorusGeometry(R, tube, 10, 32, A), INK, { pos: [dx, smile ? y - depth / 2 + R : y + depth / 2 - R, 0] });
  m.position.z = surf(dx, y) + 0.004;
  m.rotation.z = (smile ? 1.5 * Math.PI - A / 2 : Math.PI / 2 - A / 2) + rot;
  return m;
}
const mouthFlat = (g, len = 0.11, rot = 0.16, dx = 0.03, dy = 0) => add(g, 'Mouth', new THREE.CapsuleGeometry(0.016, len, 4, 8), INK, { pos: [dx, MY + dy, 0], rot: [0, 0, Math.PI / 2 + rot] });
const mouthO = (g, rx = 0.07, ry = 0.09, dy = 0) => add(g, 'Mouth', new THREE.SphereGeometry(1, 24, 16), MOUTH_IN, { pos: [0, MY + dy, -0.01], scale: [rx, ry, 0.035] });
function mouthOpen(g, w = 0.12, tongue = true, lower = true) {
  add(g, 'Mouth', extrude(halfDisk(w, lower), 0.03, 0.012), MOUTH_IN, { pos: [0, MY + (lower ? -0.02 : 0.0), 0.0] });
  if (tongue) add(g, 'Tongue', new THREE.SphereGeometry(w * 0.45, 20, 14), TONGUE, { pos: [0, MY + (lower ? -w * 0.62 : -w * 0.15), 0.02], scale: [1, 0.55, 0.4] });
}
function mouthWavy(g, { dx = 0, dy = 0, rot = 0, w = 0.11 } = {}) {
  const pts = [-1, -0.5, 0, 0.5, 1].map((t, i) => new THREE.Vector3(t * w, i % 2 ? 0.022 : -0.012, 0));
  const m = add(g, 'Mouth', new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 32, 0.015, 8), INK, { pos: [dx, MY + dy, 0], rot: [0, 0, rot] });
  return m;
}
function mouthW(g) { [-1, 1].forEach((sx) => mouthArc(g, 0.048, Math.PI, 0.015, true, { dx: sx * 0.048, dy: 0.02, name: `Mouth_${side(sx)}` })); }
// extras
const blush = (g, s = 1, o) => [-1, 1].forEach((sx) => add(g, `Blush_${side(sx)}`, new THREE.SphereGeometry(0.085, 20, 12), o ? mat('BlushStrong', { color: '#FF8FA8', roughness: 0.8, transparent: true, opacity: o }) : BLUSH, { pos: [sx * (EX + 0.14), EY - 0.19, 0], scale: [s, 0.55 * s, 0.2] }));
const tear = (g, name, x, y, s = 0.1) => add(g, name, G.tear, TEAR, { pos: [x, y, 0.03], scale: [s, s, s * 0.6] });
function tearStreams(g) {
  [-1, 1].forEach((sx) => {
    add(g, `TearStream_${side(sx)}`, new THREE.CapsuleGeometry(0.05, 0.4, 6, 12), TEAR, { pos: [sx * (EX + 0.03), EY - 0.32, 0.05], rot: [-0.35, 0, 0], scale: [1, 1, 0.5] });
  });
  [[-0.35, -1.0], [0.38, -1.05], [-0.33, -1.3], [0.36, -1.38]].forEach(([x, y], i) => add(g, `Drop_${i}`, G.tear, TEAR, { pos: [x, y, 0.2], onBody: false, scale: [0.09, 0.09, 0.07] }));
}
const sweat = (g, s = 0.16) => add(g, 'Sweat', G.tear, TEAR, { pos: [0.82, 0.38, 0.05], scale: [s, s, s * 0.7] });
function hearts(g) { [[0.95, 0.85, 0.22], [1.2, 0.55, 0.15], [0.75, 1.12, 0.12]].forEach(([x, y, s], i) => add(g, `FloatHeart_${i}`, G.heart, HEART, { pos: [x, y, 0.3], onBody: false, rot: [0, 0, -0.25 + i * 0.25], scale: [s, s, s] })); }
function sparkles(g) { [[-1.05, 0.8, 0.16], [1.05, 0.85, 0.2], [1.2, 0.2, 0.11], [-1.2, 0.15, 0.1]].forEach(([x, y, s], i) => add(g, `Sparkle_${i}`, G.sparkle, STAR, { pos: [x, y, 0.3], onBody: false, scale: [s, s, s] })); }
function zzz(g) { [[0.85, 0.75, 0.11], [1.05, 0.98, 0.15], [1.3, 1.25, 0.19]].forEach(([x, y, s], i) => add(g, `Z_${i}`, G.z, INK, { pos: [x, y, 0.3], onBody: false, rot: [0, 0, 0.15], scale: [s, s, s] })); }
function question(g) {
  const q = new THREE.Group(); q.name = 'QuestionMark'; q.position.set(1.05, 0.85, 0.3); q.rotation.z = -0.15; g.add(q);
  const hook = new THREE.Mesh(new THREE.TorusGeometry(0.16, 0.05, 12, 28, 4.0), INK); hook.name = 'QuestionHook'; hook.rotation.z = -1.22; q.add(hook);
  const stem = new THREE.Mesh(new THREE.CapsuleGeometry(0.05, 0.1, 6, 10), INK); stem.name = 'QuestionStem'; stem.position.set(0.04, -0.24, 0); q.add(stem);
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.06, 16, 12), INK); dot.name = 'QuestionDot'; dot.position.set(0.04, -0.44, 0); q.add(dot);
}
function exclaim(g) {
  const e = new THREE.Group(); e.name = 'Exclamation'; e.position.set(1.05, 0.85, 0.3); e.rotation.z = -0.15; g.add(e);
  const bar = new THREE.Mesh(new THREE.CapsuleGeometry(0.06, 0.28, 6, 10), INK); bar.name = 'ExclamationBar'; bar.position.y = 0.08; e.add(bar);
  const dot = new THREE.Mesh(new THREE.SphereGeometry(0.065, 16, 12), INK); dot.name = 'ExclamationDot'; dot.position.y = -0.26; e.add(dot);
}
function dots(g) { [[0.82, 0.78, 0.04], [0.98, 0.9, 0.05], [1.17, 1.02, 0.065]].forEach(([x, y, r], i) => add(g, `ThinkDot_${i}`, new THREE.SphereGeometry(r, 16, 12), INK, { pos: [x, y, 0.3], onBody: false })); }
function steam(g) { [-1, 1].forEach((sx) => [[0.12, 0, 0], [0.09, 0.13, 0.12], [0.065, 0.24, 0.2]].forEach(([r, dx, dy], i) => add(g, `Steam_${side(sx)}_${i}`, new THREE.SphereGeometry(r, 18, 14), STEAM, { pos: [sx * (1.05 + dx), 0.72 + dy, 0.1], onBody: false }))); }
function vein(g) {
  const v = new THREE.Group(); v.name = 'AngerVein'; v.position.set(0.55, 0.52, surf(0.55, 0.52) + 0.03); g.add(v);
  [[1, 1], [-1, 1], [-1, -1], [1, -1]].forEach(([sx, sy], i) => {
    const arc = new THREE.Mesh(new THREE.TorusGeometry(0.06, 0.018, 8, 16, Math.PI / 2), VEIN);
    arc.name = `Vein_${i}`; arc.position.set(sx * 0.085, sy * 0.085, 0); arc.rotation.z = Math.atan2(-sy, -sx) - Math.PI / 4; v.add(arc);
  });
}
function storm(g) {
  add(g, 'Bolt', G.bolt, STAR, { pos: [0.3, -1.15, 0.1], onBody: false, rot: [0, 0, -0.15], scale: [0.75, 0.75, 0.75] });
  [[-0.5, -1.0], [-0.2, -1.25], [0.0, -0.98], [0.55, -1.05], [-0.4, -1.45]].forEach(([x, y], i) => add(g, `Rain_${i}`, G.tear, TEAR, { pos: [x, y, 0.15], onBody: false, scale: [0.07, 0.07, 0.05] }));
}
function glasses(g) {
  const lens = new RoundedBoxGeometry(0.34, 0.22, 0.05, 4, 0.07);
  [-1, 1].forEach((sx) => {
    add(g, `Lens_${side(sx)}`, lens, INK, { pos: [sx * EX, EY + 0.01, 0.02], rot: [0, 0, sx * -0.04] });
    add(g, `Glint_${side(sx)}`, new THREE.CapsuleGeometry(0.012, 0.06, 4, 8), SHINE, { pos: [sx * EX + 0.08, EY + 0.06, 0.05], rot: [0, 0, -0.7] });
  });
  add(g, 'Bridge', new THREE.CapsuleGeometry(0.018, 0.2, 4, 8), INK, { pos: [0, EY + 0.06, 0.02], rot: [0, 0, Math.PI / 2] });
}

// ---------- the emotions ----------
const EMOTIONS = [
  ['Calm', 'White', (g) => { eyeRound(g, -1); eyeRound(g, 1); mouthArc(g, 0.16, 2.2, 0.017, true); }],
  ['Happy', 'White', (g) => { eyeArc(g, -1); eyeArc(g, 1); mouthArc(g, 0.15, 2.7, 0.019, true); blush(g); }],
  ['Laughing', 'White', (g) => { eyeChevron(g, -1); eyeChevron(g, 1); mouthOpen(g, 0.13); blush(g); tear(g, 'JoyTear_L', -0.5, EY - 0.04, 0.08); tear(g, 'JoyTear_R', 0.5, EY - 0.04, 0.08); }],
  ['Excited', 'White', (g) => { eyeShape(g, -1, G.star, STAR, 0.17); eyeShape(g, 1, G.star, STAR, 0.17); mouthOpen(g, 0.12); sparkles(g); }],
  ['Love', 'Love', (g) => { eyeShape(g, -1, G.heart, HEART, 0.26); eyeShape(g, 1, G.heart, HEART, 0.26); mouthArc(g, 0.11, 2.4, 0.016, true); blush(g, 1.2); hearts(g); }],
  ['Wink', 'White', (g) => { eyeRound(g, -1); eyeArc(g, 1); mouthArc(g, 0.13, 1.8, 0.017, true, { dx: 0.04, rot: 0.2 }); blush(g); }],
  ['Cool', 'White', (g) => { glasses(g); mouthArc(g, 0.12, 1.7, 0.017, true, { dx: 0.05, rot: 0.25 }); }],
  ['Suspicious', 'White', (g) => { eyeRound(g, -1, { sy: 0.95 }); eyeRound(g, 1, { sy: 0.45 }); brows(g, [0.07, 0.28], [-0.03, 0.32]); mouthFlat(g); }],
  ['Confused', 'White', (g) => { eyeRound(g, -1, { r: 1.05 }); eyeRound(g, 1, { r: 0.82 }); brows(g, [0.08, 0.32], [-0.02, -0.12]); mouthWavy(g, { rot: 0.12 }); question(g); }],
  ['Thinking', 'White', (g) => { eyeRound(g, -1, { dx: 0.04, dy: 0.05 }); eyeRound(g, 1, { dx: 0.04, dy: 0.05 }); brows(g, [0.02, 0.0], [0.09, -0.15]); mouthFlat(g, 0.07, -0.2, 0.09, 0.0); dots(g); }],
  ['Surprised', 'White', (g) => { eyeRound(g, -1, { r: 1.25, sparkle: true }); eyeRound(g, 1, { r: 1.25, sparkle: true }); brows(g, [0.13, 0.15], [0.13, -0.15]); mouthO(g, 0.07, 0.095, -0.02); exclaim(g); }],
  ['Scared', 'Pale', (g) => { eyeRound(g, -1, { r: 0.7 }); eyeRound(g, 1, { r: 0.7 }); brows(g, [0.08, 0.42], [0.08, -0.42]); mouthWavy(g); sweat(g); }],
  ['Embarrassed', 'White', (g) => { eyeRound(g, -1, { r: 0.9, dy: -0.04 }); eyeRound(g, 1, { r: 0.9, dy: -0.04 }); brows(g, [0.04, 0.25], [0.04, -0.25]); mouthW(g); blush(g, 1.55, 0.75); sweat(g, 0.11); }],
  ['Sad', 'Pale', (g) => { eyeRound(g, -1, { dy: -0.02 }); eyeRound(g, 1, { dy: -0.02 }); brows(g, [0.05, 0.42], [0.05, -0.42]); mouthArc(g, 0.12, 2.0, 0.017, false); tear(g, 'Tear_R', EX + 0.06, EY - 0.2, 0.1); }],
  ['Crying', 'Pale', (g) => { eyeRound(g, -1, { sparkle: true }); eyeRound(g, 1, { sparkle: true }); brows(g, [0.06, 0.45], [0.06, -0.45]); mouthOpen(g, 0.1, false, false); tearStreams(g); }],
  ['Disappointed', 'White', (g) => { eyeHalf(g, -1); eyeHalf(g, 1); brows(g, [-0.02, -0.05], [-0.02, 0.05]); mouthFlat(g, 0.12, 0, 0, 0); }],
  ['Angry', 'Storm', (g) => { eyeRound(g, -1, { sy: 0.7 }); eyeRound(g, 1, { sy: 0.7 }); brows(g, [-0.02, -0.5], [-0.02, 0.5]); mouthArc(g, 0.13, 2.1, 0.018, false); storm(g); }],
  ['Furious', 'Furious', (g) => { eyeRound(g, -1, { sy: 0.55 }); eyeRound(g, 1, { sy: 0.55 }); brows(g, [-0.04, -0.62], [-0.04, 0.62]); mouthOpen(g, 0.11, false, false); steam(g); vein(g); }],
  ['Disgusted', 'Sick', (g) => { eyeRound(g, -1, { sy: 0.5 }); eyeRound(g, 1, { r: 0.9 }); brows(g, [-0.03, -0.32], [0.06, -0.1]); mouthWavy(g, { rot: -0.18, dx: -0.02 }); }],
  ['Sleepy', 'White', (g) => { eyeLine(g, -1, { rot: 0.08, dy: -0.01 }); eyeLine(g, 1, { rot: -0.08, dy: -0.01 }); mouthO(g, 0.035, 0.045, -0.02); zzz(g); }],
];

function buildCloud(name, tint, faceFn) {
  const g = new THREE.Group(); g.name = `Cloud_${name}`;
  const body = new THREE.Mesh(BODY, BODY_MAT[tint]); body.name = 'Body'; g.add(body);
  faceFn(g);
  return g;
}

// ---------- export ----------
const exportGLB = (scene, file) => new Promise((res, rej) => new GLTFExporter().parse(scene, (r) => { fs.writeFileSync(file, Buffer.from(r)); res(); }, rej, { binary: true }));

const all = new THREE.Scene();
const COLS = 5, DX = 3.2, DY = 2.9;
EMOTIONS.forEach(([name, tint, fn], i) => {
  const c = buildCloud(name, tint, fn);
  c.position.set((i % COLS - (COLS - 1) / 2) * DX, -Math.floor(i / COLS) * DY, 0);
  all.add(c);
});
await exportGLB(all, `${OUT}/cloud-emotions.glb`);

const calm = new THREE.Scene();
calm.add(buildCloud(...EMOTIONS[0]));
await exportGLB(calm, `${OUT}/cloud.glb`);
fs.writeFileSync(`${OUT}/cloud.obj`, new OBJExporter().parse(calm));
fs.writeFileSync(`${OUT}/emotions.json`, JSON.stringify(EMOTIONS.map(([n, t], i) => ({ name: n, node: `Cloud_${n}`, tint: t, col: i % COLS, row: Math.floor(i / COLS) })), null, 2));
console.log('ok', EMOTIONS.length, 'emotions');
