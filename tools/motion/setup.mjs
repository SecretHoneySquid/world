// Local text-to-motion (NVIDIA Kimodo) for the generate_animation tool. Everything lives in this
// folder (git-ignored): uv (bin/), a private Python 3.11 (python/), its venv (venv/), the Kimodo
// checkout (kimodo/), the weights (hf/, a Hugging Face cache) and prompt embeddings (cache/).
// The system Python is never touched.
//
//   npm run motion:setup    installs uv, Python, PyTorch (CUDA 12.8) and Kimodo (about 6 GB)
//   npm run motion:fetch    downloads the weights (about 17.5 GB): Kimodo-SOMA-RP-v1.2 and the
//                           LLM2Vec adapters freely, Meta-Llama-3-8B-Instruct only with access:
//                           accept its licence on https://huggingface.co/meta-llama/Meta-Llama-3-8B-Instruct,
//                           wait for approval, then put HF_TOKEN=<a read token> in world/.env
//   npm run motion:check    what is installed, as JSON
//
// The server finds the install by itself (server/anim-providers/kimodo.js); WORLD_MOTION_GEN=0
// in .env switches generation off. Uninstall: stop the server and delete this folder's venv/,
// python/, kimodo/, hf/, cache/, bin/ and .uv-cache/.
//
// Needs about 3 GB of free VRAM while generating, and about 17 GB of free RAM while the text
// encoder is loaded (it is dropped two minutes after the last job, and the worker stops after five).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const UV = path.join(DIR, 'bin', WIN ? 'uv.exe' : 'uv');
const PY = path.join(DIR, 'venv', WIN ? 'Scripts/python.exe' : 'bin/python');
const KIMODO_REPO = 'https://github.com/nv-tlabs/kimodo.git';
const KIMODO_COMMIT = 'e1c219c99b4b94ba48be1fb6a1cbc64ecee4c954'; // tested 2026-12-14
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';
const env = { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(DIR, 'python'), UV_CACHE_DIR: path.join(DIR, '.uv-cache'), UV_PYTHON_PREFERENCE: 'only-managed', UV_LINK_MODE: 'copy', SKIP_MOTION_CORRECTION_IN_SETUP: '1', HF_HOME: path.join(DIR, 'hf') };

function run(cmd, args, opts = {}) {
  console.log(`> ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', env, cwd: DIR, ...opts });
  if (r.status !== 0) {
    console.error(`failed (${r.error?.message ?? `exit ${r.status}`})`);
    process.exit(1);
  }
}

function setup() {
  if (!fs.existsSync(UV)) {
    if (!WIN) {
      console.error(`Put a uv binary at ${UV} (https://docs.astral.sh/uv/) and run this again.`);
      process.exit(1);
    }
    fs.mkdirSync(path.dirname(UV), { recursive: true });
    const zip = path.join(DIR, 'bin', 'uv.zip');
    run('curl', ['-sSL', '-o', zip, 'https://github.com/astral-sh/uv/releases/latest/download/uv-x86_64-pc-windows-msvc.zip']);
    run('tar', ['-xf', zip, '-C', path.dirname(UV)]);
    fs.rmSync(zip);
  }
  run(UV, ['python', 'install', '3.11', '--no-bin']);
  if (!fs.existsSync(PY)) run(UV, ['venv', '--python', '3.11', path.join(DIR, 'venv')]);
  run(UV, ['pip', 'install', '--python', PY, 'torch', '--index-url', TORCH_INDEX]);
  const src = path.join(DIR, 'kimodo');
  if (!fs.existsSync(path.join(src, '.git'))) {
    run('git', ['clone', KIMODO_REPO, src]);
  }
  run('git', ['-C', src, 'fetch', '--depth', '1', 'origin', KIMODO_COMMIT]);
  run('git', ['-C', src, 'checkout', '--detach', KIMODO_COMMIT]);
  run(UV, ['pip', 'install', '--python', PY, '-e', src, 'psutil']);
  console.log('Installed. Next: npm run motion:fetch (see the top of tools/motion/setup.mjs).');
}

// -I: isolated mode, so the "kimodo" checkout in this folder is not mistaken for the package.
if (process.argv.includes('--fetch')) {
  if (!fs.existsSync(PY)) {
    console.error('Not installed: run npm run motion:setup first.');
    process.exit(1);
  }
  const r = spawnSync(PY, ['-I', path.join(DIR, 'worker.py'), '--fetch'], { stdio: 'inherit', env, cwd: DIR });
  process.exit(r.status ?? 1);
} else if (process.argv.includes('--check')) {
  if (!fs.existsSync(PY)) {
    console.log(JSON.stringify({ installed: false }));
    process.exit(0);
  }
  const r = spawnSync(PY, ['-I', path.join(DIR, 'worker.py'), '--check'], { stdio: 'inherit', env, cwd: DIR });
  process.exit(r.status ?? 1);
} else setup();
