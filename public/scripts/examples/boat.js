// Boat. E gets in and out. W/S throttle, A/D rudder. It floats at the water level and bobs.
// params: { "speed": 12, "seat": [0, 0.6, -0.5] }
const e = entity, pilot = e.controller;
e.physics('kinematic'); // we move it ourselves; it carries whoever stands on deck
onUse((player) => {
  if (!e.controller) e.control(player, { seat: params.seat ?? [0, 0.6, -0.5], camera: 'third' });
});

let speed = 0, yaw = e.yaw;
onTick((dt) => {
  const afloat = e.water > e.ground; // is there water under it?
  const throttle = pilot ? input.axis('KeyS', 'KeyW') : 0;
  const rudder = pilot ? input.axis('KeyA', 'KeyD') : 0;
  // Heavy: slow to speed up and to stop. Aground it stops quickly.
  speed += (throttle * (params.speed ?? 12) - speed) * Math.min(1, dt * (afloat ? 0.8 : 6));
  yaw -= rudder * 40 * dt * Math.max(-1, Math.min(1, speed / 3)); // the rudder needs way on
  const surface = (afloat ? e.water : e.ground) + Math.sin(time.now * 1.7) * 0.05;
  const dir = vec.fromYaw(yaw);
  // move() slides along the shore and other solid things instead of going through them.
  e.move({ x: dir.x * speed * dt, y: surface - e.position.y, z: dir.z * speed * dt }, { fly: true });
  e.setRotation(yaw, speed * 0.3, rudder * speed * 0.6);
  if (pilot) ui.text('boat', `${Math.abs(speed * 1.94).toFixed(0)} knots`, { to: pilot, y: 0.9 });
});
onStop(() => pilot && ui.remove('boat', { to: pilot }));
