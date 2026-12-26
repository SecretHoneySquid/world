#!/usr/bin/env node
// A video of someone moving -> an animation clip any humanoid can play:
//
//   npm run motion:video -- <video file> --name "<name>"
//
// 1. NVIDIA GEM-X reads the video on this machine's GPU (tools/motion/video_worker.py; installed
//    by `npm run motion:video-setup`): it finds the person, their 77 2D keypoints and body
//    features, predicts the motion over time, and pins the feet where it sees contact. Its motion
//    model pulls the torso toward average poses, so the hips and the back are then refitted to
//    the 2D keypoints it found (a dance came out with a third of the hip tilt the video shows).
//    Out comes a BVH on the 77-joint SOMA skeleton (the one Kimodo writes), turned so that the
//    camera is in front of the character.
// 2. The clean-up that mocap takes get (tools/anims/mocap.mjs fromVideo): smoothing, centring,
//    ground, travel, planted feet, the loop seam.
// 3. Clips of the registry library "video" (data/anims/video/, licence "private": the owner's
//    own material): "<name>" (the whole take; dances repeat) and, when the motion has one,
//    "<name> loop" (its best repeating stretch). The BVH and GEM-X's parameters (NPZ) are kept
//    in data/anims/video/src/. "<name>" becomes a quick pick and emote name (library alias).
//
// Options:
//   --name "<name>"          the clip's name (default: the file's name)
//   --start S --duration S   a part of the video, in seconds (GEM-X reads at most 60 s at a time)
//   --moving-camera          the camera pans or shakes (default: a camera that stands still)
//   --face dancer            turn the clip so the dancer faces forward on average (default
//                            "camera": the camera is in front of the character, as in the video)
//   --no-loop                a one-shot clip (default: dances and idles repeat)
//   --no-section             no "<name> loop" clip
//   --keep-travel            keep travel across the floor (default: taken out beyond 1.3 leg lengths)
//   --smooth N               smoothing window in frames (default 7; 0 for none)
//   --tags a,b               extra search words
//   --replace                overwrite the clips of that name (default: new ids "<name>-2"...)
//   --batch N                frames per GPU batch (default 4; 1 or 2 need less memory)
//   --detect-every N         find the person on every N-th frame (default 5; 1 = every frame,
//                            about 0.5 s of CPU each)
//   --cpu                    run on the CPU (slow, no GPU memory)
//   --no-refine              keep GEM-X's hips and back (default: refitted to the video's 2D keypoints)
//   --emphasis auto|K[,KD]   the hips' and back's movement at the beat made bigger: K across the
//                            picture, KD toward the camera (what one camera cannot measure);
//                            auto: by the gaps measured against the video (default 1: none)
//   --arch A                 the lower back's arch, 0 to 1.5 (default 0): the pelvis tipped forward
//                            and the lower back bent back ("butt out"), held in stances and
//                            pulsing with the hips on the beat; one camera from behind cannot see it
//   --version V              new clips "<name>_V" and "<name>_loop_V" ("<name> V") next to the old ones
//   --section-at A,B         the "<name> loop" clip from A to B seconds of the take (default: its
//                            best repeating stretch)
//   --work DIR               keep GEM-X's working files there (default: a temporary folder)
//   --from WORKDIR|FILE.npz  skip GEM-X: convert what an earlier run left in WORKDIR again, or
//                            export again from the parameters a clip kept (src/<clip>.npz; give
//                            the video too, for its details)
//
// Only use videos you may use: your own footage, or footage whose licence allows it
// (docs/unlimited-assets.md 3.4). The clips are for this server's own worlds.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
process.chdir(ROOT); // the server modules find data/ from the working directory

const { describeRig, encodeMotion } = await import('../../public/js/anim-core.js');
const { ANIMS_DIR, CLIP_ID, kindOf, words } = await import('../../server/anims.js');
const { SKELETONS } = await import('../anims/skeletons.mjs');
const { loadBvh, fromVideo } = await import('../anims/mocap.mjs');
const { GEMX_PY, videoStatus } = await import('./setup-video.mjs');

