// Sharper sun shadows near the camera on the WebGPU renderer (high and ultra): cascaded shadow maps.
//
// The sun's own shadow map (env.js) covers a 360 m box around the camera at 2048 texels, about
// 18 cm a texel. That suits a building's shadow across a street, but where a thin ceiling meets a
// wall the shadow edge follows those texels: rows of saw-tooth steps along the top of every wall the
// sun faces, inside rooms the sun cannot reach. People and furniture get blocky, detached shadows.
//
// SunShadowNode keeps that map for everything farther away (instcull.js still picks the instances
// that cast into it), and puts near cascades in front of it: shadow maps fitted to the first metres
// of the camera's view (env.js: to 20 m on high, 14 and 50 m on ultra), with texels of 2 to 7 cm.
// Each fragment takes the finest cascade it lies in, fading into the next near the cascade's edge.
// As in three's CSMShadowNode, a cascade is a square whose size depends only on the camera's field
// of view (it stays the same as the camera turns) and whose centre moves in whole texels (edges do
// not crawl as the camera moves). Cascades are picked by where the fragment is in each cascade's
// map, not by its distance from the camera, so renders from other cameras (the water's reflection
// probe) shade correctly too. Bias and filter radius follow each cascade's texel size (env.js sets
// them). The cascades are drawn once a frame, for the camera they are fitted to; other renders in
// the frame reuse them.
//
// Each map is one more pass over the shadow casters in its box. A caster that lies wholly inside a
// finer cascade's inner part (seen from the sun) can only shade fragments that take that finer
// cascade, so the coarser maps leave it out: inside a room, the people and furniture are drawn into
// the near cascade only, not again into every map behind it.
//
// Behind the sun's own map (180 m each way) nothing cast a shadow: from the air and at mid range the
// city was lit flat, and dusk's long shadows stopped short. The distant map covers DISTANT m each way
// with the buildings' far boxes only (city.js impostors: one mesh per chunk, which also cast the
// buildings' shadows into the sun's map), texels of about a meter. It is drawn only when needed: the
// camera moved a good part of a texel grid cell, the sun moved, the world changed (dirty()), or every
// few seconds otherwise; so it costs a pass over a few dozen boxes now and then, not every frame.
// Fragments past the sun's map fade into it.

import * as THREE from 'three';
import { ShadowBaseNode, ShadowNode } from 'three/webgpu';
import { shadowPositionWorld, uniform, renderGroup, Fn, float, vec4, If, max, abs, smoothstep, mix } from 'three/tsl';

const D2R = Math.PI / 180;
const UP = new THREE.Vector3(0, 1, 0);
const _rot = new THREE.Matrix4(), _inv = new THREE.Matrix4(), _box = new THREE.Box3();
const _p = new THREE.Vector3(), _q = new THREE.Vector3(), _dir = new THREE.Vector3(), _c = new THREE.Vector3();
const FADE = 0.15; // the outer part of a cascade (of its half-width) that fades into the next one
// The distant map: when it is drawn again. The camera moved this share of its half-width, the sun
// turned this far (radians), or this many seconds passed (things that move: a collapse).
const DISTANT_MOVE = 0.15, DISTANT_TURN = 0.004, DISTANT_EVERY = 4;

/** Stands in for a light: a cascade's shadow camera follows its position and target. */
class CascadeLight extends THREE.Object3D {
  constructor() {
    super();
    this.target = new THREE.Object3D();
    this.castShadow = true;
  }
}

/** A shadow map that leaves out the casters on its list (SunShadowNode fills it each frame). */
class CulledShadowNode extends ShadowNode {
  constructor(light, shadow) {
    super(light, shadow);
    this.skip = [];
  }

  renderShadow(frame) {
    const skip = this.skip;
    for (const o of skip) o.castShadow = false;
    try {
      super.renderShadow(frame);
    } finally {
      for (const o of skip) o.castShadow = true;
    }
  }
}

/** A shadow map drawn from the casters `allow(object)` picks only (the distant map: the far boxes). */
class PickedShadowNode extends ShadowNode {
  constructor(light, shadow, allow) {
    super(light, shadow);
    this.allow = allow;
  }

  renderShadow(frame) {
    const off = [];
    frame.scene.traverse((o) => {
      if (o.castShadow && !this.allow(o)) {
        o.castShadow = false;
        off.push(o);
      }
    });
    try {
      super.renderShadow(frame);
    } finally {
      for (const o of off) o.castShadow = true;
    }
  }
}

export class SunShadowNode extends ShadowBaseNode {
  static get type() {
    return 'SunShadowNode';
  }

