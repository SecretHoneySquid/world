// Crotch skinning in deep hip flexion (MakeHuman characters, character.js).
//
// The problem: MakeHuman's skin weights put the front of the crotch (the pubic area, down to
// between the thighs) mostly on the pelvis bone, while the inner thighs around it blend pelvis
// and thigh. Linear blend skinning carries those neighbours up and forward with the thighs when
// the hips flex far against the pelvis, and the pelvis-only crotch is left behind: it hangs down
// and back between the thighs like a lump, seen from behind, under shorts and trousers too.
// Character Creator and Mixamo rigs share the crotch between both thighs and do not show it.
// (The dances showed it on MakeHuman because retarget() tipped its pelvis ~30 degrees too far
// forward, flexing the hips to 140-170 degrees; anim-core.js PELVIS_FIX. Since then the dances
// reach ~105-135 and this is a safety net for deeper poses.)
//
// The fix, driven helper bones (no shader changes, no per-vertex work per frame):
//  - Per character, whenever its shape or clothes change: in a smooth zone around the crotch,
//    measured on the shaped body (from its refitted hip joints and its own crotch depth), pelvis
//    weight moves onto three extra bones appended after the skeleton's bones (CROTCH_BONE: the
//    whole fold; two with part of it, for vertices whose four influence slots are taken). Each
//    character's body and clothes get their own copy of the skin weights for it (only vertices
//    near the crotch are touched). Clothes take the body's share under them (through their
//    fitting references), so they keep moving with the skin. No other weight changes.
//  - Per character: those bones are children of the pelvis (the thighs' parent) whose rest frame
//    IS the pelvis' (same inverse bind matrix). They drive themselves in updateMatrix (whenever
//    three.js updates the world matrices): while the thighs' mean flexion against the pelvis
//    stays under CROTCH_FIX.from they sit exactly on the pelvis, so standing, walking and running
//    deform exactly as before; past it they turn about the hip joints' axis (eased in up to
//    CROTCH_FIX.max), so the front of the crotch folds in with the thighs instead of sticking
//    out. (Sitting on a chair, ~107 degrees on MakeHuman, stays under it.)
//  - Standard skinning does the rest: WebGPU and WebGL alike, shadows, motion vectors, soft
//    tissue (soft.js sees the bones as part of the pelvis).
// ?skinfix=0 keeps the bones on the pelvis (the old deformation, for comparisons).

import * as THREE from 'three';

const params = new URLSearchParams(globalThis.location?.search ?? '');

/**
 * Tunables. The fold (degrees): none while the thighs' mean flexion against the pelvis stays
 * under `from`, eased in to `max` at `full` (read every frame; on: false keeps the helpers on the
 * pelvis, the old deformation). zone: the crotch mask's smoothstep edges in hip-joint widths
 * (crotchZone; read when the body data loads).
 */
export const CROTCH_FIX = {
  on: params.get('skinfix') !== '0',
  from: 110,
  full: 145,
  max: 45,
  zone: { lat: [0.2, 0.5], top: [-0.3, 0.08], bottom: [-1.2, -0.9], back: [-0.3, 0.15], front: [0.6, 0.9] },
};

/** The helper bones' name (no humanoid part matches it: anim-core.js mapRig ignores them). */
export const CROTCH_BONE = 'skinfix_crotch';

/**
 * The helpers' share of the fold: the first takes all of it (vertices blend it with the pelvis
 * by their own weights); the others take part of it, for vertices whose four influences are all
 * in use: they hand over their whole pelvis slot to the nearest one.
 */
export const CROTCH_PARTS = [1, 2 / 3, 1 / 3];

const sm = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Share of the pelvis weight that moves to the helpers at a bind-pose point, in units of the hip
 * joints' distance hw from their midpoint: lx to the left, uy up, fz forward; `low`: the crotch's
 * lowest point (uy; -0.72 on the base body). The front of the crotch, between the thighs, under
 * the hip joints, fading out just behind their axis (turning about it, what lies further back
 * would swing down: the perineum and the buttocks stay with the pelvis).
 */
