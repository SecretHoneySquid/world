// Teleporter pad: step on it and you are at the destination. Give the destination pad the same
// script pointing back for a two-way pair (arriving does not set the other one off).
// params: { "to": "pad_b", "radius": 1.5 }
onEnterZone(params.radius ?? 1.5, (player) => {
  const dest = world.find(params.to);
  if (!dest) return log('No destination called', params.to);
  const p = dest.position;
  player.teleport({ x: p.x, y: p.y + 0.2, z: p.z });
  fx.pillar(entity, '#7fefff');
  fx.pillar(dest, '#7fefff');
  sound.play('whoosh', { at: dest });
});
