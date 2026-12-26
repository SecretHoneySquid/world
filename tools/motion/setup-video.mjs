// Local video-to-motion (NVIDIA GEM-X, https://github.com/NVlabs/GEM-X) for `npm run motion:video`
// (tools/motion/video.mjs). It lives next to the Kimodo install in this folder, git-ignored:
//
//   venv-gemx/          its own venv: GEM pins transformers 5.3 and pillow < 13, which Kimodo's
//                       venv/ does not have. It shares uv (bin/) and Python 3.11 (python/) with it.
//   gem-x/              the GEM-X checkout (Apache-2.0), at a tested commit
//   gem-x/weights/      GEM-X Body Pose, ViTPose and Body Motion weights (NVIDIA Open Model
//                       License) from huggingface.co/nvidia/GEM-X, and the YOLOX-X person detector
//                       (OpenMMLab, Apache-2.0) as yolox_humanart.onnx
//   gem-x/assets/soma/  the SOMA body rig (huggingface.co/nvidia/SOMA-X v0.3.3, Apache-2.0)
//
// Nothing is gated: no account, no token. No SMPL body model is used.
//
//   npm run motion:video-setup              installs PyTorch (CUDA 12.8) and GEM-X (about 5.5 GB),
//                                           then downloads the weights (about 7.5 GB; resumable)
//   npm run motion:video-setup -- --fetch   only the downloads
//   npm run motion:video-setup -- --check   what is installed, as JSON
//
// Uninstall: delete venv-gemx/ and gem-x/ (Kimodo's files are not touched).

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const UV = path.join(DIR, 'bin', WIN ? 'uv.exe' : 'uv');
export const GEMX_DIR = path.join(DIR, 'gem-x');
export const GEMX_PY = path.join(DIR, 'venv-gemx', WIN ? 'Scripts/python.exe' : 'bin/python');
const WEIGHTS = path.join(GEMX_DIR, 'weights');
const SOMA = path.join(GEMX_DIR, 'assets', 'soma');
const GEMX_REPO = 'https://github.com/NVlabs/GEM-X.git';
const GEMX_COMMIT = '4aef1452e5df171deff4f293c08e643eb450981e'; // tested 2026-12-14
const GEMX_HF = 'https://huggingface.co/nvidia/GEM-X/resolve/b111f2dcf3ebcf57965fd53499cb645dfa5ba25c';
const SOMA_HF = 'https://huggingface.co/nvidia/SOMA-X/resolve/d281db2d01553f7230c56e764cec00fe27ef23f7'; // tag v0.3.3
const YOLOX_ZIP = 'https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/yolox_x_8xb8-300e_humanart-a39d44ed.zip';
const TORCH_INDEX = 'https://download.pytorch.org/whl/cu128';

/** [file on disk, url] for every download. */
const FILES = [
  ...['body_s240000.ckpt', 'vitpose.pth', 'motion_native77_e774_s292175.ckpt', 'motion_stats_raw.npz', 'body_video_native77.yaml', 'LICENSE'].map((f) => [path.join(WEIGHTS, f), `${GEMX_HF}/${f}`]),
  ...['SOMA_neutral.npz', 'SOMA_template_rig.usda', 'SOMA_procedural_transforms.json', 'LICENSE'].map((f) => [path.join(SOMA, f), `${SOMA_HF}/${f}`]),
];
const YOLOX = path.join(WEIGHTS, 'yolox_humanart.onnx');

const env = { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(DIR, 'python'), UV_CACHE_DIR: path.join(DIR, '.uv-cache'), UV_PYTHON_PREFERENCE: 'only-managed', UV_LINK_MODE: 'copy' };

function run(cmd, args, opts = {}) {
  console.log(`> ${path.basename(cmd)} ${args.join(' ')}`);
  const r = spawnSync(cmd, args, { stdio: 'inherit', env, cwd: DIR, ...opts });
  if (r.status !== 0) {
    console.error(`failed (${r.error?.message ?? `exit ${r.status}`})`);
    process.exit(1);
  }
}

