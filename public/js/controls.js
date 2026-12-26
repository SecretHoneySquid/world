// Camera input with pointer lock, and the free-fly creator camera.
//   Mouse look · WASD move · Space up · C down · Shift fast · Wheel speed
// Walking (first / third person) lives in player.js: it reads the keys, yaw and pitch from
// here, gets G / P through onKey and the wheel through onWheel, and calls update() only in
// fly mode.

import * as THREE from 'three';
import { tween, ease } from './fx.js';

export class Controls {
  constructor(camera, dom, groundAt) {
    this.camera = camera;
    this.dom = dom;
    this.groundAt = groundAt;
    this.yaw = 0;
    this.pitch = -0.1;
    this.speed = 25;
    this.mode = 'fly'; // set by player.js: 'fly' | 'first' | 'third'
    this.zoom = 3.5; // third-person camera distance (player.js)
    this.jumpQueued = false; // Space pressed (player.js jumps once per press)
    this.onKey = null; // (KeyboardEvent) => void, for keys handled elsewhere
    this.onWheel = null; // (WheelEvent) => void, the wheel while walking
    this.keys = new Set();
    this.enabled = true;
    this.gliding = null;
    camera.rotation.order = 'YXZ';

    dom.addEventListener('click', () => this.enabled && dom.requestPointerLock());
    document.addEventListener('mousemove', (e) => {
      if (document.pointerLockElement !== dom) return;
      this.yaw -= e.movementX * 0.0022;
      this.pitch = THREE.MathUtils.clamp(this.pitch - e.movementY * 0.0022, -1.5, 1.5);
    });
    document.addEventListener('wheel', (e) => {
      if (document.pointerLockElement !== dom) return;
      if (this.mode !== 'fly') return this.onWheel?.(e);
      this.speed = THREE.MathUtils.clamp(this.speed * (e.deltaY > 0 ? 0.85 : 1.18), 3, 600);
    });
    window.addEventListener('keydown', (e) => {
      if (!this.enabled || isTyping()) return;
      this.keys.add(e.code);
      if (e.repeat) return;
      if (e.code === 'Space') this.jumpQueued = true;
      this.onKey?.(e);
    });
    window.addEventListener('keyup', (e) => this.keys.delete(e.code));
    window.addEventListener('blur', () => this.keys.clear());
  }

  get locked() {
    return document.pointerLockElement === this.dom;
  }

  /** Glide the camera to a position, optionally turning to look at a point (fly mode). */
  glideTo(p, lookAt) {
    this.gliding?.();
    const from = this.camera.position.clone();
    const to = new THREE.Vector3(...p);
    const y0 = this.yaw, p0 = this.pitch;
    let y1 = y0, p1 = p0;
    if (lookAt) {
      const d = new THREE.Vector3(...lookAt).sub(to);
      y1 = Math.atan2(-d.x, -d.z);
      p1 = Math.atan2(d.y, Math.hypot(d.x, d.z));
      while (y1 - y0 > Math.PI) y1 -= Math.PI * 2;
      while (y1 - y0 < -Math.PI) y1 += Math.PI * 2;
    }
    const lift = Math.min(150, from.distanceTo(to) * 0.15);
    this.gliding = tween(3, (k) => {
      this.camera.position.lerpVectors(from, to, k);
      this.camera.position.y += Math.sin(k * Math.PI) * lift;
      this.yaw = y0 + (y1 - y0) * k;
      this.pitch = p0 + (p1 - p0) * k;
    }, { easing: ease.inOutCubic, onDone: () => (this.gliding = null) });
  }

  /** The fly camera, one frame. */
  update(dt) {
    const cam = this.camera;
    const k = this.keys;
    if (!this.gliding && this.enabled) {
      const fwd = new THREE.Vector3(-Math.sin(this.yaw), 0, -Math.cos(this.yaw));
      const right = new THREE.Vector3(-fwd.z, 0, fwd.x);
      const move = new THREE.Vector3();
      if (k.has('KeyW')) move.add(fwd);
      if (k.has('KeyS')) move.sub(fwd);
      if (k.has('KeyD')) move.add(right);
      if (k.has('KeyA')) move.sub(right);
      if (k.has('Space')) move.y += 1;
      if (k.has('KeyC')) move.y -= 1;
      const fast = k.has('ShiftLeft') || k.has('ShiftRight') ? 4 : 1;
      if (move.lengthSq()) cam.position.addScaledVector(move.normalize(), this.speed * fast * dt);
    }
    const floor = this.groundAt(cam.position.x, cam.position.z) + 1.2;
    if (cam.position.y < floor) cam.position.y = floor;
    cam.rotation.set(this.pitch, this.yaw, 0);
  }
}

export function isTyping() {
  const el = document.activeElement;
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA');
}
