// A scripted build that exercises the whole pipeline without calling the API:
// "a valley with mountains, and the sun setting between them".
// It sends exactly the ops a real assistant turn would, with pauses that
// mimic streaming, so you can check rendering and multiplayer offline.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const STEPS = [
  ['set_environment', { kind: 'env', env: {
    sky: 'atmosphere', sun_elevation: 3.5, sun_azimuth: 0, haze: 0.35, sunset_vividness: 2.6,
    clouds: 0.3, fog_color: '#d89a6a', fog_density: 0.0003, stars: 0, grid: false, transition_seconds: 4,
  } }, 1800],
  ['create_terrain', { kind: 'upsert', entity: {
    kind: 'terrain', id: 'valley', name: 'Sunset valley', center: [0, -150], size: 1800, resolution: 220,
    base_height: 8, noise_height: 6, roughness: 0.35, palette: 'alpine', seed: 11,
    features: [
      { type: 'range', at: [-330, 450], to: [-250, -650], radius: 230, height: 280, sharpness: 1.2, seed: 3 },
      { type: 'range', at: [330, 450], to: [260, -650], radius: 230, height: 300, sharpness: 1.2, seed: 7 },
      { type: 'mountain', at: [-240, -830], radius: 280, height: 430, sharpness: 1.3, seed: 5 },
      { type: 'mountain', at: [240, -830], radius: 280, height: 460, sharpness: 1.3, seed: 9 },
      { type: 'valley', at: [0, 650], to: [0, -720], radius: 55, height: -14 },
      { type: 'hill', at: [130, 90], radius: 90, height: 22 },
      { type: 'hill', at: [-150, -220], radius: 110, height: 28 },
    ],
  } }, 2200],
  ['create_water', { kind: 'upsert', entity: {
    kind: 'water', id: 'river', name: 'River', center: [0, -150], size_x: 180, size_z: 1800, level: 1, color: '#2f6f8f', opacity: 0.88,
  } }, 1200],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'pine_forest', name: 'Pine forest', prefab: 'pine_tree', count: 1500, center: [0, -150],
    radius: 880, scale_min: 0.8, scale_max: 1.7, min_height: 5, max_height: 210, max_slope: 0.9, seed: 21,
  } }, 1400],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'valley_oaks', prefab: 'oak_tree', count: 90, center: [0, 0], radius: 420,
    scale_min: 0.8, scale_max: 1.3, max_height: 24, max_slope: 0.35, seed: 4,
  } }, 900],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'rocks', prefab: 'rock', count: 220, center: [0, -150], radius: 850,
    scale_min: 0.6, scale_max: 3, seed: 8,
  } }, 700],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'meadow_grass', prefab: 'grass', count: 1600, center: [0, 120], radius: 420,
    scale_min: 0.8, scale_max: 1.5, max_height: 22, max_slope: 0.4, seed: 2,
  } }, 600],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'wildflowers', prefab: 'flower', count: 350, center: [40, 120], radius: 300,
    color: '#ffd43b', max_height: 22, max_slope: 0.4, seed: 13,
  } }, 600],
  ['scatter', { kind: 'upsert', entity: {
    kind: 'scatter', id: 'clouds', prefab: 'cloud', count: 16, center: [0, -350], radius: 900,
    altitude: 420, scale_min: 4, scale_max: 8, seed: 30,
  } }, 900],
  ['create_object', { kind: 'upsert', entity: {
    kind: 'object', id: 'cabin', name: 'Cabin', prefab: 'house', position: [70, 0, 130], rotation_y: 200, scale: 1, color: '#8d5a3b',
  } }, 700],
  ['create_object', { kind: 'upsert', entity: {
    kind: 'object', id: 'campfire', name: 'Campfire', prefab: 'campfire', position: [84, 0, 150],
    light: { color: '#ff8a3d', intensity: 80, distance: 40, offset: [0, 1.2, 0] },
  } }, 700],
  ['create_object', { kind: 'upsert', entity: {
    kind: 'object', id: 'bridge', name: 'Wooden bridge', position: [0, 3, 40], snap_to_ground: false,
    parts: [
      { shape: 'box', size: [80, 0.6, 4], position: [0, 0, 0], color: '#7a5230', roughness: 0.9 },
      { shape: 'box', size: [80, 0.2, 0.2], position: [0, 1.1, 1.9], color: '#5c3d22' },
      { shape: 'box', size: [80, 0.2, 0.2], position: [0, 1.1, -1.9], color: '#5c3d22' },
      ...[-36, -18, 0, 18, 36].flatMap((x) => [
        { shape: 'cylinder', size: [0.3, 1.4, 0.3], position: [x, 0.7, 1.9], color: '#5c3d22' },
        { shape: 'cylinder', size: [0.3, 1.4, 0.3], position: [x, 0.7, -1.9], color: '#5c3d22' },
        { shape: 'cylinder', size: [0.6, 12, 0.6], position: [x, -6, 0], color: '#4a321c' },
      ]),
    ],
  } }, 900],
];

export async function runDemo(session, player) {
  const req = { rid: `demo-${Date.now()}`, player };
  session.system(`${player.name} started the demo build (no API call).`);
  session.status('thinking', player);
  await sleep(900);
  for (const [tool, op, wait] of STEPS) {
    session.status('building', player, tool);
    session.applyOp(op);
    await sleep(wait);
  }
  session.teleport(null, [0, 70, 420], [0, 60, -600]);
  await sleep(400);
  session.assistantDone(req, 'Here is your valley. The sun is setting right between the two peaks at the far end.');
}
