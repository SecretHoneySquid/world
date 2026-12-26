// Kimodo (NVIDIA, https://github.com/nv-tlabs/kimodo): text-to-motion run locally on this
// machine's GPU, installed under tools/motion/ (see tools/motion/setup.mjs). Writes a BVH on
// the 77-joint SOMA skeleton that tools/anims/mocap.mjs turns into a clip like any mocap take.
//
// The Python side (tools/motion/worker.py) is started on the first request and kept warm: the
// 0.3B motion model sits on the GPU (under 3 GB), the 8B text encoder in system RAM (about
// 16 GB, bfloat16 on the CPU). It is told to drop the encoder after WORLD_MOTION_ENCODER_IDLE_S
// seconds without a job (default 120) and is stopped after WORLD_MOTION_IDLE_S (default 300),
// which hands all of it back to games. One job at a time; a job that overruns its time limit
// kills the worker (it is started again for the next one).
//
// Switched on by being installed; WORLD_MOTION_GEN=0 switches it off. Without an install the
// game behaves as if this file did not exist (no tool, no hint, no process).
// The gated Llama weights are downloaded with HF_TOKEN from the environment (world/.env, loaded
// by `npm start`), which the child process inherits; nothing here reads or logs it.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const DIR = path.resolve('tools', 'motion');
const PYTHON = path.join(DIR, 'venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
const WORKER = path.join(DIR, 'worker.py');
const HF_HOME = path.join(DIR, 'hf');
const HUB = path.join(HF_HOME, 'hub');
export const KIMODO_MODEL = 'Kimodo-SOMA-RP-v1.2';
const secondsEnv = (name, fallback) => {
  const v = Number(process.env[name]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};
const IDLE_MS = secondsEnv('WORLD_MOTION_IDLE_S', 300) * 1000;
const ENCODER_IDLE_MS = secondsEnv('WORLD_MOTION_ENCODER_IDLE_S', 120) * 1000;
// A job's time limit: a cold start reads 16 GB of encoder weights first.
const TIMEOUT_MS = secondsEnv('WORLD_MOTION_TIMEOUT_S', 120) * 1000;
const COLD_TIMEOUT_MS = secondsEnv('WORLD_MOTION_COLD_TIMEOUT_S', 420) * 1000;
const MAX_QUEUE = 3;

/** The code and the venv are there (weights may still be missing: see weights()). */
export const installed = () => fs.existsSync(PYTHON) && fs.existsSync(WORKER) && fs.existsSync(path.join(DIR, 'kimodo', 'kimodo', '__init__.py'));
const switchedOff = () => process.env.WORLD_MOTION_GEN === '0';

/** First file in a Hugging Face cache snapshot of `repo` that matches each name, or null. */
function snapshotHas(repo, files) {
  const dir = path.join(HUB, `models--${repo.replace('/', '--')}`, 'snapshots');
  let snaps = [];
  try {
    snaps = fs.readdirSync(dir);
  } catch {
    return false;
  }
  return snaps.some((s) => files.every((f) => fs.existsSync(path.join(dir, s, f))));
}

let weightsCache = null;
/** Which weights are downloaded: { model, encoder, missing: [...] } (checked at most every 20 s). */
export function weights() {
  if (weightsCache && Date.now() - weightsCache.at < 20_000) return weightsCache;
  const model = snapshotHas(`nvidia/${KIMODO_MODEL}`, ['config.yaml', 'model.safetensors']);
  const adapters = snapshotHas('McGill-NLP/LLM2Vec-Meta-Llama-3-8B-Instruct-mntp', ['adapter_model.safetensors', 'config.json']) && snapshotHas('McGill-NLP/LLM2Vec-Meta-Llama-3-8B-Instruct-mntp-supervised', ['adapter_model.safetensors']);
  const llama = snapshotHas('meta-llama/Meta-Llama-3-8B-Instruct', ['config.json', 'tokenizer.json', ...[1, 2, 3, 4].map((i) => `model-0000${i}-of-00004.safetensors`)]);
  const missing = [!model && `the motion model (${KIMODO_MODEL})`, !adapters && 'the LLM2Vec text-encoder adapters', !llama && 'the Meta-Llama-3-8B-Instruct weights (gated on Hugging Face)'].filter(Boolean);
  weightsCache = { at: Date.now(), model, encoder: adapters && llama, missing };
  return weightsCache;
}

/** { ok } or { ok: false, reason } for "can a job run now". */
export function readiness() {
  if (!installed()) return { ok: false, reason: 'the motion generator is not installed on this server' };
  if (switchedOff()) return { ok: false, reason: 'motion generation is switched off on this server (WORLD_MOTION_GEN=0)' };
  const w = weights();
  if (w.missing.length) {
    const gated = !w.encoder;
    return { ok: false, reason: `the motion model is not ready (not downloaded yet: ${w.missing.join(', ')}).${gated ? ' The server owner has to accept the Meta Llama 3 licence on Hugging Face, put HF_TOKEN in .env and run npm run motion:fetch.' : ' The server owner has to run npm run motion:fetch.'}` };
  }
  return { ok: true };
}

// ---- the worker process -------------------------------------------------------------------------

let worker = null; // { proc, pending: Map(id -> { resolve, reject }), started: Promise, encoderLoaded }
let nextId = 1;
let idleTimer = null, encoderTimer = null;

function startWorker() {
  const proc = spawn(PYTHON, ['-I', '-u', WORKER], { // -I: the kimodo/ checkout next to worker.py is not the package
    cwd: DIR,
    env: { ...process.env, HF_HOME, TEXT_ENCODER_DEVICE: 'cpu', TEXT_ENCODER_MODE: 'local', PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', HF_HUB_DISABLE_PROGRESS_BARS: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const w = { proc, pending: new Map(), encoderLoaded: false, exited: false };
  let ready;
  w.started = new Promise((resolve, reject) => (ready = { resolve, reject }));
  w.started.catch(() => {});
  readline.createInterface({ input: proc.stdout }).on('line', (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return console.log('[motion]', line.slice(0, 300));
    }
    if (msg.ready) return ready.resolve(msg);
    const p = w.pending.get(msg.id);
    if (p) {
      w.pending.delete(msg.id);
      p.resolve(msg);
    }
  });
  readline.createInterface({ input: proc.stderr }).on('line', (line) => {
    if (/\d+%\|/.test(line) || !line.trim()) return; // progress bars
    console.log('[motion]', line.slice(0, 400));
  });
  proc.on('error', (err) => ready.reject(err));
  proc.on('exit', (code, signal) => {
    w.exited = true;
    ready.reject(new Error(`the motion worker exited (${signal ?? code})`));
    for (const p of w.pending.values()) p.reject(new Error(`the motion worker stopped (${signal ?? code})`));
    w.pending.clear();
    if (worker === w) worker = null;
    console.log(`[motion] worker ${proc.pid} stopped (${signal ?? `exit ${code}`})`);
  });
  console.log(`[motion] worker ${proc.pid} starting`);
  return w;
}

function call(w, op, args = {}, timeoutMs = TIMEOUT_MS) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      w.pending.delete(id);
      stopWorker(w, `${op} took longer than ${Math.round(timeoutMs / 1000)} s`);
      reject(new Error(`the motion generator took longer than ${Math.round(timeoutMs / 1000)} s and was stopped; try again, perhaps with a shorter duration`));
    }, timeoutMs);
    w.pending.set(id, {
      resolve: (m) => (clearTimeout(timer), resolve(m)),
      reject: (e) => (clearTimeout(timer), reject(e)),
    });
    w.proc.stdin.write(JSON.stringify({ id, op, ...args }) + '\n');
  });
}