const LIB = 'video';
const DIR = path.join(ANIMS_DIR, LIB);
const CLIPS = path.join(DIR, 'clips');
const SRC = path.join(DIR, 'src');
const WORKER = path.join(ROOT, 'tools', 'motion', 'video_worker.py');
const MODEL = 'GEM-X Body Motion native77 (final775)';
const NOTE = 'Motion captured from a video the server owner supplied, for the owner\'s private use. The video may show someone else\'s choreography or animation (a render of an existing clip, a performer): do not share, stream or publish a world that plays these clips, or the clip files, unless the owner holds the rights to the video. Remove this library before that.';
const LIBRARY = {
  name: 'Motion captured from videos',
  author: 'videos supplied by this server\'s owner, captured with NVIDIA GEM-X',
  license: 'private',
  url: null,
  credit: 'Motion captured on this machine with NVIDIA GEM-X (NVIDIA Open Model License) from videos supplied by the server owner, for private use.',
  format: 'bvh',
  skeleton: 'soma',
  priority: 88,
  managed: 'tools/motion/video.mjs',
  aliases: {},
  note: NOTE,
};

// ---- arguments --------------------------------------------------------------------------------

function parseArgs(argv) {
  const opts = { tags: [] };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} needs a value`);
      return argv[++i];
    };
    if (a === '--name') opts.name = val();
    else if (a === '--start') opts.start = Number(val());
    else if (a === '--duration') opts.duration = Number(val());
    else if (a === '--moving-camera') opts.movingCamera = true;
    else if (a === '--face') opts.face = val();
    else if (a === '--no-loop') opts.loop = false;
    else if (a === '--no-section') opts.section = false;
    else if (a === '--keep-travel') opts.travel = 'keep';
    else if (a === '--smooth') opts.smooth = Number(val());
    else if (a === '--tags') opts.tags = val().split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);
    else if (a === '--replace') opts.replace = true;
    else if (a === '--batch') opts.batch = Number(val());
    else if (a === '--detect-every') opts.detectEvery = Number(val());
    else if (a === '--cpu') opts.cpu = true;
    else if (a === '--work') opts.work = path.resolve(val());
    else if (a === '--from') opts.from = path.resolve(val());
    else if (a === '--no-refine') opts.refine = false;
    else if (a === '--emphasis') opts.emphasis = val();
    else if (a === '--arch') opts.arch = Number(val());
    else if (a === '--version') opts.version = val();
    else if (a === '--section-at') opts.sectionAt = val().split(',').map(Number);
    else if (a.startsWith('--')) throw new Error(`unknown option ${a}`);
    else rest.push(a);
  }
  opts.input = rest[0] ? path.resolve(rest[0]) : null;
  if (opts.emphasis !== undefined && !/^(auto|\d+(\.\d+)?(,\d+(\.\d+)?)?)$/.test(opts.emphasis)) throw new Error('--emphasis is auto or <k>[,<k toward the camera>]');
  if (opts.version !== undefined && !/^[A-Za-z0-9][A-Za-z0-9_-]{0,15}$/.test(opts.version)) throw new Error('--version: letters, digits, _ and - (e.g. v2)');
  if (opts.sectionAt && !(opts.sectionAt.length === 2 && opts.sectionAt.every(Number.isFinite) && opts.sectionAt[1] > opts.sectionAt[0] + 1)) throw new Error('--section-at A,B: seconds, B at least 1 s after A');
  if (opts.arch !== undefined && !(opts.arch >= 0 && opts.arch <= 1.5)) throw new Error('--arch is 0 to 1.5');
  for (const k of ['start', 'duration', 'smooth', 'batch', 'detectEvery']) if (opts[k] !== undefined && !Number.isFinite(opts[k])) throw new Error(`--${k} must be a number`);
  if (opts.face && !['camera', 'dancer'].includes(opts.face)) throw new Error('--face is camera or dancer');
  if (!opts.input && !opts.from) throw new Error('usage: npm run motion:video -- <video file> --name "<name>" (see tools/motion/video.mjs)');
  return opts;
}

// ---- GEM-X ------------------------------------------------------------------------------------

/**
 * Runs the worker: video -> WORK/motion.bvh + motion.npz (and motion.pt, GEM-X's own result);
 * resolves to its JSON summary. fromPt / fromNpz: only the export again (the SOMA body on the
 * CPU, no GEM-X models), from the motion.pt of an earlier run or the motion.npz it exported.
 */
function runGemx(opts, work, { fromPt = null, fromNpz = null } = {}) {
  const again = fromPt ?? fromNpz;
  const args = ['-I', '-u', WORKER, '--input', opts.input ?? again, '--out', work, '--device', opts.cpu || again ? 'cpu' : 'cuda', '--batch', String(opts.batch ?? 4), '--camera', opts.movingCamera ? 'background' : 'static', '--face', opts.face ?? 'camera', '--detect-every', String(opts.detectEvery ?? 5)];
  if (fromPt) args.push('--from-pt', fromPt);
  else if (fromNpz) args.push('--from-npz', fromNpz);
  if (opts.refine === false) args.push('--no-refine');
  if (opts.emphasis) args.push('--emphasis', opts.emphasis);
  if (opts.arch) args.push('--arch', String(opts.arch));
  if (opts.start) args.push('--start', String(opts.start));
  if (opts.duration) args.push('--duration', String(opts.duration));
  return new Promise((resolve, reject) => {
    const proc = spawn(GEMX_PY, args, {
      cwd: path.dirname(WORKER),
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUNBUFFERED: '1', TORCH_ALLOW_TF32_CUBLAS_OVERRIDE: '0', HF_HUB_OFFLINE: '1' },
      stdio: ['ignore', 'pipe', 'inherit'],
      windowsHide: true,
    });
    let out = '';
    proc.stdout.on('data', (d) => (out += d));
    proc.on('error', reject);
    proc.on('exit', (code) => {
      const last = out.trim().split('\n').pop() ?? '';
      let res = null;
      try {
        res = JSON.parse(last);
      } catch {}
      if (code === 0 && res?.ok) resolve(res);
      else reject(new Error(res?.error ?? `GEM-X stopped (exit ${code})`));
    });
  });
}

// ---- the library --------------------------------------------------------------------------------

function readIndex() {
  try {
    const index = JSON.parse(fs.readFileSync(path.join(DIR, 'index.json'), 'utf8'));
    if (Array.isArray(index.clips)) return index;
  } catch {}
  return { library: LIB, clips: [] };
}

function ensureLibrary() {
  fs.mkdirSync(CLIPS, { recursive: true });
  fs.mkdirSync(SRC, { recursive: true });
  const file = path.join(DIR, 'library.json');
  if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(LIBRARY, null, 2) + '\n');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** A clip id for `base` that is free (or `base` itself with --replace). */
function freeClip(base, index, replace) {
  if (replace) return base;
  const taken = new Set(index.clips.map((c) => c.clip.toLowerCase()));
  for (let i = 1; i < 500; i++) {
    const clip = i === 1 ? base : `${base}-${i}`;
    if (!taken.has(clip.toLowerCase()) && !fs.existsSync(path.join(CLIPS, `${clip}.anim`))) return clip;
  }
  throw new Error('too many versions of this name; pick another name');
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/**
 * What the worker did to the hips and the back (video_worker.py section 4), for the clip's
 * report: refitted or not, the emphasis, and how much of the video's movement at the beat the
 * clip has (1 = as much as the video shows) before and after. Null when it did nothing.
 */
function torsoReport(t) {
  if (!t) return null;
  const beat = (m) => (m ? Object.fromEntries(Object.entries(m.beat).filter(([k]) => k !== 'band_hz')) : undefined);
  const e = t.emphasis && (t.emphasis.side !== 1 || t.emphasis.depth !== 1) ? t.emphasis : null;
  return { refit: !!t.refit, emphasis: e, arch: t.arch ?? null, beat_hz: t.video_match?.gemx?.beat_hz, video_match_at_beat: { gemx: beat(t.video_match?.gemx), refit: beat(t.video_match?.refit), emphasised: beat(t.video_match?.emphasised), arched: beat(t.video_match?.arched) } };
}

// ---- main -------------------------------------------------------------------------------------------

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const t0 = performance.now();
  let work = opts.from ?? opts.work;
  let gem = null;
  let tempWork = !opts.from && !opts.work;
  let earlier = null; // the clip whose saved parameters are exported again
  const npzOnly = opts.from && (/\.npz$/i.test(opts.from) || !fs.existsSync(path.join(opts.from, 'motion.pt')));
  if (npzOnly) {
    // GEM-X's parameters as an earlier export kept them (a clip's src/<clip>.npz, or a working
    // folder's motion.npz): the export again, into a folder of its own
    const npz = /\.npz$/i.test(opts.from) ? opts.from : path.join(opts.from, 'motion.npz');
    if (!fs.existsSync(npz)) throw new Error(`no GEM-X result in ${opts.from} (motion.pt or motion.npz)`);
    earlier = readIndex().clips.find((c) => c.params && path.resolve(DIR, c.params) === path.resolve(npz)) ?? null;
    work = opts.work ?? fs.mkdtempSync(path.join(os.tmpdir(), 'world-video-'));
    tempWork = !opts.work;
    fs.mkdirSync(work, { recursive: true });
    console.log(`Exporting the saved GEM-X parameters of ${path.basename(npz)} again (CPU) ...`);
    gem = await runGemx(opts, work, { fromNpz: npz });
    gem.video = earlier?.video ?? null; // (the worker does not see the video again)
    fs.writeFileSync(path.join(work, 'summary.json'), JSON.stringify(gem, null, 1));
  } else if (!opts.from) {
    if (!fs.existsSync(opts.input)) throw new Error(`no such file: ${opts.input}`);
    const st = videoStatus();
    if (!st.installed) throw new Error('GEM-X is not installed: run npm run motion:video-setup (about 13 GB of downloads, no account needed)');
    if (!st.weights) throw new Error(`GEM-X weights are missing (${st.missing.join(', ')}): run npm run motion:video-setup -- --fetch`);
    work ??= fs.mkdtempSync(path.join(os.tmpdir(), 'world-video-'));
    fs.mkdirSync(work, { recursive: true });
    console.log(`GEM-X: reading ${path.basename(opts.input)} (working files in ${work}) ...`);
    gem = await runGemx(opts, work);
    fs.writeFileSync(path.join(work, 'summary.json'), JSON.stringify(gem, null, 1));
  } else {
    gem = JSON.parse(fs.readFileSync(path.join(work, 'summary.json'), 'utf8'));
    opts.input ??= gem.video?.path ?? null;
    if (fs.existsSync(path.join(work, 'motion.pt'))) {
      // the BVH again from GEM-X's saved result (another --face, a fixed exporter); GEM-X's
      // own timings and memory stay those of the run that made it
      console.log('Exporting the saved GEM-X result again (CPU) ...');
      const again = await runGemx(opts, work, { fromPt: path.join(work, 'motion.pt') });
      gem = { ...gem, ...again, seconds: gem.seconds, memory: gem.memory, video: gem.video };
      fs.writeFileSync(path.join(work, 'summary.json'), JSON.stringify(gem, null, 1));
    }
  }

  const name = words(opts.name ?? path.basename(opts.input ?? 'video', path.extname(opts.input ?? ''))).join(' ').slice(0, 40) || 'video motion';
  const base = words(name).join('_').slice(0, 40);
  const kind = kindOf(name) === 'action' ? 'dance' : kindOf(name); // what a video is usually taken for
  const loop = opts.loop ?? ['dance', 'idle'].includes(kind);
  // --version v2: "<name>_v2" and "<name>_loop_v2", named "<name> v2", next to the old clips
  const ver = opts.version ? `_${opts.version}` : '';
  const verName = opts.version ? ` ${opts.version.replace(/[_-]+/g, ' ')}` : '';

  const { root, clip: track } = await loadBvh(path.join(work, 'motion.bvh'), { absolute: true });
  const rig = describeRig(root, { names: SKELETONS.soma });
  if (!rig.ok) throw new Error(`the captured skeleton was not understood (${rig.reason})`);
  const { motion, report, section } = fromVideo(root, rig, track, { loop, travel: opts.travel ?? 'auto', smooth: opts.smooth ?? 7, phrase: opts.section === false ? null : [3, 16], sectionAt: opts.sectionAt ?? null });
  const torso = torsoReport(gem.torso);
  if (torso) report.torso = torso;

  const meta = ensureLibrary();
  const index = readIndex();
  const created = new Date().toISOString();
  const video = opts.input ? { file: path.basename(opts.input), start: gem.video?.start ?? 0, seconds: gem.video?.seconds ?? null, fps: gem.video?.fps ?? null, size: gem.video?.size ?? null } : (earlier?.video ?? null);
  const tags = [...new Set([...opts.tags, ...words(name), ...(opts.version ? [opts.version.toLowerCase()] : []), kind, 'video', 'captured'])].slice(0, 12);
  const saved = [];
  const save = (clip, m, fields) => {
    const packed = zlib.deflateSync(encodeMotion(m), { level: 9 });
    fs.writeFileSync(path.join(CLIPS, `${clip}.anim`), packed);
    const entry = { clip, ...fields, duration: +m.duration.toFixed(2), loop: !!m.loop, bytes: packed.length, v: createHash('sha1').update(packed).digest('hex').slice(0, 8) };
    index.clips = [...index.clips.filter((c) => c.clip !== clip), entry];
    saved.push(entry);
    return entry;
  };
  const clip = freeClip(`${base}${ver}`, index, opts.replace);
  if (!CLIP_ID.test(clip)) throw new Error(`"${clip}" is not a usable clip id; pick another name`);
  // the source files: the BVH (cm, Y up, camera in front) and GEM-X's parameters
  fs.copyFileSync(path.join(work, 'motion.bvh'), path.join(SRC, `${clip}.bvh`));
  if (fs.existsSync(path.join(work, 'motion.npz'))) fs.copyFileSync(path.join(work, 'motion.npz'), path.join(SRC, `${clip}.npz`));
  const common = { kind, model: MODEL, created, video, source: `src/${clip}.bvh`, params: `src/${clip}.npz`, note: 'From a user-supplied video, for private use (see library.json note).' };
  const how = torso ? `; ${[torso.refit ? 'hips and back refitted to the video' : '', torso.emphasis ? `hip and back movement at the beat emphasised (${torso.emphasis.side}x across the picture, ${torso.emphasis.depth}x toward the camera)` : '', torso.arch ? `lower back arched (pelvis tipped forward up to ${torso.arch.deg_p95} deg, ${torso.arch.in_stances_mean ?? torso.arch.deg_mean} on average in stances)` : ''].filter(Boolean).join(', ')}` : '';
  save(clip, motion, { name: `${name}${verName}`, tags, desc: `${name}${verName}, captured from the video ${video?.file ?? ''}${how}`.trim(), ...common, report });
  if (section) {
    const sclip = freeClip(`${base}_loop${ver}`, index, opts.replace);
    const at = (t) => +(t + (video?.start ?? 0)).toFixed(2); // seconds of the video
    save(sclip, section.motion, { name: `${name} loop${verName}`, tags: [...tags, 'loop'].slice(0, 12), desc: `${name}${verName}: ${opts.sectionAt ? 'the stretch' : 'its best repeating stretch'} from ${at(section.report.from)} to ${at(section.report.to)} s of the video${how}`, ...common, report: { ...section.report, ...(torso ? { torso } : {}) } });
  } else if (opts.replace) {
    // (a stretch an earlier run of this name found is not left behind)
    index.clips = index.clips.filter((c) => c.clip !== `${base}_loop${ver}`);
    fs.rmSync(path.join(CLIPS, `${base}_loop${ver}.anim`), { force: true });
  }
  index.updated = created;
  // the whole take becomes a quick pick and an emote name ("/emote ordinary dance")
  const aliases = { ...(meta.aliases ?? {}), [`${name}${verName}`]: clip };
  writeAtomic(path.join(DIR, 'library.json'), JSON.stringify({ ...meta, aliases }, null, 2) + '\n');
  writeAtomic(path.join(DIR, 'index.json'), JSON.stringify(index));

  const took = (performance.now() - t0) / 1000;
  console.log(JSON.stringify({ ok: true, clips: saved.map((e) => ({ id: `${LIB}/${e.clip}`, name: e.name, seconds: e.duration, loop: e.loop, bytes: e.bytes, report: e.report })), gemx: gem.seconds ? { seconds: gem.seconds, memory: gem.memory } : undefined, wall_seconds: +took.toFixed(1) }, null, 1));
  console.log(`Play it with /emote ${name}${verName}, or clip: "${LIB}/${clip}" on a character (it shows in focus mode's Animation section).`);
  if (tempWork) fs.rmSync(work, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
