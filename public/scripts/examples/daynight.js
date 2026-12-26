// Day and night cycle (a world script). The sun follows the clock every player shares, so
// everyone sees the same time of day.
// params: { "day_minutes": 10 }
const length = (params.day_minutes ?? 10) * 60;
every(2, () => {
  const t = (time.now % length) / length; // 0..1 through the day; 0 = sunrise
  const elevation = Math.max(-30, Math.sin(t * Math.PI * 2) * 60); // the sky allows -30..90
  world.setEnv({ sun_elevation: Math.round(elevation * 10) / 10, sun_azimuth: Math.round((90 + t * 360) % 360) }, 2);
  vars.hour = Math.floor((6 + t * 24) % 24);
});
