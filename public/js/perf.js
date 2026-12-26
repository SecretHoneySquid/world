// Performance overlay and frame timing (F3 or ` toggles it; "/perf" in the chat; window.__world.perf).
//
//   FPS and frame time; CPU time of each part of the frame (main.js marks them with lap()); GPU time
//   where the browser can measure it (WebGPU timestamp queries, WebGL's EXT_disjoint_timer_query);
//   draw calls, triangles, textures and GPU memory from the renderer; lights; physics and script time;
//   and the heaviest things in the world: per entity, its draw calls and triangles (in view and in
//   all), shadow casters and lights, sorted by an estimated cost. measureEntities() measures the real
//   cost of the top ones by hiding each for a few frames.
//
// Dynamic resolution (DynRes below) lowers the render scale when the GPU cannot hold about 60 fps,
// and raises it again when there is room. On by default; "/perf auto off" (kept in localStorage
// world.dynres) or ?dynres=0 turns it off.

import * as THREE from 'three';

const WINDOW_MS = 500; // averages over this much time
const CENSUS_MS = 1000; // the heaviest-things list is refreshed this often while the overlay shows

export class Perf {
  constructor({ renderer, scene, camera, entities, post, gpu, tick = null }) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.entities = entities;
    this.post = post;
    this.gpu = !!gpu; // WebGPURenderer (WebGPU or its WebGL2 fallback)
    this.tick = tick; // runs one frame by hand (measureEntities, when no requestAnimationFrame runs)
    this.physics = null; // set by main.js once physics has loaded
    this.scripts = null;
    this.frames = []; // { t, interval, cpu, sections, draws, tris }
    this.sections = {};
    this.lastLap = 0;
    this.t0 = 0;
    this.lastEnd = 0;
    this.frameNo = 0;
    this.gpuSamples = []; // { t, ms }
    this.gpuMs = null;
    this.visible = false;
    this.measuring = false;
    this.census = null;
    this.censusAt = -Infinity;
    this.waiters = [];
    // The classic WebGLRenderer resets its counters on every render() call, and post-processing
    // renders several times a frame: counted per frame here instead.
    if (!this.gpu) renderer.info.autoReset = false;
    this.#initGpuTimer();
    this.dynres = new DynRes(this);
    this.el = null;
  }

  // ---- frame timing (main.js) ------------------------------------------------------------------

  /** Start of a frame. */
  begin() {
    const now = performance.now();
    this.t0 = this.lastLap = now;
    for (const k in this.sections) this.sections[k] = 0;
    this.renderer.info.reset();
  }

  /** The time since the last lap (or begin) counts toward `name`. */
  lap(name) {
    const now = performance.now();
    this.sections[name] = (this.sections[name] ?? 0) + (now - this.lastLap);
    this.lastLap = now;
  }

  /** Around the render call: GPU timer (WebGL), then render CPU time. */
  renderStart() {
    this.lap('update');
    if (this.timing && this.glTimer && !this.glTimer.active) {
      const t = this.glTimer;
      const q = t.free.pop() ?? t.gl.createQuery();
      t.gl.beginQuery(t.ext.TIME_ELAPSED_EXT, q);
      t.active = q;
    }
  }

  renderEnd() {
    if (this.glTimer?.active) {
      const t = this.glTimer;
      t.gl.endQuery(t.ext.TIME_ELAPSED_EXT);
      t.pending.push(t.active);
      t.active = null;
    }
    this.lap('render');
    // Read back every frame while the overlay shows or a measurement runs; for dynamic resolution
    // alone every third frame is enough (each read-back is a small copy and a buffer map).
    if (this.timing && this.gpuTimestamps && (this.visible || this.measuring || this.frameNo % 3 === 0)) {
      this.renderer.resolveTimestampsAsync('render').then((ms) => typeof ms === 'number' && ms > 0 && this.#gpuSample(ms)).catch(() => {});
    }
  }

  /** End of a frame. */
  end() {
    const now = performance.now();
    const info = this.renderer.info.render;
    const f = {
      t: now,
      interval: this.lastEnd ? now - this.lastEnd : 0,
      cpu: now - this.t0,
      sections: { ...this.sections },
      draws: this.gpu ? info.drawCalls : info.calls,
      tris: info.triangles,
    };
    this.lastEnd = now;
    this.frameNo++;
    this.frames.push(f);
    while (this.frames.length && now - this.frames[0].t > Math.max(WINDOW_MS, 2000)) this.frames.shift();
    this.#pollGlTimer();
    this.dynres.update(now);
    if (this.visible && now - (this.drawnAt ?? 0) > 250) {
      try {
        this.#draw(now);
      } catch (err) {
        // The overlay must never stop the frame loop.
        console.warn('[perf] overlay', err);
        this.drawnAt = now + 5000;
      }
    }
    if (this.waiters.length) for (const w of this.waiters.splice(0)) w();
  }

  /** Measure GPU time? While the overlay shows, while measuring, and for dynamic resolution. */
  get timing() {
    const on = this.visible || this.measuring || this.dynres.wantsTiming;
    if (this.gpuTimestamps !== undefined && this.renderer.backend) this.renderer.backend.trackTimestamp = on && this.gpuTimestamps;
    return on;
  }

  #initGpuTimer() {
    if (this.gpu) {
      // WebGPU timestamp queries (the device has the feature when the adapter offers it: three asks
      // for every feature). Switched on only while something reads them.
      const b = this.renderer.backend;
      this.gpuTimestamps = !!(b && !b.isWebGLBackend && b.device?.features?.has('timestamp-query'));
      if (b) b.trackTimestamp = false;
      return;
    }
    try {
      const gl = this.renderer.getContext();
      const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
      if (ext) this.glTimer = { gl, ext, active: null, pending: [], free: [] };
    } catch {
      /* no GPU timing */
    }
  }

  #pollGlTimer() {
    const t = this.glTimer;
    if (!t?.pending.length) return;
    const { gl, ext } = t;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (t.pending.length) {
      const q = t.pending[0];
      if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
      const ns = gl.getQueryParameter(q, gl.QUERY_RESULT);
      t.pending.shift();
      t.free.push(q);
      if (!disjoint) this.#gpuSample(ns / 1e6);
    }
    if (t.pending.length > 8) t.free.push(...t.pending.splice(0, t.pending.length - 8)); // never piles up
  }

  #gpuSample(ms) {
    const now = performance.now();
    this.gpuSamples.push({ t: now, ms });
    while (this.gpuSamples.length && now - this.gpuSamples[0].t > 2000) this.gpuSamples.shift();
    this.gpuMs = ms;
  }

  /** Resolves after `n` more frames (runs them by hand when nothing else does). */
  waitFrames(n) {
    return new Promise((resolve) => {
      const start = this.frameNo;
      const check = () => (this.frameNo - start >= n ? resolve() : this.waiters.push(check));
      this.waiters.push(check);
      // Headless tests drive frames with __world.tick(): no frame within 300 ms, run them here.
      setTimeout(() => {
        if (this.frameNo !== start || !this.tick) return;
        const run = async () => {
          while (this.frameNo - start < n) {
            this.tick();
            await new Promise((r) => setTimeout(r, 5));
          }
        };
        run();
      }, 300);
    });
  }

  // ---- numbers -----------------------------------------------------------------------------------

  /** Averages over the last half second (and the renderer's counters of the last frame). */
  snapshot() {
    const now = performance.now();
    const fr = this.frames.filter((f) => now - f.t <= WINDOW_MS);
    const last = this.frames[this.frames.length - 1];
    const avg = (fn) => (fr.length ? fr.reduce((s, f) => s + fn(f), 0) / fr.length : 0);
    const intervals = fr.filter((f) => f.interval > 0);
    const frameMs = intervals.length ? intervals.reduce((s, f) => s + f.interval, 0) / intervals.length : 0;
    const sec = {};
    for (const f of fr) for (const [k, v] of Object.entries(f.sections)) sec[k] = (sec[k] ?? 0) + v / fr.length;
    const gs = this.gpuSamples.filter((g) => now - g.t <= WINDOW_MS * 2);
    const gpuMs = gs.length ? gs.reduce((s, g) => s + g.ms, 0) / gs.length : null;
    const info = this.renderer.info;
    const mem = info.memory ?? {};
    return {
      fps: frameMs ? 1000 / frameMs : 0,
      frameMs,
      cpuMs: avg((f) => f.cpu),
      gpuMs,
      sections: sec,
      draws: last?.draws ?? 0,
      triangles: last?.tris ?? 0,
      textures: mem.textures ?? 0,
      geometries: mem.geometries ?? 0,
      programs: this.gpu ? (mem.programs ?? null) : (info.programs?.length ?? null),
      gpuMemoryMB: this.gpu && mem.total ? mem.total / 2 ** 20 : null,
      texturesMB: this.gpu && mem.texturesSize ? mem.texturesSize / 2 ** 20 : null,
      physicsMs: sec.physics ?? 0,
      scriptMs: sec.scripts ?? 0,
      scriptWorkerMs: this.scripts?.ms && typeof this.scripts.ms === 'object' ? Object.values(this.scripts.ms).reduce((a, b) => a + (+b || 0), 0) : null, // per tick in the worker, all scripts
      renderScale: this.post?.renderScale ?? this.dynres.scale, // of the screen's pixels per side (high and ultra: upscaled from it)
      pixelRatio: this.renderer.getPixelRatio(),
      dynres: this.dynres.enabled,
      lights: this.census?.lights ?? countLights(this.scene),
      quality: this.post?.quality ?? null,
    };
  }

  /**
   * Per entity (and the rest of the scene, by kind): meshes, draw calls and triangles in view and in
   * all, shadow casters, lights. Sorted by an estimated cost (draws in view and shadow draws, plus
   * triangles at 25k per draw call).
   */
  takeCensus() {
    const cam = this.camera;
    cam.updateMatrixWorld();
    const frustum = new THREE.Frustum().setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse));
    const rows = [];
    const seen = new Set();
    const lights = { point: 0, spot: 0, dir: 0, shadows: 0, all: 0 };
    const tally = (row, root) => {
      root.traverseVisible((o) => {
        seen.add(o);
        if (o.isLight) {
          if (!(o.intensity > 0)) return;
          row.lights++;
          lights.all++;
          if (o.isPointLight) lights.point++;
          else if (o.isSpotLight) lights.spot++;
          else if (o.isDirectionalLight) lights.dir++;
          if (o.castShadow) lights.shadows++;
          return;
        }
        if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
        const shadowOnly = !o.layers.test(cam.layers);
        if (shadowOnly && !(o.layers.isEnabled(1) && o.castShadow)) return; // (layer 1: drawn by the sun's shadow camera only)
        const mat = o.material;
        if (!mat || (Array.isArray(mat) ? !mat.some((m) => m.visible) : !mat.visible)) return;
        const g = o.geometry;
        const n = o.isInstancedMesh ? o.count : o.isSprite && o.count ? o.count : 1;
        if (!n) return;
        let prims = 0;
        if (g) {
          const verts = g.index ? g.index.count : (g.attributes.position?.count ?? 0);
          prims = Math.min(verts, g.drawRange.count) / (o.isMesh ? 3 : 1);
        }
        if (o.isSprite) prims = 2;
        const draws = Array.isArray(mat) ? Math.max(1, g?.groups?.length ?? 1) : 1;
        if (shadowOnly) {
          row.shadow += Array.isArray(mat) ? Math.max(1, g?.groups?.length ?? 1) : 1;
          return;
        }
        const inView = !o.frustumCulled || (o.isSprite ? frustum.intersectsSprite(o) : frustum.intersectsObject(o));
        row.meshes++;
        row.draws += draws;
        row.tris += prims * n;
        if (o.isSkinnedMesh) row.skinned++;
        if (o.isInstancedMesh) row.instances += n;
        if (inView) (row.drawsInView += draws), (row.trisInView += prims * n);
        if (o.castShadow && o.isMesh) row.shadow += draws;
      });
    };
    const newRow = (name, kind) => ({ name, kind, meshes: 0, draws: 0, drawsInView: 0, tris: 0, trisInView: 0, shadow: 0, skinned: 0, instances: 0, lights: 0 });
    for (const [id, v] of this.entities.views) {
      if (!v.object) continue;
      if (v.kind === 'city') {
        // A city: its buildings, streets, props, walkers and traffic as rows of their own.
        const parts = new Map();
        const buildings = v.object.children[0];
        v.object.traverseVisible((o) => {
          if (!(o.isMesh || o.isLine || o.isPoints || o.isSprite)) return;
          let part = 'streets';
          if (o.name?.startsWith('walkers:')) part = 'walkers';
          else if (o.userData.propSet || o.userData.perfOf) part = 'street props';
          else if (o.userData.wheel !== undefined || o.userData.traffic) part = 'traffic';
          else if (isInside(o, buildings)) part = 'buildings';
          if (!parts.has(part)) parts.set(part, []);
          parts.get(part).push(o);
        });
        for (const [part, list] of parts) {
          const row = newRow(`${v.entity.name ?? id}: ${part}`, 'city');
          row.id = id;
          for (const o of list) tally(row, o);
          rows.push(row);
        }
        v.object.traverse((o) => seen.add(o));
        continue;
      }
      const row = newRow(v.entity.name ?? id, v.kind);
      row.id = id;
      tally(row, v.object);
      if (v.lazy?.box?.visible) tally(row, v.lazy.box);
      rows.push(row);
    }
    // Everything else (sky, avatars, labels, effects, the player), grouped by what it is.
    const rest = new Map();
    for (const child of this.scene.children) {
      if (seen.has(child) || !child.visible) continue;
      const name = child.userData.perfName ?? (child.isSprite ? 'labels and sprites' : child.isLineSegments ? 'outlines' : child.name || (child.isGroup ? 'players, effects and other' : child.type));
      if (!rest.has(name)) rest.set(name, newRow(name, 'scene'));
      tally(rest.get(name), child);
    }
    rows.push(...[...rest.values()].filter((r) => r.meshes || r.lights));
    for (const r of rows) r.weight = r.drawsInView + r.shadow + r.trisInView / 25000;
    rows.sort((a, b) => b.weight - a.weight);
    const total = rows.reduce((t, r) => ((t.draws += r.drawsInView + r.shadow), (t.tris += r.trisInView), t), { draws: 0, tris: 0 });
    this.census = { rows, lights, total, at: performance.now() };
    return this.census;
  }

  /**
   * Measures what the heaviest entities really cost: each one is hidden for a few frames and the
   * CPU and GPU frame time compared with it shown. Resolves to rows { name, cpuMs, gpuMs } (the
   * time saved without it).
   */
  async measureEntities({ top = 8, frames = 16 } = {}) {
    if (this.measuring) return null;
    this.measuring = true;
    try {
      const census = this.takeCensus();
      const cands = census.rows.filter((r) => r.id && this.entities.views.get(r.id)).slice(0, top);
      const sample = async () => {
        await this.waitFrames(4); // settle
        const t0 = performance.now();
        await this.waitFrames(frames);
        await new Promise((r) => setTimeout(r, 60)); // the last GPU times come back a moment later
        const fr = this.frames.filter((f) => f.t > t0);
        const gs = this.gpuSamples.filter((g) => g.t > t0);
        const med = (a) => (a.length ? a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
        return { cpu: med(fr.map((f) => f.sections.render ?? 0)) ?? 0, gpu: med(gs.map((g) => g.ms)) };
      };
      const base = await sample();
      const out = [];
      const hidden = new Set();
      for (const r of cands) {
        const v = this.entities.views.get(r.id);
        if (!v || hidden.has(r.id)) continue;
        hidden.add(r.id);
        const was = v.object.visible;
        v.object.visible = false;
        const s = await sample();
        v.object.visible = was;
        out.push({ name: r.name.replace(/: .*/, ''), id: r.id, cpuMs: +(base.cpu - s.cpu).toFixed(2), gpuMs: base.gpu != null && s.gpu != null ? +(base.gpu - s.gpu).toFixed(2) : null, draws: r.drawsInView + r.shadow, tris: Math.round(r.trisInView) });
      }
      this.measured = { base, rows: out, at: performance.now() };
      return this.measured;
    } finally {
      this.measuring = false;
    }
  }

  // ---- overlay -----------------------------------------------------------------------------------

  toggle(on = !this.visible) {
    this.visible = on;
    if (on && !this.el) {
      this.el = document.createElement('pre');
      this.el.id = 'perf';
      Object.assign(this.el.style, {
        position: 'fixed', left: '12px', top: '52px', margin: '0', padding: '8px 10px', zIndex: '20',
        font: '11px/1.35 ui-monospace, Consolas, monospace', color: '#e8ecff', background: 'rgba(8, 12, 28, 0.78)',
        border: '1px solid rgba(255, 255, 255, 0.1)', borderRadius: '8px', pointerEvents: 'none', whiteSpace: 'pre',
        maxHeight: 'calc(100vh - 220px)', overflow: 'hidden',
      });
      document.body.append(this.el);
    }
    if (this.el) this.el.style.display = on ? '' : 'none';
    if (on) this.censusAt = -Infinity;
    return on;
  }

  #draw(now) {
    this.drawnAt = now;
    if (now - this.censusAt > CENSUS_MS) {
      this.censusAt = now;
      this.takeCensus();
    }
    const s = this.snapshot();
    const c = this.census;
    const f1 = (n) => (typeof n === 'number' && Number.isFinite(n) ? n.toFixed(1) : '–');
    const big = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(2)} M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)} k` : `${Math.round(n)}`);
    const L = [];
    L.push(`FPS ${s.fps.toFixed(0).padStart(3)}   frame ${f1(s.frameMs)} ms   CPU ${f1(s.cpuMs)} ms   GPU ${s.gpuMs == null ? (this.gpuTimestamps === false && !this.glTimer ? 'n/a' : '…') : f1(s.gpuMs) + ' ms'}`);
    L.push(`draw calls ${s.draws}   triangles ${big(s.triangles)}   textures ${s.textures}   geometries ${s.geometries}${s.gpuMemoryMB ? `   GPU mem ~${s.gpuMemoryMB.toFixed(0)} MB (tex ${f1(s.texturesMB)})` : ''}`);
    const lt = c?.lights;
    if (lt) L.push(`lights ${lt.all}: ${lt.point} point, ${lt.spot} spot, ${lt.dir} sun   shadow maps ${lt.shadows}   quality ${s.quality}`);
    const sec = s.sections;
    L.push(`CPU ms: entities ${f1(sec.entities)}  physics ${f1(sec.physics)}  scripts ${f1(sec.scripts)}${s.scriptWorkerMs != null ? ` (worker ${f1(s.scriptWorkerMs)})` : ''}  interact ${f1(sec.interact)}  player ${f1(sec.player)}  other ${f1((sec.update ?? 0) + (sec.avatars ?? 0) + (sec.equip ?? 0) + (sec.game ?? 0) + (sec.env ?? 0))}  render ${f1(sec.render)}`);
    L.push(`render scale ${Math.round(s.renderScale * 100)}%${this.post?.upscales ? ' (upscaled to full by TAAU)' : ''} (pixel ratio ${s.pixelRatio.toFixed(2)})   auto ${s.dynres ? 'on' : 'off'}  ("/perf auto off|on")`);
    // Probe lighting (gi.js), where the page has it.
    const gi = this.post?.gi;
    if (gi) L.push(`probe lighting ${gi.running && gi.u.strength.value > 0 ? `on: ${gi.stats.probes} probes, ${big(gi.stats.rays)} rays a frame, CPU ${f1(sec.gi)} ms` : gi.enabled ? 'off at this level (high and ultra)' : 'off (__world.gi.enabled)'}`);
    if (c) {
      L.push('');
      L.push(`heaviest (in view; est. = share of ${c.total.draws} draws and ${big(c.total.tris)} tris)`);
      L.push(`${'name'.padEnd(30)} ${'draws'.padStart(5)} ${'shad'.padStart(4)} ${'tris'.padStart(8)} ${'all tris'.padStart(8)} ${'lights'.padStart(6)}  est.%`);
      const sum = c.rows.reduce((t, r) => t + r.weight, 0) || 1;
      for (const r of c.rows.slice(0, 14)) {
        L.push(`${r.name.slice(0, 30).padEnd(30)} ${String(r.drawsInView).padStart(5)} ${String(r.shadow).padStart(4)} ${big(r.trisInView).padStart(8)} ${big(r.tris).padStart(8)} ${String(r.lights).padStart(6)}  ${((r.weight / sum) * 100).toFixed(0).padStart(4)}`);
      }
    }
    const m = this.measured;
    if (m) {
      L.push('');
      L.push(`measured ("/perf measure"): time saved without each, CPU render / GPU ms`);
      for (const r of m.rows) L.push(`${r.name.slice(0, 30).padEnd(30)} ${f1(r.cpuMs).padStart(6)} ${f1(r.gpuMs).padStart(6)}`);
    }
    L.push('');
    L.push('F3 or ` closes · /perf measure');
    this.el.textContent = L.join('\n');
  }
}

