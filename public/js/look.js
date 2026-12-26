// The assistant's eyes (server/look.js). When the server asks, this page draws a view of the world
// with its own renderer (a camera of its own, not the player's), copies it from the canvas, marks
// the objects with outlines and id labels, and sends it back as a JPEG in pieces. The player's own
// picture is drawn again in the same task, so nothing flickers on screen.

import * as THREE from 'three';
import { allInstances } from './instcull.js';
import { updateTweens } from './fx.js';

const MAX_W = 1024; // pixels: about 800 image tokens at 16:9
const PART = 56_000; // base64 characters per message (the socket takes 64 KB)
const MAX_BYTES = 420_000;
const SETTLE_MS = 900; // after the last world change (grow-in animations)
const WAIT_MS = 12_000; // for models to load
const D2R = Math.PI / 180;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A color per id, stable across looks. */
function hue(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return `hsl(${h % 360} 90% 62%)`;
}

/** The object's bounds in its own frame (all meshes, as drawn now). */
function localBox(root) {
  const box = new THREE.Box3();
  const inv = new THREE.Matrix4().copy(root.matrixWorld).invert();
  const m = new THREE.Matrix4();
  const b = new THREE.Box3();
  root.traverse((o) => {
    if (!o.isMesh || !o.visible || !o.geometry) return;
    if (!o.geometry.boundingBox) o.geometry.computeBoundingBox();
    b.copy(o.geometry.boundingBox).applyMatrix4(m.multiplyMatrices(inv, o.matrixWorld));
    box.union(b);
  });
  return box.isEmpty() ? null : box;
}

/** A round number of meters for grid lines: about `n` across `span`. */
function niceStep(span, n = 10) {
  const raw = span / n;
  const p = 10 ** Math.floor(Math.log10(raw));
  return [1, 2, 5, 10].map((k) => k * p).find((s) => s >= raw) ?? raw;
}

/**
 * createLook({ renderer, scene, entities, env, send, redraw, hide }) -> { handle(msg), noteOp() }
 * redraw: draws the player's own view again (main.js: the post pipeline). hide: objects to leave
 * out of the picture (the assistant's orb).
 */