export function crotchZone(lx, uy, fz, low = -0.72) {
  const Z = CROTCH_FIX.zone, deeper = low + 0.72; // (the bottom edge follows the crotch's depth)
  const lat = 1 - sm(Z.lat[0], Z.lat[1], Math.abs(lx));
  if (lat <= 0) return 0;
  const vert = (1 - sm(Z.top[0], Z.top[1], uy)) * sm(Z.bottom[0] + deeper, Z.bottom[1] + deeper, uy);
  if (vert <= 0) return 0;
  return lat * vert * sm(Z.back[0], Z.back[1], fz) * (1 - sm(Z.front[0], Z.front[1], fz));
}

/**
 * The body frame in bind space from the bind positions of the hip joints and a point up the
 * spine (neck): { Hm, L, U, F, hw }.
 */
export function bindFrame(thighL, thighR, top) {
  const Hm = thighL.clone().add(thighR).multiplyScalar(0.5);
  const L = thighL.clone().sub(thighR);
  const hw = L.length();
  const U = top.clone().sub(Hm).normalize();
  L.addScaledVector(U, -L.dot(U)).normalize();
  const F = new THREE.Vector3().crossVectors(L, U);
  return { Hm, L, U, F, hw };
}

const bindPos = (inverse) => new THREE.Vector3().setFromMatrixPosition(new THREE.Matrix4().copy(inverse).invert());

/**
 * MakeHuman's body (body.glb, loaded once): which bones the fix uses, and the vertices it may
 * ever touch (a generous region around the crotch of the base mesh; reshaped bodies stay within
 * it). Weights are not changed here (crotchFit, per character). Returns { index (the first
 * helper's bone index: skeleton.bones.length), pelvis, legL, legR, top, near } or null.
 */
export function crotchBody(body) {
  const sk = body.skeleton;
  const at = (name) => sk.bones.findIndex((b) => b.name === name);
  const pelvis = at('pelvis'), legL = at('thigh_l'), legR = at('thigh_r');
  let top = at('neck_01');
  if (top < 0) top = at('spine_03');
  if (pelvis < 0 || legL < 0 || legR < 0 || top < 0 || sk.bones[legL].parent !== sk.bones[pelvis] || sk.bones[legR].parent !== sk.bones[pelvis]) return null;
  const { Hm, L, U, F, hw } = bindFrame(bindPos(sk.boneInverses[legL]), bindPos(sk.boneInverses[legR]), bindPos(sk.boneInverses[top]));
  const pos = body.geometry.attributes.position, n = pos.count;
  const near = [];
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.fromBufferAttribute(pos, i).applyMatrix4(body.bindMatrix).sub(Hm);
    const lx = v.dot(L) / hw, uy = v.dot(U) / hw, fz = v.dot(F) / hw;
    if (Math.abs(lx) < 0.9 && uy < 0.4 && uy > -1.9 && fz > -0.8 && fz < 1.4) near.push(i);
  }
  return { index: sk.bones.length, pelvis, legL, legR, top, near: Int32Array.from(near) };
}

const skins = new WeakMap(); // mesh -> { si0, sw0 (the shared originals), near, share }

/**
 * Gives a mesh of a character its own skin weights (copies of the shared ones, kept as the
 * originals crotchFit starts from), for the crotch fix.
 */
export function crotchSkin(mesh) {
  const g = mesh.geometry, si = g.attributes.skinIndex, sw = g.attributes.skinWeight;
  if (!si || !sw || skins.has(mesh)) return;
  const copy = (a) => new THREE.BufferAttribute(a.array.slice(), a.itemSize, a.normalized);
  g.setAttribute('skinIndex', copy(si));
  g.setAttribute('skinWeight', copy(sw));
  skins.set(mesh, { si0: si.array, sw0: sw.array, near: null, share: null });
}

/**
 * The crotch zone measured on a character's shaped body, its weights moved (crotchSkin copies,
 * from their originals): `pos` the body's vertex positions and `heads` (thigh_l, thigh_r, top)
 * in the body mesh's frame; `proxies` [{ mesh, fit }] (fitted clothes: the body's share under
 * them, through their references). A few thousand vertices at most; when the shape changes.
 * Marks the attributes it changed for upload.
 */