function isInside(o, ancestor) {
  for (let p = o.parent; p; p = p.parent) if (p === ancestor) return true;
  return false;
}

function countLights(scene) {
  let n = 0;
  scene.traverseVisible((o) => o.isLight && o.intensity > 0 && n++);
  return n;
}

// ---- dynamic resolution -----------------------------------------------------------------------

const LEVELS = [1, 0.85, 0.72, 0.6, 0.5];
// The lowest level allowed (an index into LEVELS) by graphics quality. On WebGPU, high and ultra
// already draw the scene at UPSCALE of the screen (post-gpu.js) and rebuild it at full resolution:
// these levels scale that, to 0.85 of it at most. Lower, distant facades and signs went blocky; who
// needs more frames there takes a lower quality (Q). Medium goes to 0.72 at most and is sharpened
// when lowered (post-gpu.js); a stretched half-resolution picture looked mushy on large screens.
// Low may go down to half.
const FLOOR = { ultra: 1, high: 1, medium: 2 };
const GPU_HIGH = 15.5; // ms of GPU work per frame above which ~60 fps is at risk
const GPU_ROOM = 11.5; // predicted ms at the next level up below which there is room for it

/**
 * Holds about 60 fps by lowering the render scale (the drawing buffer's pixel ratio) when the GPU
 * takes too long, and raising it again when there is room. Decides once per second from the
 * measured GPU time (timestamp queries); without them, from the frame interval while the main
 * thread is not the bottleneck. Never below half the pixels per side (0.85 at high and ultra).
 */
