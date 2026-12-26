// A guard that patrols between points and chases any player who comes close.
// params: { "points": [[0, 0, 0], [10, 0, 0]], "speed": 2, "chase_speed": 4.5, "sight": 12, "damage": 10 }
const e = entity;
e.physics('kinematic');
const points = (params.points ?? []).map((p) => vec(p));
if (!points.length) points.push(e.position);
let i = 0, rest = 0;

onTick((dt) => {
  rest -= dt;
  const prey = players.nearest(e, params.sight ?? 12);
  const to = vec.sub(prey ? prey.position : points[i], e.position);
  to.y = 0;
  const distance = vec.len(to);
  if (!prey && distance < 0.5) {
    i = (i + 1) % points.length; // reached this patrol point: on to the next
    return;
  }
  if (prey && distance < 1.3) {
    e.play('idle');
    if (rest <= 0) {
      rest = 1; // one hit a second
      prey.damage(params.damage ?? 10);
      sound.play('thud', { at: e });
    }
    return;
  }
  const speed = prey ? params.chase_speed ?? 4.5 : params.speed ?? 2;
  e.move(vec.scale(vec.norm(to), speed * dt), { stick: true }); // walks on the ground, stops at walls
  e.yaw = vec.yawOf(to);
  e.play(prey ? 'run' : 'walk', { speed, moving: true });
});