export function crotchFit(crotch, body, pos, heads, proxies) {
  const B = skins.get(body);
  if (!crotch || !B) return;
  const { Hm, L, U, F, hw } = bindFrame(heads[0], heads[1], heads[2]);
  const near = crotch.near;
  const lx = new Float32Array(near.length), uy = new Float32Array(near.length), fz = new Float32Array(near.length);
  // the crotch's own depth: the lowest point between the legs, front of the hip axis to just behind
  let low = -0.72;
  for (let c = 0; c < near.length; c++) {
    const i = near[c];
    const x = pos[3 * i] - Hm.x, y = pos[3 * i + 1] - Hm.y, z = pos[3 * i + 2] - Hm.z;
    lx[c] = (x * L.x + y * L.y + z * L.z) / hw;
    uy[c] = (x * U.x + y * U.y + z * U.z) / hw;
    fz[c] = (x * F.x + y * F.y + z * F.z) / hw;
  }
  let found = Infinity;
  for (let c = 0; c < near.length; c++) if (Math.abs(lx[c]) < 0.08 && fz[c] > -0.3 && fz[c] < 0.5 && uy[c] < found) found = uy[c];
  if (Number.isFinite(found)) low = Math.max(-1.4, Math.min(-0.4, found));
  const share = (B.share ??= new Float32Array(pos.length / 3));
  share.fill(0);
  const want = new Float32Array(near.length);
  for (let c = 0; c < near.length; c++) want[c] = crotchZone(lx[c], uy[c], fz[c], low);
  restore(body, near);
  const moved = moveWeights(body.geometry.attributes.skinIndex, body.geometry.attributes.skinWeight, want, crotch.pelvis, crotch.index, false, near);
  for (let c = 0; c < near.length; c++) share[near[c]] = moved[c];
  for (const { mesh, fit } of proxies) {
    const P = skins.get(mesh);
    if (!P || !fit?.hasRefs) continue;
    const { ri, rw } = fit;
    if (!P.near) {
      // the vertices hanging on the body's region (once per proxy)
      const inNear = new Uint8Array(pos.length / 3);
      for (const i of near) inNear[i] = 1;
      const list = [];
      for (let k = 0; k < rw.length / 3; k++) if (inNear[ri[3 * k]] || inNear[ri[3 * k + 1]] || inNear[ri[3 * k + 2]]) list.push(k);
      P.near = Int32Array.from(list);
    }
    const w = new Float32Array(P.near.length);
    for (let c = 0; c < P.near.length; c++) {
      const k = P.near[c];
      let s = 0;
      for (let j = 0; j < 3; j++) s += rw[3 * k + j] * share[ri[3 * k + j]];
      w[c] = Math.max(0, Math.min(1, s));
    }
    restore(mesh, P.near);
    moveWeights(mesh.geometry.attributes.skinIndex, mesh.geometry.attributes.skinWeight, w, crotch.pelvis, crotch.index, true, P.near);
  }
}

/** A crotchSkin mesh's weights back to the originals at these vertices. */
function restore(mesh, list) {
  const S = skins.get(mesh), g = mesh.geometry;
  const si = g.attributes.skinIndex.array, sw = g.attributes.skinWeight.array;
  for (const i of list) for (let k = 0; k < 4; k++) (si[4 * i + k] = S.si0[4 * i + k]), (sw[4 * i + k] = S.sw0[4 * i + k]);
}

/**
 * Moves `share[c]` of vertex list[c]'s pelvis weight to the helpers from bone index `helper` (a
 * fraction of the pelvis weight for the body; for clothes, `absolute`: that much weight, at most
 * the pelvis'): onto the full helper where an influence slot is free, else the whole pelvis slot
 * onto the partial helper nearest that fraction (CROTCH_PARTS). Nothing else changes: the
 * helpers are the pelvis until the hips flex far. Returns the weight moved per listed vertex,
 * as at the full fold.
 */
