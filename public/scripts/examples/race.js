// Checkpoint race (a world script). Players pass the gates in order; the first gate starts their
// clock, the last one stops it. The first to finish wins.
// params: { "checkpoints": ["gate_1", "gate_2", "gate_3"], "radius": 4 }
const gates = (params.checkpoints ?? []).map((id) => world.find(id)).filter(Boolean);
if (gates.length < 2) log('The race needs at least two checkpoints that exist; got', params.checkpoints);

gates.forEach((gate, i) =>
  onEnterZone({ at: gate, radius: params.radius ?? 4 }, (player) => {
    const next = player.vars.gate ?? 0; // per-player, replicated
    if (i !== next) return; // gates count only in order
    if (i === 0) player.vars.start = time.now;
    player.vars.gate = next + 1;
    fx.pillar(gate, '#7fff9a');
    sound.play('coin', { at: gate });
    if (next + 1 < gates.length) return ui.toast(`Checkpoint ${next + 1} of ${gates.length}`, { to: player });
    // Finished.
    const seconds = (time.now - player.vars.start).toFixed(1);
    player.vars.gate = 0;
    player.vars.best = Math.min(player.vars.best ?? Infinity, Number(seconds));
    ui.remove('race', { to: player });
    if (vars.winner) return ui.toast(`Finished in ${seconds} s`, { to: player });
    vars.winner = player.name;
    ui.toast(`${player.name} wins in ${seconds} s!`, { style: 'win', seconds: 6 });
    sound.play('win');
    after(10, () => (vars.winner = null)); // then a new race can be won
  }),
);

every(0.1, () => {
  for (const p of players.all) if ((p.vars.gate ?? 0) > 0) ui.text('race', `${(time.now - p.vars.start).toFixed(1)} s`, { to: p, y: 0.08 });
});