  /**
   * light: the sun (a DirectionalLight whose own shadow is the far map). camera: the camera the
   * near cascades are fitted to. count: how many near cascades can be used (configure() turns them on).
   * margin: how far toward the sun (meters) a cascade still takes casters in (as the far map: env.js).
   */
  constructor(light, camera, { count = 2, margin = 600 } = {}) {
    super(light);
    this.camera = camera;
    this.margin = margin;
    this.farNode = new CulledShadowNode(light, light.shadow);
    this.cascades = [];
    for (let i = 0; i < count; i++) {
      const l = new CascadeLight();
      const s = light.shadow.clone(); // its camera too, with the layers the sun's camera sees
      s.autoUpdate = false; // drawn when updateBefore() asks (needsUpdate), once a frame
      l.shadow = s;
      const c = { light: l, shadow: s, node: new CulledShadowNode(l, s), from: 0, to: 0, width: 0, texel: 0, on: false, cx: 0, cy: 0, inner: 0, zTop: 0, zBottom: 0 };
      c.weight = uniform(0).setGroup(renderGroup); // 0: off
      c.edge = uniform(1).setGroup(renderGroup); // where (|uv| from the centre, 0..1) the cascade has faded out
      c.matrix = uniform(new THREE.Matrix4()).setGroup(renderGroup).onRenderUpdate(() => s.matrix);
      this.cascades.push(c);
    }
    // The sun's own map, as the shader sees it (where it ends, it fades into the distant map).
    this.farMatrix = uniform(new THREE.Matrix4()).setGroup(renderGroup).onRenderUpdate(() => light.shadow.matrix);
    this.farEdge = uniform(1).setGroup(renderGroup);
    // The distant map (configure(): distant), from the far boxes only (see the top of the file).
    {
      const l = new CascadeLight();
      const s = light.shadow.clone();
      s.autoUpdate = false;
      l.shadow = s;
      const allow = (o) => o.userData.impostor === true && !!o.geometry?.attributes?.position; // (an emptied box draws nothing)
      this.distant = { light: l, shadow: s, node: new PickedShadowNode(l, s, allow), on: false, range: 0, weight: uniform(0).setGroup(renderGroup), at: new THREE.Vector3(Infinity, 0, 0), dir: new THREE.Vector3(), time: -Infinity, dirty: true };
    }
    this.key = '';
    this.frameId = -1;
    this.bones = new Map(); // skeleton -> its bounds this frame
  }

  /** The world changed (built, edited, destroyed): the distant map is drawn again at the next frame. */
  dirty() {
    this.distant.dirty = true;
  }

  /**
   * The near cascades to use: [{ to: meters from the camera, size: texels }], nearest first; [] for
   * none (only the far map, as on low). tune(shadow, texel) sets bias and filter radius. distant:
   * { range: meters each way, size: texels } for the distant map, or null for none.
   */
  configure(list, tune, distant = null) {
    this.tune = tune;
    const d = this.distant;
    d.on = !!distant;
    d.weight.value = d.on ? 1 : 0;
    if (distant) {
      if (d.range !== distant.range || d.shadow.mapSize.x !== distant.size) {
        d.range = distant.range;
        d.shadow.mapSize.set(distant.size, distant.size);
        const sc = d.shadow.camera;
        sc.left = sc.bottom = -distant.range;
        sc.right = sc.top = distant.range;
        sc.near = 1;
        sc.far = distant.range * 2 + this.margin * 4;
        sc.updateProjectionMatrix();
        tune(d.shadow, (2 * distant.range) / distant.size);
      }
      d.dirty = true;
    }
    let from = this.camera.near;
    this.cascades.forEach((c, i) => {
      const want = list[i];
      c.on = !!want;
      c.weight.value = c.on ? 1 : 0;
      c.node.skip.length = 0;
      if (!want) return;
      c.from = from;
      c.to = want.to;
      if (c.shadow.mapSize.x !== want.size) c.shadow.mapSize.set(want.size, want.size);
      from = want.to;
    });
    this.farNode.skip.length = 0;
    this.key = ''; // sizes again
  }

