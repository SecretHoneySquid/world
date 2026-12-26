// Grenade. E picks it up; left click throws one. The thrown one is a spawned copy running this
// same script with params.live: it bounces, then explodes when its fuse runs out.
// params: { "fuse": 2.5, "radius": 6, "damage": 60 }
const e = entity;
if (params.live) {
  e.physics('dynamic', { mass: 0.4, bounce: 0.4 });
  e.setVelocity(params.velocity);
  after(params.fuse ?? 2.5, () => {
    const at = e.position, r = params.radius ?? 6;
    fx.flash(at, '#ffb060');
    fx.burst(at, '#ff7030');
    sound.play('boom', { at });
    const near = physics.overlap(at, r);
    for (const p of near.players) {
      p.damage((params.damage ?? 60) * Math.max(0.2, 1 - p.distanceTo(at) / r));
      p.launch(vec.scale(vec.norm(vec.add(vec.sub(p.position, at), { x: 0, y: 1.5, z: 0 })), 11));
    }
    for (const o of near.entities) if (o.id !== e.id) o.impulse(vec.scale(vec.norm(vec.sub(o.position, at)), 8));
    e.remove();
  });
} else {
  const holder = e.controller;
  onUse((player) => {
    if (!e.controller) e.control(player, { hold: true });
  });
  if (holder) ui.prompt('Click to throw · E to drop', { to: holder });
  onStop(() => holder && ui.prompt(null, { to: holder }));
  onTick(() => {
    if (!holder || !input.mouse.clicked) return;
    const dir = input.look;
    world.spawn({
      name: 'live grenade',
      parts: [{ shape: 'sphere', size: [0.22, 0.22, 0.22], position: [0, 0.11, 0], color: '#3d4a2a' }],
      position: vec.add(holder.eye, vec.scale(dir, 0.8)),
      scripts: [{ name: script.name, params: { ...params, live: true, velocity: vec.add(vec.scale(dir, 16), { x: 0, y: 3, z: 0 }) } }],
    });
    sound.play('whoosh', { at: holder.eye });
  });
}