export function createLook({ renderer, scene, entities, env, send, redraw, hide = [] }) {
  let lastOp = 0;
  let busy = false;

  const viewsFor = (v, cx, cz) => {
    const wanted = new Set(v.ids ?? []);
    const out = [];
    for (const view of entities.views.values()) {
      const e = view.entity;
      if (!e || e.kind !== 'object' || e.template) continue;
      const p = view.object?.position;
      if (!p) continue;
      const near = Math.hypot(p.x - cx, p.z - cz) < v.radius + 25;
      if (wanted.has(e.id) || near) out.push({ view, e, wanted: wanted.has(e.id) });
    }
    return out;
  };

  /** Waits (bounded) until the models in view have loaded and the last change has settled. */
  async function settle(list) {
    const t0 = performance.now();
    let woken = 0;
    for (const { view } of list) {
      if (view.lazy?.state === 'dormant' && woken < 24) {
        view.lazy.wake();
        woken++;
      }
    }
    while (performance.now() - t0 < WAIT_MS) {
      const loading = list.some(({ view }) => view.lazy && (view.lazy.state === 'loading' || view.lazy.state === 'dormant'));
      if (!loading && performance.now() - lastOp > SETTLE_MS) break;
      await sleep(150);
    }
    // Grow-in and glide animations to their end: in a tab in the background (no animation frames)
    // or at a low frame rate they would still be tiny or on their way.
    updateTweens(2);
    for (const view of entities.views.values()) if (view.kind === 'scatter' && view.animating) view.update?.(5, 0, null);
  }

  function makeCamera(v, aspect, frame) {
    const [cx, cy, cz] = v.center;
    if (v.mode === 'top') {
      // Half the picture's height in meters: the area's depth, or its width over the aspect.
      const half = Math.max(frame.hz ?? frame.radius, (frame.hx ?? frame.radius) / aspect) * 1.08;
      // In a room with a ceiling the camera sits just under it: what is above is not drawn.
      const cut = v.room?.cut ?? null;
      const y = cut ?? frame.top + 60;
      const cam = new THREE.OrthographicCamera(-half * aspect, half * aspect, half, -half, cut ? 0.01 : 0.1, cut ? cut - v.room.floor + 50 : 4000);
      cam.position.set(cx, y, cz);
      cam.up.set(0, 0, -1); // north up, east right
      cam.lookAt(cx, y - 1, cz);
      cam.updateMatrixWorld();
      return { cam, half };
    }
    if (v.mode === 'player' && v.eye) {
      const cam = new THREE.PerspectiveCamera(65, aspect, 0.2, 60000);
      cam.position.set(...v.eye.p);
      cam.rotation.order = 'YXZ';
      cam.rotation.set(v.eye.pitch ?? 0, v.eye.yaw ?? 0, 0);
      cam.updateMatrixWorld();
      return { cam };
    }
    if (v.room) {
      // Inside a room: from its corner on the side asked for, at a standing eye height, across the room.
      const r = v.room;
      const u = [Math.cos(r.yaw), -Math.sin(r.yaw)], w = [Math.sin(r.yaw), Math.cos(r.yaw)];
      const [dx, dz] = v.dir ?? [0.7, 0.7];
      const a = dx * u[0] + dz * u[1], b = dx * w[0] + dz * w[1];
      const lx = (Math.sign(a) || 1) * Math.max(0, r.hw - 0.3), lz = (Math.sign(b) || 1) * Math.max(0, r.hd - 0.3);
      const eye = r.floor + Math.min(2.1, r.cut ? r.cut - r.floor - 0.25 : 2.1);
      const cam = new THREE.PerspectiveCamera(78, aspect, 0.05, 2000);
      cam.position.set(r.x + u[0] * lx + w[0] * lz, eye, r.z + u[1] * lx + w[1] * lz);
      cam.lookAt(r.x - (u[0] * lx + w[0] * lz) * 0.2, r.floor + 0.5, r.z - (u[1] * lx + w[1] * lz) * 0.2);
      cam.updateMatrixWorld();
      return { cam };
    }
    const fov = 45;
    const cam = new THREE.PerspectiveCamera(fov, aspect, 0.1, 30000);
    const r = frame.radius;
    const fit = Math.min(fov, fov * aspect) / 2; // the narrower angle of view
    const dist = Math.max(3, (r / Math.sin(fit * D2R)) * 1.02);
    const e = (v.elev ?? 35) * D2R;
    const [dx, dz] = v.dir ?? [0.7, 0.7];
    cam.position.set(frame.cx + dx * Math.cos(e) * dist, frame.cy + Math.sin(e) * dist, frame.cz + dz * Math.cos(e) * dist);
    cam.lookAt(frame.cx, frame.cy, frame.cz);
    cam.near = Math.max(0.05, dist - r * 3);
    cam.far = dist + r * 4 + 2000;
    cam.updateProjectionMatrix();
    cam.updateMatrixWorld();
    return { cam };
  }

  async function shoot(v) {
    const t0 = performance.now();
    const [cx, cy, cz] = v.center;
    let list = viewsFor(v, cx, cz);
    await settle(list);
    list = viewsFor(v, cx, cz);
    // Frame what was asked for from what is drawn (the server's sizes are estimates).
    const frame = { cx, cy, cz, radius: v.radius, top: cy + 2 };
    const boxes = new Map();
    const world = new THREE.Box3();
    for (const item of list) {
      item.view.object.updateMatrixWorld(true);
      const lb = localBox(item.view.object);
      if (!lb) continue;
      boxes.set(item.e.id, lb);
      const wb = lb.clone().applyMatrix4(item.view.object.matrixWorld);
      if (item.wanted) world.union(wb);
      frame.top = Math.max(frame.top, wb.max.y);
    }
    if (!world.isEmpty() && v.ids?.length) {
      const c = world.getCenter(new THREE.Vector3());
      const s = world.getSize(new THREE.Vector3());
      frame.cx = c.x, frame.cy = c.y, frame.cz = c.z;
      frame.radius = Math.max(1.5, 0.5 * (v.mode === 'top' ? Math.hypot(s.x, s.z) : s.length()) * 1.05);
      frame.hx = Math.max(1.5, s.x / 2 + 0.4), frame.hz = Math.max(1.5, s.z / 2 + 0.4);
    }
    const canvas = renderer.domElement;
    const aspect = canvas.width / canvas.height;
    const { cam, half } = makeCamera({ ...v, center: [frame.cx, frame.cy, frame.cz] }, aspect, frame);
    const W = Math.min(MAX_W, canvas.width), H = Math.round(W / aspect);
    const out = document.createElement('canvas');
    out.width = W;
    out.height = H;
    const ctx = out.getContext('2d');

    // Draw it and copy it in the same task, then draw the player's view again.
    const hidden = hide.filter((o) => o.visible);
    for (const o of hidden) o.visible = false;
    try {
      env.update?.(0, cam.position);
      allInstances(() => {
        renderer.setRenderTarget?.(null);
        renderer.render(scene, cam);
        ctx.drawImage(canvas, 0, 0, W, H);
      });
    } finally {
      for (const o of hidden) o.visible = true;
      try {
        redraw?.();
      } catch {}
    }

    // Outlines, labels, and for the top view a grid, a scale bar and north.
    const project = (p) => {
      const q = p.clone().project(cam);
      return [(q.x * 0.5 + 0.5) * W, (-q.y * 0.5 + 0.5) * H, q.z];
    };
    let grid = null;
    if (v.mode === 'top') {
      const span = 2 * (half ?? frame.radius);
      grid = niceStep(span, 10);
      const pxPerM = H / span;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,0.18)';
      ctx.lineWidth = 1;
      const x0 = Math.floor((frame.cx - span) / grid) * grid, z0 = Math.floor((frame.cz - span) / grid) * grid;
      for (let x = x0; x <= frame.cx + span; x += grid) {
        const [px] = project(new THREE.Vector3(x, frame.top, frame.cz));
        ctx.beginPath(), ctx.moveTo(px, 0), ctx.lineTo(px, H), ctx.stroke();
      }
      for (let z = z0; z <= frame.cz + span; z += grid) {
        const [, py] = project(new THREE.Vector3(frame.cx, frame.top, z));
        ctx.beginPath(), ctx.moveTo(0, py), ctx.lineTo(W, py), ctx.stroke();
      }
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(10, H - 34, grid * pxPerM + 64, 24);
      ctx.fillStyle = '#fff';
      ctx.fillRect(16, H - 24, grid * pxPerM, 4);
      ctx.font = '13px sans-serif';
      ctx.fillText(`${grid} m`, 22 + grid * pxPerM, H - 17);
      ctx.fillStyle = 'rgba(0,0,0,0.55)';
      ctx.fillRect(W - 40, 10, 30, 34);
      ctx.fillStyle = '#fff';
      ctx.font = 'bold 14px sans-serif';
      ctx.fillText('N', W - 30, 26);
      ctx.fillText('↑', W - 30, 40);
      ctx.restore();
    }
    const inView = [], loading = [];
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const taken = [];
    const labelled = list.sort((a, b) => b.wanted - a.wanted).slice(0, 60);
    for (const { view, e, wanted } of labelled) {
      if (view.lazy && view.lazy.state !== 'loaded') {
        if (wanted) loading.push(e.id);
        continue;
      }
      const lb = boxes.get(e.id);
      if (!lb) continue;
      const wb = lb.clone().applyMatrix4(view.object.matrixWorld);
      if (!frustum.intersectsBox(wb)) continue;
      inView.push(e.id);
      if (!v.labels || inView.length > 45) continue;
      const pts = [];
      for (let i = 0; i < 8; i++) pts.push(project(new THREE.Vector3(i & 1 ? lb.max.x : lb.min.x, i & 2 ? lb.max.y : lb.min.y, i & 4 ? lb.max.z : lb.min.z).applyMatrix4(view.object.matrixWorld)));
      if (pts.some((p) => p[2] > 1)) continue; // behind the camera
      const color = hue(e.id);
      ctx.save();
      ctx.strokeStyle = color;
      ctx.globalAlpha = wanted ? 0.9 : 0.5;
      ctx.lineWidth = wanted ? 1.6 : 1;
      ctx.beginPath();
      for (const [a, b] of [[0, 1], [1, 3], [3, 2], [2, 0], [4, 5], [5, 7], [7, 6], [6, 4], [0, 4], [1, 5], [2, 6], [3, 7]]) {
        ctx.moveTo(pts[a][0], pts[a][1]);
        ctx.lineTo(pts[b][0], pts[b][1]);
      }
      ctx.stroke();
      // The label above the middle of its top, moved down when it would cover another one.
      // A big thing (a room around the others) is labelled at its corner, not over what is inside it.
      const minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0])), minY = Math.min(...pts.map((p) => p[1]));
      const big = maxX - minX > 0.35 * W;
      const top = big ? [minX + 4, minY + 22] : project(new THREE.Vector3((lb.min.x + lb.max.x) / 2, lb.max.y, (lb.min.z + lb.max.z) / 2).applyMatrix4(view.object.matrixWorld));
      ctx.font = '12px sans-serif';
      const text = e.id.length > 26 ? `${e.id.slice(0, 25)}…` : e.id;
      const tw = ctx.measureText(text).width + 8;
      let lx = Math.min(W - tw - 2, Math.max(2, big ? top[0] : top[0] - tw / 2)), ly = Math.min(H - 18, Math.max(2, top[1] - 20));
      for (let k = 0; k < 6 && taken.some((r) => lx < r[0] + r[2] && lx + tw > r[0] && ly < r[1] + 16 && ly + 16 > r[1]); k++) ly += 17;
      taken.push([lx, ly, tw]);
      ctx.globalAlpha = 0.8;
      ctx.fillStyle = '#000';
      ctx.fillRect(lx, ly, tw, 16);
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.fillText(text, lx + 4, ly + 12);
      ctx.restore();
    }

    // JPEG, smaller if it has to be.
    let blob = null;
    for (const q of [0.82, 0.68, 0.55, 0.42]) {
      blob = await new Promise((r) => out.toBlob(r, 'image/jpeg', q));
      if (blob && blob.size <= MAX_BYTES) break;
    }
    if (!blob || blob.size > MAX_BYTES) throw new Error('the picture would not get small enough');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    const data = btoa(bin);
    const info = { in_view: inView, loading, grid, renderer: renderer.isWebGPURenderer ? (renderer.backend?.isWebGLBackend ? 'webgpu-webgl2' : 'webgpu') : 'webgl', ms: Math.round(performance.now() - t0), w: W, h: H };
    return { data, info };
  }

  return {
    /** The world changed (main.js, every op): looks wait a moment for it to settle. */
    noteOp() {
      lastOp = performance.now();
    },
    async handle(m) {
      if (!m?.id || !m.view) return;
      if (busy) return send({ t: 'look_result', id: m.id, error: 'this browser is busy with another look' });
      busy = true;
      try {
        const { data, info } = await shoot(m.view);
        const n = Math.ceil(data.length / PART);
        for (let i = 0; i < n; i++) send({ t: 'look_result', id: m.id, i, n, data: data.slice(i * PART, (i + 1) * PART), ...(i === 0 ? { info } : {}) });
      } catch (err) {
        console.warn('[look]', err);
        send({ t: 'look_result', id: m.id, error: String(err?.message ?? err).slice(0, 200) });
      } finally {
        busy = false;
      }
    },
  };
}