class DynRes {
  constructor(perf) {
    this.perf = perf;
    this.level = 0;
    this.windowStart = 0;
    this.lowSince = 0;
    this.backoff = 0; // after a step up that had to be undone, wait longer before the next try
    this.lastChange = 0;
    const param = new URLSearchParams(location.search).get('dynres');
    this.enabled = param === '0' ? false : param === '1' ? true : localStorage.getItem('world.dynres') !== 'off';
  }

  get scale() {
    return LEVELS[this.level];
  }

  /** GPU timing is needed while it is on (the cost is two queries per pass and one small read-back a frame). */
  get wantsTiming() {
    return this.enabled;
  }

  setEnabled(on) {
    this.enabled = !!on;
    localStorage.setItem('world.dynres', on ? 'on' : 'off');
    if (!on) this.#apply(0);
  }

  update(now) {
    if (!this.enabled) return;
    const post = this.perf.post;
    const floor = FLOOR[post?.shown ?? post?.quality] ?? LEVELS.length - 1; // the lowest level allowed
    if (this.level > floor) return this.#apply(floor, now);
    if (!this.windowStart) this.windowStart = now;
    if (now - this.windowStart < 1000) return;
    this.windowStart = now;
    if (now - this.lastChange < 1500 || document.hidden) return;
    const P = this.perf;
    const fr = P.frames.filter((f) => now - f.t <= 1000 && f.interval > 0);
    if (fr.length < 10) return; // too few frames to judge (loading, a hitch)
    const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
    const gs = P.gpuSamples.filter((g) => now - g.t <= 1000).map((g) => g.ms);
    const interval = med(fr.map((f) => f.interval));
    const cpu = med(fr.map((f) => f.cpu));
    let down = false, up = false;
    if (gs.length >= 5) {
      const gpu = med(gs);
      down = gpu > GPU_HIGH && interval > 17.5;
      const next = LEVELS[this.level - 1];
      up = this.level > 0 && gpu * (next / this.scale) ** 2 < GPU_ROOM;
    } else {
      // No GPU timing: slow frames while the main thread has time to spare are the GPU's.
      down = interval > 18.5 && cpu < interval * 0.6;
      up = this.level > 0 && interval < 17.2 && now - this.lastChange > 4000 * 2 ** this.backoff;
    }
    if (down && this.level < floor) {
      // Dropping again soon after a step up: that step was too much, wait longer next time.
      if (now - this.lastChange < 4000 && this.lastUp) this.backoff = Math.min(4, this.backoff + 1);
      this.lastUp = false;
      this.#apply(this.level + 1, now);
    } else if (up && !down) {
      this.lastUp = true;
      this.#apply(this.level - 1, now);
    } else if (now - this.lastChange > 30000) this.backoff = 0;
  }

  #apply(level, now = performance.now()) {
    if (level === this.level) return;
    this.level = level;
    this.lastChange = now;
    const { renderer, post } = this.perf;
    // WebGPU: the post chain applies it (the scene pass under the upscaler at high and ultra, the
    // canvas below). Classic WebGL: the canvas.
    if (post?.setRenderScale) return post.setRenderScale(this.scale);
    renderer.setPixelRatio(Math.min(devicePixelRatio, 2) * this.scale);
    post?.setSize?.(innerWidth, innerHeight);
  }
}
