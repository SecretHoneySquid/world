// Crater patches (destruct-terrain.js) and city pits (destruct-pits.js) built off the main thread;
// crater-patch.js has the maths. Module worker: { id, job } in (job.type 'pit' for a pit, else a
// terrain patch), { id, result } or { id, error } out.

import { buildPatch, buildPit, transferables } from './crater-patch.js';

self.onmessage = (e) => {
  const { id, job } = e.data ?? {};
  try {
    const result = job?.type === 'pit' ? buildPit(job) : buildPatch(job);
    self.postMessage({ id, result }, transferables(result));
  } catch (err) {
    self.postMessage({ id, error: String(err?.message ?? err) });
  }
};
