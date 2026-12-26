// Arcade plane. E gets in and out. W/S throttle, A/D turn (it banks), Up/Down arrows pitch.
// params: { "max_speed": 45, "seat": [0, 1, 0] }
const e = entity, pilot = e.controller;
// With a pilot it flies (no gravity, we set its velocity); without one it is a heavy thing that falls and rests.
e.physics('dynamic', { mass: 600, gravity: pilot ? 0 : 1, damping: 0.3, spin: 4 });
onUse((player) => {
  if (!e.controller) e.control(player, { seat: params.seat ?? [0, 1, 0], camera: 'third' });
});

const max = params.max_speed ?? 45;
let speed = e.speed, yaw = e.yaw, pitch = e.pitch, roll = 0;
onTick((dt) => {
  if (!pilot) return;
  // The real speed of the body caps ours: after hitting a wall we are slow again.
  speed = Math.min(speed, e.speed + 4);
  speed = Math.max(0, Math.min(max, speed + input.axis('KeyS', 'KeyW') * 14 * dt));
  const lift = Math.min(1, speed / (max * 0.35)); // too slow: no control, it sinks
  const turn = input.axis('KeyA', 'KeyD');
  yaw -= turn * 55 * dt * lift; // headings: 0 = south (+Z), 90 = east; turning right lowers it
  pitch = Math.max(-50, Math.min(50, pitch + input.axis('ArrowDown', 'ArrowUp') * 40 * dt * lift));
  roll += (turn * 35 - roll) * Math.min(1, 4 * dt); // bank into the turn (visual)
  e.setRotation(yaw, pitch, roll);
  const f = e.forward;
  e.setVelocity({ x: f.x * speed, y: f.y * speed - (1 - lift) * 10, z: f.z * speed });
  ui.text('plane', `${Math.round(speed * 3.6)} km/h · ${Math.round(e.position.y - e.ground)} m up`, { to: pilot, y: 0.9 });
});
onStop(() => pilot && ui.remove('plane', { to: pilot }));
