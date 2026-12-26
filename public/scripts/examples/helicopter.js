// Helicopter that hovers. E gets in and out. W/S forward and back, A/D turn, Space up, C down.
// params: { "speed": 18, "climb": 8, "seat": [0, 1, 0.5] }
const e = entity, pilot = e.controller;
e.physics('dynamic', { mass: 900, gravity: pilot ? 0 : 1, damping: 1, spin: 6 });
onUse((player) => {
  if (!e.controller) e.control(player, { seat: params.seat ?? [0, 1, 0.5], camera: 'third' });
});

let yaw = e.yaw, tilt = 0;
onTick((dt) => {
  if (!pilot) return;
  const forward = input.axis('KeyS', 'KeyW'), up = input.axis('KeyC', 'Space');
  yaw -= input.axis('KeyA', 'KeyD') * 70 * dt;
  tilt += (forward * 12 - tilt) * Math.min(1, 5 * dt); // nose down when flying forward
  e.setRotation(yaw, -tilt, 0);
  // Hovering: steer the velocity toward what the keys ask for; with no keys it comes to rest in the air.
  const dir = vec.fromYaw(yaw), max = params.speed ?? 18;
  const want = { x: dir.x * forward * max, y: up * (params.climb ?? 8), z: dir.z * forward * max };
  e.setVelocity(vec.lerp(e.velocity, want, Math.min(1, 2.5 * dt)));
  ui.text('heli', `${Math.round(e.position.y - e.ground)} m above the ground`, { to: pilot, y: 0.9 });
});
every(0.4, () => pilot && sound.play('engine', { at: e, volume: 0.5 }));
onStop(() => pilot && ui.remove('heli', { to: pilot }));