/**
 * Ends the worker this module started, and only it: its stdin closes (it exits by itself between
 * jobs); if it is still there (stuck, or busy past its time limit), its process tree is killed by
 * its own pid. On Windows the venv's python.exe is a launcher with the real interpreter as its
 * child, which killing the launcher alone would leave running.
 */
function stopWorker(w, why) {
  if (!w || w.exited) return;
  console.log(`[motion] stopping worker ${w.proc.pid}: ${why}`);
  try {
    w.proc.stdin.end();
  } catch {}
  const kill = () => {
    if (w.exited) return;
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(w.proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    else w.proc.kill('SIGKILL');
  };
  const t = setTimeout(kill, why === 'idle' || why === 'shutdown' ? 5000 : 0);
  t.unref?.();
  if (worker === w) worker = null;
}

function armIdle() {
  clearTimeout(idleTimer);
  clearTimeout(encoderTimer);
  const w = worker;
  if (!w) return;
  encoderTimer = setTimeout(() => {
    if (worker === w && w.encoderLoaded && !busy) call(w, 'unload_encoder', {}, 60_000).then(() => (w.encoderLoaded = false)).catch(() => {});
  }, ENCODER_IDLE_MS);
  idleTimer = setTimeout(() => worker === w && !busy && stopWorker(w, 'idle'), IDLE_MS);
  encoderTimer.unref?.();
  idleTimer.unref?.();
}

// ---- jobs --------------------------------------------------------------------------------------

let busy = false;
let queued = 0;
let chain = Promise.resolve();
// Measured times of recent jobs (seconds), for the estimate the speaker hears.
const recent = { warm: [], cold: [] };

/** Roughly how long a job takes now: { seconds, cold }. */
export function estimate({ seconds = 5 } = {}) {
  const cold = !worker || !worker.encoderLoaded;
  const list = cold ? recent.cold : recent.warm;
  const avg = list.length ? list.reduce((a, b) => a + b, 0) / list.length : null;
  // until measured: the denoiser takes a few seconds per 5 s of motion; a cold start loads 16 GB
  const base = avg ?? (cold ? 60 : 12);
  return { seconds: Math.round(base * (0.7 + (0.3 * seconds) / 5) + queued * 15), cold };
}

/**
 * One text-to-motion job: writes `out` (a .bvh). Resolves to the worker's answer
 * ({ bvh, frames, fps, contacts, seconds: {...}, memory: {...}, text }); rejects with an Error
 * whose message can be shown to the speaker.
 */
export function generateBvh({ prompt, seconds, seed = null, out, steps = 100 }) {
  const r = readiness();
  if (!r.ok) return Promise.reject(Object.assign(new Error(r.reason), { code: 'not_ready' }));
  if (queued >= MAX_QUEUE) return Promise.reject(Object.assign(new Error('the motion generator is busy with other requests; try again in a minute'), { code: 'busy' }));
  queued++;
  const job = chain.then(async () => {
    busy = true;
    clearTimeout(idleTimer);
    clearTimeout(encoderTimer);
    const t0 = performance.now();
    try {
      const cold = !worker || !worker.encoderLoaded;
      worker ??= startWorker();
      const w = worker;
      await Promise.race([w.started, new Promise((_, rej) => setTimeout(() => rej(new Error('the motion worker did not start within 90 s')), 90_000))]).catch((err) => {
        stopWorker(w, 'no start');
        throw err;
      });
      const res = await call(w, 'generate', { prompt, duration: seconds, seed, out, steps }, cold ? COLD_TIMEOUT_MS : TIMEOUT_MS);
      if (!res.ok) throw Object.assign(new Error(res.error || 'generation failed'), { code: res.code });
      if (!res.cached_prompt) w.encoderLoaded = true;
      const took = (performance.now() - t0) / 1000;
      const list = cold && !res.cached_prompt ? recent.cold : recent.warm;
      list.push(took);
      if (list.length > 5) list.shift();
      return res;
    } finally {
      busy = false;
      queued--;
      armIdle();
    }
  });
  chain = job.catch(() => {});
  return job;
}

/** Stops the worker now (for tests and shutdown). */
export function shutdownMotionWorker() {
  if (worker) stopWorker(worker, 'shutdown');
}

// ---- as an animation provider (./index.js) -------------------------------------------------------

export const kimodo = {
  id: 'generated',
  label: 'Kimodo text-to-motion (local)',
  kind: 'text-to-motion',
  paid: false,
  library: {
    name: 'Animations generated for this game',
    author: `generated on this server with NVIDIA Kimodo (${KIMODO_MODEL})`,
    license: 'CC0',
    url: 'https://github.com/nv-tlabs/kimodo',
    credit: `Motion generated with NVIDIA Kimodo (${KIMODO_MODEL}, NVIDIA Open Model License). Built with Meta Llama 3 (its text encoder, Meta Llama 3 Community License).`,
  },
  enabled: () => installed() && !switchedOff(),
  ready: () => readiness().ok,
  estimate: ({ seconds = 5 } = {}) => ({ seconds: estimate({ seconds }).seconds, cost_usd: 0 }),
  async generate({ description, seconds, seed = null }, { workDir, name = 'motion' }) {
    const out = path.join(workDir, `${name}.bvh`);
    const res = await generateBvh({ prompt: description, seconds, seed, out });
    return { format: 'bvh', file: res.bvh, skeleton: 'soma', credit: kimodo.library.credit, result: res };
  },
};
