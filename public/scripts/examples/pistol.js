// Pistol. E picks it up (held in the hand) and drops it again; left click shoots.
// params: { "damage": 25, "range": 120, "rate": 4 }
const e = entity, holder = e.controller;
onUse((player) => {
  if (!e.controller) e.control(player, { hold: true });
});
if (holder) ui.prompt('Click to shoot · E to drop', { to: holder });
onStop(() => holder && ui.prompt(null, { to: holder }));

let cooldown = 0;
onTick(async (dt) => {
  cooldown -= dt;
  if (!holder || !input.mouse.clicked || cooldown > 0) return;
  cooldown = 1 / (params.rate ?? 4);
  const from = holder.eye, dir = input.look, range = params.range ?? 120;
  sound.play('shot', { at: from });
  const hit = await physics.raycast(from, dir, range); // the holder and the pistol are not hit
  fx.beam(e.position, hit ? hit.point : vec.add(from, vec.scale(dir, range)), '#ffd98a');
  if (!hit) return;
  fx.burst(hit.point, '#ffd98a');
  if (hit.player) {
    hit.player.damage(params.damage ?? 25);
    ui.toast(`Hit ${hit.player.name}: ${Math.round(hit.player.health)} left`, { to: holder, seconds: 1.5 });
  }
  if (hit.entity) hit.entity.impulse(vec.scale(dir, 4)); // knocks loose things about
});
