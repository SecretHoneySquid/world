// Small animation helpers: tweens, the assistant orb, build beams and spawn rings.

import * as THREE from 'three';

export const ease = {
  linear: (t) => t,
  outCubic: (t) => 1 - (1 - t) ** 3,
  inOutCubic: (t) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  outBack: (t) => {
    const c1 = 1.70158, c3 = c1 + 1;
    return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2;
  },
};

const tweens = new Set();

/** Calls onUpdate(k) with k going 0 -> 1 over `seconds`. Returns a cancel function. */
export function tween(seconds, onUpdate, { easing = ease.outCubic, delay = 0, onDone } = {}) {
  const tw = { t: -delay, seconds: Math.max(0.0001, seconds), onUpdate, easing, onDone };
  tweens.add(tw);
  return () => tweens.delete(tw);
}

export function updateTweens(dt) {
  for (const tw of tweens) {
    tw.t += dt;
    if (tw.t < 0) continue;
    const k = Math.min(1, tw.t / tw.seconds);
    tw.onUpdate(tw.easing(k));
    if (k >= 1) {
      tweens.delete(tw);
      tw.onDone?.();
    }
  }
}

/** The assistant's visible presence: a glowing orb that follows whoever it is working for. */
export class Orb {
  constructor(scene) {
    this.group = new THREE.Group();
    this.core = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.35, 2),
      new THREE.MeshStandardMaterial({ color: '#8ff3ff', emissive: '#4fd8ff', emissiveIntensity: 3, roughness: 0.2 }),
    );
    this.shell = new THREE.Mesh(
      new THREE.IcosahedronGeometry(0.6, 1),
      new THREE.MeshBasicMaterial({ color: '#4fd8ff', wireframe: true, transparent: true, opacity: 0.35 }),
    );
    this.light = new THREE.PointLight('#6fe3ff', 0, 30, 2);
    this.group.add(this.core, this.shell, this.light);
    this.group.scale.setScalar(0.55);
    scene.add(this.group);
    this.target = new THREE.Vector3();
    this.state = 'idle';
    this.time = 0;
  }

  update(dt, anchor) {
    this.time += dt;
    this.target.copy(anchor);
    this.group.position.lerp(this.target, 1 - Math.exp(-dt * 3));
    const busy = this.state !== 'idle';
    const pulse = busy ? 1 + 0.25 * Math.sin(this.time * (this.state === 'thinking' ? 6 : 12)) : 1 + 0.05 * Math.sin(this.time * 2);
    this.core.scale.setScalar(pulse);
    this.shell.rotation.y += dt * (busy ? 2.5 : 0.4);
    this.shell.rotation.x += dt * (busy ? 1.3 : 0.2);
    this.light.intensity = THREE.MathUtils.lerp(this.light.intensity, busy ? 25 : 4, 1 - Math.exp(-dt * 4));
    this.group.position.y += Math.sin(this.time * 1.7) * 0.004;
  }
}

/** A brief line of light from the orb to something it just built. */
export function beam(scene, from, to, color = '#7fefff') {
  const geo = new THREE.BufferGeometry().setFromPoints([from.clone(), to.clone()]);
  const mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false });
  const line = new THREE.Line(geo, mat);
  line.frustumCulled = false;
  scene.add(line);
  tween(0.9, (k) => (mat.opacity = 1 - k), {
    easing: ease.linear,
    onDone: () => {
      scene.remove(line);
      geo.dispose();
      mat.dispose();
    },
  });
}

/** An expanding holographic ring where something materializes. */
export function spawnRing(scene, position, radius) {
  const geo = new THREE.RingGeometry(0.85, 1, 48);
  geo.rotateX(-Math.PI / 2);
  const mat = new THREE.MeshBasicMaterial({ color: '#7fefff', transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  const ring = new THREE.Mesh(geo, mat);
  ring.position.copy(position).add(new THREE.Vector3(0, 0.2, 0));
  scene.add(ring);
  tween(1.0, (k) => {
    ring.scale.setScalar(Math.max(0.01, radius * (0.2 + 1.3 * k)));
    mat.opacity = 0.9 * (1 - k);
  }, {
    onDone: () => {
      scene.remove(ring);
      geo.dispose();
      mat.dispose();
    },
  });
}

// ---- game effects (game.js: the "effect" action of a rule) ---------------------------------

/** Small glowing bits flying out from a point and fading. */
export function burst(scene, position, color = '#ffd76a', count = 14) {
  const geo = new THREE.OctahedronGeometry(0.09, 0);
  const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false });
  const group = new THREE.Group();
  group.position.copy(position);
  const dirs = [];
  for (let i = 0; i < count; i++) {
    const m = new THREE.Mesh(geo, mat);
    // Evenly spread directions (a golden-angle spiral), upward-biased.
    const y = 1 - (i + 0.5) / count * 1.4, r = Math.sqrt(Math.max(0, 1 - y * y)), a = i * 2.39996;
    dirs.push(new THREE.Vector3(Math.cos(a) * r, y, Math.sin(a) * r).multiplyScalar(1.6 + (i % 3) * 0.5));
    group.add(m);
  }
  scene.add(group);
  tween(0.9, (k) => {
    group.children.forEach((m, i) => m.position.copy(dirs[i]).multiplyScalar(k).setY(dirs[i].y * k - 1.2 * k * k + 0.4));
    mat.opacity = 1 - k * k;
  }, {
    easing: ease.outCubic,
    onDone: () => {
      scene.remove(group);
      geo.dispose();
      mat.dispose();
    },
  });
}

/** A quick bright flash: a ball of light that swells and fades. */
export function flash(scene, position, color = '#ffffff') {
  const geo = new THREE.SphereGeometry(1, 16, 10);
  const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.8, blending: THREE.AdditiveBlending, depthWrite: false });
  const ball = new THREE.Mesh(geo, mat);
  ball.position.copy(position).add(new THREE.Vector3(0, 0.8, 0));
  scene.add(ball);
  tween(0.5, (k) => {
    ball.scale.setScalar(0.3 + 2.2 * k);
    mat.opacity = 0.8 * (1 - k);
  }, {
    onDone: () => {
      scene.remove(ball);
      geo.dispose();
      mat.dispose();
    },
  });
}

/** A column of light standing on a point for a moment (teleporters, checkpoints). */
export function pillar(scene, position, color = '#7fefff') {
  const geo = new THREE.CylinderGeometry(0.6, 0.6, 1, 20, 1, true);
  geo.translate(0, 0.5, 0);
  const mat = new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.6, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
  const col = new THREE.Mesh(geo, mat);
  col.position.copy(position);
  scene.add(col);
  tween(1.1, (k) => {
    col.scale.set(1 - 0.6 * k, 0.5 + 9 * k, 1 - 0.6 * k);
    mat.opacity = 0.6 * (1 - k);
  }, {
    onDone: () => {
      scene.remove(col);
      geo.dispose();
      mat.dispose();
    },
  });
}
