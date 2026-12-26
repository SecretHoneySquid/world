// Trampoline / jump pad: whoever touches it is thrown up.
// params: { "power": 14, "forward": 0 }
onTouch((player) => {
  if (player.velocity.y > 1) return; // already on the way up
  const f = entity.forward, push = params.forward ?? 0;
  player.launch({ x: f.x * push, y: params.power ?? 14, z: f.z * push });
  sound.play('jump', { at: entity });
  fx.ring(entity, 1.5);
});
