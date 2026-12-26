// The floor is lava: attach to the lava object. Touching it burns and puts you back on the last
// safe place you stood (anything higher than the lava's surface).
// params: { "damage": 34 }
const top = () => entity.position.y + entity.size.y;
const safe = new Map(); // player id -> last safe spot

every(0.25, () => {
  for (const p of players.all) if (p.walking && p.grounded && p.position.y > top() + 0.3) safe.set(p.id, p.position);
});

onTouch((player) => {
  fx.burst(player.position, '#ff5a1f');
  sound.play('thud', { at: player.position });
  player.damage(params.damage ?? 34);
  const spot = safe.get(player.id);
  if (spot) player.teleport(spot);
  else player.launch({ x: 0, y: 12, z: 0 }); // nowhere safe known yet: hop out
  if (player.health <= 0) {
    player.health = 100;
    ui.toast('You burned up. Back to the start of the platforms.', { to: player, style: 'lose' });
  } else ui.toast('Too hot!', { to: player, seconds: 1.5 });
});
onPlayerLeave((player) => safe.delete(player.id));