  /** The square a view slice [n, f] fits in whatever way the camera turns (as CSMShadowNode). */
  #width(n, f) {
    const cam = this.camera;
    const t = Math.tan(cam.fov * 0.5 * D2R) / cam.zoom;
    const hn = n * t, wn = hn * cam.aspect, hf = f * t, wf = hf * cam.aspect;
    return Math.max(2 * Math.hypot(wf, hf), Math.hypot(wf + wn, hf + hn, f - n));
  }

  build(builder) {
    builder.addSequentialNode(this); // updateBefore() runs before the cascades' shadow nodes render
    return super.build(builder);
  }

  setup(builder) {
    return Fn((builder) => {
      this.setupShadowPosition(builder);
      const lit = float(0).toVar('sunLit');
      const rest = float(1).toVar('sunRest'); // the share not yet taken by a finer cascade
      for (const c of this.cascades) {
        const uv = c.matrix.mul(vec4(shadowPositionWorld, 1)).xy.mul(2).sub(1);
        const e = max(abs(uv.x), abs(uv.y));
        const w = smoothstep(c.edge.sub(FADE), c.edge, e).oneMinus().mul(c.weight).mul(rest).toVar();
        If(w.greaterThan(0), () => {
          lit.addAssign(c.node.mul(w));
        });
        rest.subAssign(w);
      }
      If(rest.greaterThan(0), () => {
        // The sun's own map; with the distant map on, it fades out at its edge into that one.
        const uv = this.farMatrix.mul(vec4(shadowPositionWorld, 1)).xy.mul(2).sub(1);
        const e = max(abs(uv.x), abs(uv.y));
        const w = mix(float(1), smoothstep(this.farEdge.sub(FADE), this.farEdge, e).oneMinus(), this.distant.weight).mul(rest).toVar();
        If(w.greaterThan(0), () => {
          lit.addAssign(this.farNode.mul(w));
        });
        rest.subAssign(w);
      });
      If(rest.greaterThan(0), () => {
        lit.addAssign(this.distant.node.mul(rest));
      });
      return lit;
    })();
  }

  /** Once a frame: each cascade's box around its slice of the view, moved in whole texels. */
  updateBefore(frame) {
    if (frame.renderer._precompilationState !== null || frame.frameId === this.frameId) return;
    this.frameId = frame.frameId;
    const sunMap = this.light.shadow;
    this.farEdge.value = 1 - (2 * (sunMap.radius + 2)) / sunMap.mapSize.x;
    this.#distant();
    const on = this.cascades.filter((c) => c.on);
    if (!on.length) return;
    const cam = this.camera, sun = this.light, main = sun.shadow;
    const key = `${cam.fov}|${cam.aspect}|${cam.zoom}|${on.map((c) => `${c.from}-${c.to}-${c.shadow.mapSize.x}`).join(',')}`;
    if (key !== this.key) {
      this.key = key;
      for (const c of on) {
        c.width = this.#width(c.from, c.to);
        c.texel = c.width / c.shadow.mapSize.x;
        const sc = c.shadow.camera;
        sc.left = sc.bottom = -c.width / 2;
        sc.right = sc.top = c.width / 2;
        sc.near = 1;
        sc.far = main.camera.far;
        sc.updateProjectionMatrix();
        this.tune?.(c.shadow, c.texel);
        // Fade out before the filter's reach meets the map's border.
        c.edge.value = 1 - (2 * (c.shadow.radius + 2)) / c.shadow.mapSize.x;
        c.inner = (c.width / 2) * (c.edge.value - FADE); // within this (each way from the centre) the cascade alone shades
      }
    }
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    _p.setFromMatrixPosition(sun.matrixWorld);
    _q.setFromMatrixPosition(sun.target.matrixWorld);
    _dir.subVectors(_q, _p).normalize();
    _rot.lookAt(_p, _q, UP); // the cascade cameras' orientation (rotation only)
    _inv.copy(_rot).invert();
    cam.updateMatrixWorld();
    const t = Math.tan(cam.fov * 0.5 * D2R) / cam.zoom;
    for (const c of on) {
      _box.makeEmpty();
      for (const d of [c.from, c.to]) {
        const h = d * t, w = h * cam.aspect;
        for (const sx of [-1, 1]) for (const sy of [-1, 1]) _box.expandByPoint(_c.set(sx * w, sy * h, -d).applyMatrix4(cam.matrixWorld).applyMatrix4(_inv));
      }
      _box.getCenter(_c);
      _c.x = Math.floor(_c.x / c.texel) * c.texel;
      _c.y = Math.floor(_c.y / c.texel) * c.texel;
      _c.z = _box.max.z + this.margin;
      c.cx = _c.x;
      c.cy = _c.y;
      c.zTop = _c.z - c.shadow.camera.near;
      c.zBottom = _c.z - c.shadow.camera.far;
      _c.applyMatrix4(_rot);
      c.light.position.copy(_c);
      c.light.target.position.copy(_c).add(_dir);
      c.light.updateMatrixWorld();
      c.light.target.updateMatrixWorld();
      c.shadow.camera.layers.mask = main.camera.layers.mask;
      c.shadow.intensity = main.intensity;
      c.shadow.updateMatrices(c.light); // the matrix the cascade is picked by (its node renders with the same)
      c.shadow.needsUpdate = true;
    }
    this.#cull(on);
  }

  /** The distant map: placed around the camera and marked to be drawn, when it is due (see the top of the file). */
  #distant() {
    const d = this.distant;
    if (!d.on) return;
    const sun = this.light, cam = this.camera;
    sun.updateMatrixWorld();
    sun.target.updateMatrixWorld();
    _p.setFromMatrixPosition(sun.matrixWorld);
    _q.setFromMatrixPosition(sun.target.matrixWorld);
    _dir.subVectors(_q, _p).normalize();
    _c.setFromMatrixPosition(cam.matrixWorld);
    const now = performance.now() / 1000;
    const due = d.dirty || _c.distanceTo(d.at) > d.range * DISTANT_MOVE || _dir.dot(d.dir) < Math.cos(DISTANT_TURN) || now - d.time > DISTANT_EVERY;
    if (!due) return;
    d.dirty = false;
    d.time = now;
    d.at.copy(_c);
    d.dir.copy(_dir);
    // Centered on the camera in whole texels across the light (no crawling edges), seen from the sun's side.
    _rot.lookAt(_p, _q, UP);
    _inv.copy(_rot).invert();
    const texel = (2 * d.range) / d.shadow.mapSize.x;
    _c.applyMatrix4(_inv);
    _c.x = Math.floor(_c.x / texel) * texel;
    _c.y = Math.floor(_c.y / texel) * texel;
    _c.z += d.range + this.margin;
    _c.applyMatrix4(_rot);
    d.light.position.copy(_c);
    d.light.target.position.copy(_c).add(_dir);
    d.light.updateMatrixWorld();
    d.light.target.updateMatrixWorld();
    d.shadow.camera.layers.mask = sun.shadow.camera.layers.mask;
    d.shadow.intensity = sun.shadow.intensity;
    d.shadow.updateMatrices(d.light);
    d.shadow.needsUpdate = true;
  }

  /** Which casters each coarser map can leave out (see the top of the file). */
  #cull(on) {
    const lists = [...on.map((c) => c.node.skip), this.farNode.skip];
    for (const l of lists) l.length = 0;
    this.bones.clear();
    let root = this.light;
    while (root.parent) root = root.parent;
    root.traverseVisible((o) => {
      if (!o.castShadow || !o.isMesh || o.isInstancedMesh || o.isBatchedMesh) return;
      const s = this.#sphere(o);
      if (!s) return;
      _c.copy(s.center).applyMatrix4(_inv);
      const r = s.radius;
      for (let k = 0; k < on.length; k++) {
        const c = on[k];
        if (Math.abs(_c.x - c.cx) + r <= c.inner && Math.abs(_c.y - c.cy) + r <= c.inner && _c.z + r <= c.zTop && _c.z - r >= c.zBottom) {
          for (let j = k + 1; j < lists.length; j++) lists[j].push(o);
          return;
        }
      }
    });
  }

  /** A caster's bounds in the world, a little generous; null when they cannot be trusted. */
  #sphere(o) {
    if (o.isSkinnedMesh) {
      // Posed by its bones: their positions, plus room for the flesh, hair and clothes around them.
      const sk = o.skeleton;
      if (!sk?.bones.length) return null;
      let s = this.bones.get(sk);
      if (!s) {
        _box.makeEmpty();
        for (const b of sk.bones) _box.expandByPoint(_q.setFromMatrixPosition(b.matrixWorld));
        s = _box.getBoundingSphere(new THREE.Sphere());
        s.radius = s.radius * 1.25 + 0.3;
        this.bones.set(sk, s);
      }
      return s;
    }
    if (o.frustumCulled === false) return null; // bounds its owner does not keep (the renderer cannot cull it either)
    const g = o.geometry;
    if (!g) return null;
    if (!g.boundingSphere) g.computeBoundingSphere();
    const s = (this._s ??= new THREE.Sphere()).copy(g.boundingSphere).applyMatrix4(o.matrixWorld);
    s.radius = s.radius * 1.05 + 0.1;
    return s;
  }

  dispose() {
    for (const c of this.cascades) c.node.dispose();
    this.distant.node.dispose();
    this.farNode.dispose();
    super.dispose();
  }
}
