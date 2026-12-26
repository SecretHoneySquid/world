// Lift / elevator platform. E on it (or a call from a "lift" event) sends it up or down; it carries whoever stands on it.
// params: { "height": 6, "speed": 2 }
const e = entity;
e.physics('kinematic'); // moved by this script; players and things ride on it
// Where "down" is. Kept in the entity's replicated state, so it survives reloads and joins.
if (e.state.base === undefined) e.state.base = e.position.y;

const toggle = () => {
  e.state.up = !e.state.up;
  sound.play('click', { at: e });
};
onUse(toggle);
on('lift', (data) => (!data || data.id === e.id) && toggle()); // another script: emit('lift', { id })

onTick((dt) => {
  const target = e.state.base + (e.state.up ? params.height ?? 6 : 0);
  const p = e.position, d = target - p.y;
  if (Math.abs(d) < 0.005) return;
  const step = Math.sign(d) * Math.min(Math.abs(d), (params.speed ?? 2) * dt);
  e.moveTo({ x: p.x, y: p.y + step, z: p.z });
});
