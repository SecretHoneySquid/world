// Places scatters off the main thread, so the first blast in a big forest does not stall the server
// (server/destruct-terrain.js warms its placement cache with this). The same code as the browser's
// placement (destruct-ground.js placeScatter), on the ground the terrain, cities and water make.

import { parentPort } from 'node:worker_threads';
import { worldContext } from './zones.js';
import { placeScatter } from '../public/js/destruct-ground.js';

parentPort.on('message', ({ id, ground, scatters }) => {
  try {
    const ctx = worldContext({ entities: new Map(ground.map((e) => [e.id, e])), revision: 0 });
    const lists = scatters.map((e) => {
      const list = placeScatter(e, ctx);
      const out = new Float64Array(list.length * 4);
      list.forEach((it, i) => out.set([it.x, it.y, it.z, it.s], i * 4));
      return out;
    });
    parentPort.postMessage({ id, lists }, lists.map((l) => l.buffer));
  } catch (err) {
    parentPort.postMessage({ id, error: String(err?.message ?? err) });
  }
});