/** Downloads `url` to `file`, resuming a partial `.part` file; retries dropped connections. */
async function download(file, url) {
  const part = `${file}.part`;
  let size = null;
  for (let attempt = 1; attempt <= 40; attempt++) {
    const have = fs.existsSync(part) ? fs.statSync(part).size : 0;
    if (size != null && have === size) break;
    try {
      const res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {}, redirect: 'follow' });
      if (res.status === 416 && size == null) {
        // asked past the end: the part file is complete
        size = have;
        break;
      }
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const resumed = res.status === 206;
      const total = resumed ? Number(res.headers.get('content-range')?.split('/')[1]) : Number(res.headers.get('content-length'));
      if (Number.isFinite(total) && total > 0) size = total;
      const out = fs.createWriteStream(part, { flags: resumed ? 'a' : 'w' });
      let got = resumed ? have : 0, shown = 0;
      try {
        for await (const chunk of res.body) {
          if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
          got += chunk.length;
          if (size > 50e6 && got - shown > 250e6) {
            shown = got;
            console.log(`  ${path.basename(file)}: ${(got / 1e9).toFixed(2)} / ${(size / 1e9).toFixed(2)} GB`);
          }
        }
      } finally {
        await new Promise((r) => out.end(r));
      }
      if (size == null || fs.statSync(part).size === size) break;
    } catch (err) {
      console.log(`  ${path.basename(file)}: ${err.message}; resuming (attempt ${attempt})`);
      await new Promise((r) => setTimeout(r, Math.min(30, 2 * attempt) * 1000));
    }
  }
  const got = fs.existsSync(part) ? fs.statSync(part).size : 0;
  if (size == null || got !== size) throw new Error(`${path.basename(file)}: download incomplete (${got} of ${size ?? '?'} bytes)`);
  fs.renameSync(part, file);
}

async function fetchAll() {
  fs.mkdirSync(WEIGHTS, { recursive: true });
  fs.mkdirSync(SOMA, { recursive: true });
  for (const [file, url] of FILES) {
    if (fs.existsSync(file)) continue;
    console.log(`fetching ${path.relative(DIR, file)} ...`);
    await download(file, url);
  }
  if (!fs.existsSync(YOLOX)) {
    const zip = path.join(WEIGHTS, 'yolox_humanart.zip');
    if (!fs.existsSync(zip)) {
      console.log('fetching the YOLOX-X person detector (OpenMMLab) ...');
      await download(zip, YOLOX_ZIP);
    }
    if (!fs.existsSync(GEMX_PY)) throw new Error('install first (npm run motion:video-setup), then fetch');
    const py = 'import sys, zipfile, shutil\nwith zipfile.ZipFile(sys.argv[1]) as z:\n    m = next(n for n in z.namelist() if n.endswith("/end2end.onnx"))\n    with z.open(m) as s, open(sys.argv[2] + ".part", "wb") as t:\n        shutil.copyfileobj(s, t)\n';
    run(GEMX_PY, ['-I', '-c', py, zip, YOLOX]);
    fs.renameSync(`${YOLOX}.part`, YOLOX);
    fs.rmSync(zip);
  }
  console.log('all GEM-X weights are in', path.relative(process.cwd(), GEMX_DIR));
}

/** What is installed: { installed, weights, missing: [...] }. */
export function videoStatus() {
  const installed = fs.existsSync(GEMX_PY) && fs.existsSync(path.join(GEMX_DIR, 'gem', '__init__.py'));
  const missing = [...FILES.map(([f]) => f), YOLOX].filter((f) => !fs.existsSync(f)).map((f) => path.relative(DIR, f));
  return { installed, weights: missing.length === 0, missing };
}

function install() {
  if (!fs.existsSync(UV)) {
    console.error('uv is missing: run npm run motion:setup first (it installs uv and Python 3.11 into tools/motion).');
    process.exit(1);
  }
  run(UV, ['python', 'install', '3.11', '--no-bin']);
  if (!fs.existsSync(GEMX_PY)) run(UV, ['venv', '--python', '3.11', path.join(DIR, 'venv-gemx')]);
  run(UV, ['pip', 'install', '--python', GEMX_PY, 'torch==2.11.0', '--index-url', TORCH_INDEX]);
  if (!fs.existsSync(path.join(GEMX_DIR, '.git'))) run('git', ['clone', GEMX_REPO, GEMX_DIR]);
  run('git', ['-C', GEMX_DIR, 'fetch', '--depth', '1', 'origin', GEMX_COMMIT]);
  run('git', ['-C', GEMX_DIR, 'checkout', '--detach', GEMX_COMMIT]);
  run(UV, ['pip', 'install', '--python', GEMX_PY, '-e', `${GEMX_DIR}[video]`, 'psutil']);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) console.log(JSON.stringify(videoStatus()));
  else {
    if (!process.argv.includes('--fetch')) install();
    await fetchAll().catch((err) => {
      console.error(err.message);
      process.exit(1);
    });
    console.log('Ready. Next: npm run motion:video -- <video file> --name "<name>"');
  }
}