function moveWeights(si, sw, share, pelvis, helper, absolute, list) {
  const moved = new Float32Array(list.length);
  const w = [0, 0, 0, 0], b = [0, 0, 0, 0];
  for (let c = 0; c < list.length; c++) {
    const i = list[c], s = share[c];
    if (!(s > 0.002)) continue;
    let p = -1, free = -1;
    for (let k = 0; k < 4; k++) {
      w[k] = sw.getComponent(i, k);
      b[k] = si.getComponent(i, k);
      if (w[k] > 0 && b[k] === pelvis) p = k;
      else if (!(w[k] > 0) && free < 0) free = k;
    }
    if (p < 0) continue;
    let m = Math.min(w[p], absolute ? s : s * w[p]);
    if (!(m > 0)) continue;
    if (free >= 0) {
      w[p] -= m;
      w[free] = m;
      b[free] = helper;
    } else {
      // the whole pelvis slot onto the partial helper nearest the share
      const f = m / w[p];
      if (f < CROTCH_PARTS[CROTCH_PARTS.length - 1] / 2) continue;
      let j = 0;
      for (let k = 1; k < CROTCH_PARTS.length; k++) if (Math.abs(CROTCH_PARTS[k] - f) < Math.abs(CROTCH_PARTS[j] - f)) j = k;
      m = w[p] * CROTCH_PARTS[j];
      b[p] = helper + j;
    }
    for (let k = 0; k < 4; k++) {
      sw.setComponent(i, k, w[k]);
      si.setComponent(i, k, b[k]);
    }
    moved[c] = m;
  }
  sw.needsUpdate = true;
  si.needsUpdate = true;
  return moved;
}

/**
 * A character's helper bones (CROTCH_PARTS order): children of `pelvis` (the thighs' parent), at
 * rest exactly on it. Takes the skeleton's rest pose as it is now (bind pose): the body frame
 * `top` (a bone up the spine) gives up and forward. Their inverse bind matrices are the pelvis'
 * (see character.js). Always returns them (the weights point at them), driven when the thighs
 * have knee bones.
 */
export function crotchHelpers(pelvis, thighL, thighR, top) {
  return CROTCH_PARTS.map((part, j) => crotchHelper(pelvis, thighL, thighR, top, part, j ? `${CROTCH_BONE}_${j}` : CROTCH_BONE));
}

function crotchHelper(pelvis, thighL, thighR, top, part, name) {
  const bone = new THREE.Bone();
  bone.name = name;
  pelvis.add(bone);
  // up / forward / left of the body in the pelvis' local frame (rotations stay with refits)
  pelvis.updateWorldMatrix(true, true);
  const w = (o) => o.getWorldPosition(new THREE.Vector3());
  const f = bindFrame(w(thighL), w(thighR), w(top));
  const toLocal = pelvis.getWorldQuaternion(new THREE.Quaternion()).invert();
  const axes = { L: f.L.applyQuaternion(toLocal), U: f.U.applyQuaternion(toLocal), F: f.F.applyQuaternion(toLocal) };
  const kneeL = thighL.children.find((c) => c.isBone), kneeR = thighR.children.find((c) => c.isBone);
  if (!kneeL || !kneeR) return bone; // (stays on the pelvis)
  const d = new THREE.Vector3(), q = new THREE.Quaternion(), pivot = new THREE.Vector3();
  // flexion of one thigh in the pelvis' frame (degrees, + = knee forward)
  const flex = (thigh, knee) => {
    d.copy(knee.position).applyQuaternion(thigh.quaternion);
    return (Math.atan2(d.dot(axes.F), -d.dot(axes.U)) * 180) / Math.PI;
  };
  bone.userData.crotch = { flex: 0, turn: 0 };
  bone.updateMatrix = function () {
    let turn = 0;
    if (CROTCH_FIX.on) {
      // eased in with the thighs' mean flexion, from `from` to `full`
      const phi = (flex(thighL, kneeL) + flex(thighR, kneeR)) / 2;
      turn = phi > CROTCH_FIX.from ? part * CROTCH_FIX.max * sm(CROTCH_FIX.from, CROTCH_FIX.full, phi) : 0;
      this.userData.crotch.flex = phi;
    }
    this.userData.crotch.turn = turn;
    if (turn > 0) {
      // about the hip joints' axis: position = pivot - R * pivot
      pivot.copy(thighL.position).add(thighR.position).multiplyScalar(0.5);
      q.setFromAxisAngle(axes.L, (-turn * Math.PI) / 180);
      this.quaternion.copy(q);
      this.position.copy(pivot).sub(d.copy(pivot).applyQuaternion(q));
    } else {
      this.quaternion.identity();
      this.position.set(0, 0, 0);
    }
    this.matrix.compose(this.position, this.quaternion, this.scale);
    this.matrixWorldNeedsUpdate = true;
  };
  return bone;
}
