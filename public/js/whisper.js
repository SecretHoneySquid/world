// Local speech-to-text: OpenAI's Whisper running in the browser through transformers.js.
// Free, no API key, and the audio never leaves this machine: only the model files are downloaded
// (once; the browser caches them).
//
// This file plays two roles. Imported by the page it exports the API below: microphone capture
// (MicRecorder), silence trimming, and transcribe(). Started as a module worker (by spawn(), from this
// same URL) it loads the model and runs inference there, so the 3D view keeps rendering meanwhile.

const TRANSFORMERS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1';
const MODEL = 'onnx-community/whisper-base'; // multilingual: accented English and Swedish both work
export const SAMPLE_RATE = 16000;

// Tried in order. On WebGPU the full-precision encoder runs on the GPU (the setup Hugging Face's own
// WebGPU Whisper demo uses). Without a GPU, 8-bit weights on WebAssembly keep the download and CPU time
// down. `bytes` is the model download (the CDN often omits Content-Length, so progress is measured
// against this); the ONNX runtime itself adds ~22 MB.
const RUNTIMES = [
  { device: 'webgpu', bytes: 209e6, dtype: { encoder_model: 'fp32', decoder_model_merged: 'q4' } },
  { device: 'wasm', bytes: 80e6, dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' } },
];

const IN_WORKER = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;

// ---- page side --------------------------------------------------------------

const status = { state: 'idle', progress: 0, device: null, error: null };
const watchers = new Set();
const waiting = new Map();
let worker = null;
let loading = null;
let loadCallbacks = null;
let nextId = 1;

/** Current model state: { state: 'idle'|'loading'|'warming'|'ready'|'error', progress 0..1, device, error }. */
export function whisperStatus() {
  return { ...status };
}

/** Calls fn(status) whenever the model state or download progress changes. Returns an unsubscribe function. */
export function onWhisperStatus(fn) {
  watchers.add(fn);
  return () => watchers.delete(fn);
}

function setStatus(patch) {
  Object.assign(status, patch);
  for (const fn of watchers) fn(whisperStatus());
}

/**
 * Starts downloading and compiling the model (once). Resolves with the runtime used: 'webgpu' or 'wasm'.
 * `device: 'wasm'` skips the GPU (only honoured by the call that starts the load).
 */
export function loadWhisper({ device } = {}) {
  if (loading) return loading;
  loading = new Promise((resolve, reject) => (loadCallbacks = { resolve, reject }));
  loading.catch(() => {});
  setStatus({ state: 'loading', progress: 0, error: null });
  try {
    spawn().postMessage({ type: 'load', device });
  } catch (err) {
    fail(err);
  }
  return loading;
}

/**
 * Transcribes mono 16 kHz PCM. `language` is a Whisper language name or code ('english', 'sv', ...).
 * Loads the model first if needed. Resolves with cleaned-up text ('' when nothing was said).
 */
export async function transcribe(audio, language = 'english') {
  await loadWhisper();
  const id = nextId++;
  const pcm = Float32Array.from(audio);
  const text = await new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    worker.postMessage({ type: 'transcribe', id, audio: pcm, language }, [pcm.buffer]);
  });
  return cleanTranscript(text);
}

function spawn() {
  if (worker) return worker;
  worker = new Worker(import.meta.url, { type: 'module' });
  worker.onmessage = ({ data: m }) => {
    if (m.type === 'progress') {
      if (status.state === 'loading') setStatus({ progress: Math.max(status.progress, m.progress) });
    } else if (m.type === 'warming') setStatus({ state: 'warming', progress: 1, device: m.device });
    else if (m.type === 'ready') {
      setStatus({ state: 'ready', progress: 1, device: m.device });
      loadCallbacks?.resolve(m.device);
    } else if (m.type === 'failed') fail(new Error(m.error));
    else if (m.type === 'result') {
      const job = waiting.get(m.id);
      waiting.delete(m.id);
      if (m.error) job?.reject(new Error(m.error));
      else job?.resolve(m.text);
    }
  };
  worker.onerror = (ev) => {
    ev.preventDefault?.();
    fail(new Error(ev.message || 'the speech worker could not start'));
  };
  return worker;
}

/** Model could not load: reject everything and reset, so a later loadWhisper() starts over. */
function fail(err) {
  worker?.terminate();
  worker = null;
  loading = null;
  loadCallbacks?.reject(err);
  loadCallbacks = null;
  for (const job of waiting.values()) job.reject(err);
  waiting.clear();
  setStatus({ state: 'error', error: err.message });
}

const LANGUAGES = { en: 'english', sv: 'swedish', de: 'german', es: 'spanish', fr: 'french', nb: 'norwegian', no: 'norwegian', da: 'danish', fi: 'finnish', it: 'italian', nl: 'dutch', pt: 'portuguese', pl: 'polish' };

/** Maps a BCP-47 tag from the language picker ('en-US', 'sv-SE') to Whisper's language name. */
export function whisperLanguage(tag = 'en-US') {
  const code = String(tag).toLowerCase().split(/[-_]/)[0];
  return LANGUAGES[code] ?? code;
}

/** Drops Whisper's non-speech annotations and stock hallucinations, and a trailing full stop (commands like "next"). */
export function cleanTranscript(text) {
  const t = String(text ?? '')
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|♪+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (/^(thanks? (you )?for watching|subtitles by|please subscribe)\b/i.test(t)) return '';
  return t.replace(/[.!。]+$/, '').trim();
}

/**
 * Cuts leading and trailing silence (keeping a little padding) and evens out a quiet microphone.
 * Returns null when the clip holds nothing louder than background noise.
 */
export function trimSilence(audio, rate = SAMPLE_RATE) {
  const frame = Math.round(rate * 0.02);
  const n = Math.floor(audio.length / frame);
  if (n < 5) return null;
  const rms = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = i * frame; j < (i + 1) * frame; j++) sum += audio[j] * audio[j];
    rms[i] = Math.sqrt(sum / frame);
  }
  const sorted = Float32Array.from(rms).sort();
  const floor = sorted[Math.floor(n * 0.1)];
  const loud = sorted[n - 1];
  if (loud < 0.003) return null; // muted or disconnected microphone
  const threshold = Math.min(Math.max(floor * 2.5, 0.002), loud * 0.1);
  let first = 0;
  while (first < n && rms[first] <= threshold) first++;
  let last = n - 1;
  while (last > first && rms[last] <= threshold) last--;
  if (last - first < 4) return null; // a click, not speech
  const pad = Math.round(rate * 0.3);
  const out = audio.slice(Math.max(0, first * frame - pad), Math.min(audio.length, (last + 1) * frame + pad));
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  const gain = Math.min(10, 0.7 / Math.max(peak, 1e-4));
  if (gain > 1) for (let i = 0; i < out.length; i++) out[i] *= gain;
  return out;
}

/** Resamples mono PCM to 16 kHz with the browser's own (band-limited) resampler. */
export async function resampleTo16k(pcm, rate) {
  if (rate === SAMPLE_RATE || !pcm.length) return pcm;
  const ctx = new OfflineAudioContext(1, Math.ceil((pcm.length * SAMPLE_RATE) / rate), SAMPLE_RATE);
  const buf = ctx.createBuffer(1, pcm.length, rate);
  buf.copyToChannel(pcm, 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  return (await ctx.startRendering()).getChannelData(0);
}

// Audio worklet that forwards raw microphone samples to the page in small blocks.
const TAP = `registerProcessor('pcm-tap', class extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(512); this.n = 0; }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) for (let i = 0; i < ch.length; i++) {
      this.buf[this.n++] = ch[i];
      if (this.n === this.buf.length) { this.port.postMessage(this.buf, [this.buf.buffer]); this.buf = new Float32Array(512); this.n = 0; }
    }
    return true;
  }
});`;

/**
 * Push-to-talk microphone capture. start() begins a clip, stop() resolves with it as 16 kHz mono PCM.
 * The microphone stays open for a little while after a clip so the next one starts instantly, and the
 * last ~0.3 s before start() is kept so a first syllable spoken while pressing the key is not lost.
 */
export class MicRecorder {
  static get supported() {
    return !!(navigator.mediaDevices?.getUserMedia && globalThis.AudioWorkletNode && globalThis.Worker && globalThis.OfflineAudioContext);
  }

  constructor({ keepOpenMs = 20000 } = {}) {
    this.keepOpenMs = keepOpenMs;
    this.live = null;
    this.opening = null;
    this.recording = false;
    this.chunks = [];
    this.preroll = [];
    this.finish = null;
  }

  /** Opens the microphone if needed and starts a clip. Rejects (DOMException) if the mic is blocked or missing. */
  async start() {
    this.finish?.();
    clearTimeout(this.idleTimer);
    this.chunks = this.preroll;
    this.preroll = [];
    this.recording = true;
    try {
      await this.#open();
    } catch (err) {
      this.recording = false;
      this.chunks = [];
      throw err;
    }
  }

  /** Ends the clip after a short tail (people let go of the key as they finish the last word). */
  stop(tailMs = 200) {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.finish = null;
        this.recording = false;
        const chunks = this.chunks;
        this.chunks = [];
        const pcm = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
        let at = 0;
        for (const c of chunks) pcm.set(c, (at += c.length) - c.length);
        clearTimeout(this.idleTimer);
        this.idleTimer = setTimeout(() => this.close(), this.keepOpenMs);
        resolve(resampleTo16k(pcm, this.live?.ctx.sampleRate ?? SAMPLE_RATE));
      };
      const timer = setTimeout(done, this.live && this.recording ? tailMs : 0);
      this.finish = done;
    });
  }

  /** Releases the microphone (the browser's recording indicator goes away). */
  close() {
    clearTimeout(this.idleTimer);
    if (this.recording || !this.live) return;
    const { stream, ctx } = this.live;
    this.live = null;
    this.preroll = [];
    stream.getTracks().forEach((t) => t.stop());
    ctx.close().catch(() => {});
  }

  async #open() {
    if (this.live) return;
    this.opening ??= this.#connect().finally(() => (this.opening = null));
    await this.opening;
  }

  async #connect() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    let ctx = null;
    try {
      let src;
      try {
        ctx = new AudioContext({ sampleRate: SAMPLE_RATE });
        src = ctx.createMediaStreamSource(stream);
      } catch {
        // Firefox cannot connect a microphone to a context running at another rate: record natively, resample later.
        ctx?.close();
        ctx = new AudioContext();
        src = ctx.createMediaStreamSource(stream);
      }
      const url = URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' }));
      try {
        await ctx.audioWorklet.addModule(url);
      } finally {
        URL.revokeObjectURL(url);
      }
      const node = new AudioWorkletNode(ctx, 'pcm-tap', { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' });
      node.port.onmessage = ({ data }) => this.#chunk(data);
      src.connect(node);
      if (ctx.state !== 'running') await Promise.race([ctx.resume(), new Promise((r) => setTimeout(r, 1000))]);
      this.live = { stream, ctx, node };
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        this.recording = false;
        this.close();
      });
    } catch (err) {
      stream.getTracks().forEach((t) => t.stop());
      ctx?.close().catch(() => {});
      throw err;
    }
  }

  #chunk(data) {
    if (this.recording) return this.chunks.push(data);
    this.preroll.push(data);
    let total = this.preroll.reduce((n, c) => n + c.length, 0);
    const keep = (this.live?.ctx.sampleRate ?? SAMPLE_RATE) * 0.3;
    while (total - this.preroll[0].length > keep) total -= this.preroll.shift().length;
  }
}

// ---- worker side ------------------------------------------------------------

if (IN_WORKER) {
  let ready = null;
  let queue = Promise.resolve();
  const post = (m) => self.postMessage(m);

  // transformers.js warns once per file when the CDN sends no Content-Length; that is expected here.
  const warn = console.warn.bind(console);
  console.warn = (...args) => /content-length/i.test(String(args[0])) || warn(...args);

  const load = async (prefer) => {
    const { pipeline, env } = await import(TRANSFORMERS);
    env.allowLocalModels = false;
    // Several WebAssembly threads need a cross-origin-isolated page; without one, ask for one thread (no warning).
    if (!self.crossOriginIsolated) env.backends.onnx.wasm.numThreads = 1;
    const adapter = await navigator.gpu?.requestAdapter().catch(() => null);
    const gpu = prefer !== 'wasm' && adapter && !(adapter.info?.isFallbackAdapter || adapter.isFallbackAdapter);
    let lastError = null;
    for (const rt of RUNTIMES) {
      if (rt.device === 'webgpu' && !gpu) continue;
      // The model CDN sometimes drops a long download midway. Finished files are cached, so retrying is cheap.
      for (let attempt = 1; attempt <= 3; attempt++) {
        const files = new Map();
        let shown = -1;
        try {
          const asr = await pipeline('automatic-speech-recognition', MODEL, {
            device: rt.device,
            dtype: rt.dtype,
            session_options: { logSeverityLevel: 3 }, // errors only; "nodes not assigned to the preferred provider" is normal
            progress_callback: (p) => {
              if (p.status !== 'progress') return;
              files.set(p.file, p.loaded);
              let loaded = 0;
              for (const n of files.values()) loaded += n;
              const pct = Math.min(99, Math.floor((100 * loaded) / rt.bytes));
              if (pct !== shown) post({ type: 'progress', progress: (shown = pct) / 100 });
            },
          });
          // One run on silence allocates buffers (and compiles the GPU shaders) before the first real clip.
          post({ type: 'warming', device: rt.device });
          await asr(new Float32Array(SAMPLE_RATE), { language: 'english', task: 'transcribe' });
          return { asr, device: rt.device };
        } catch (err) {
          lastError = err;
          const network = /network|fetch|load failed/i.test(String(err?.message ?? err));
          console.warn(`Whisper on ${rt.device} failed (attempt ${attempt}):`, err);
          if (!network) break;
        }
      }
    }
    throw lastError ?? new Error('no runtime available');
  };

  const model = (prefer) => {
    ready ??= load(prefer).then(
      (r) => (post({ type: 'ready', device: r.device }), r),
      (err) => {
        post({ type: 'failed', error: String(err?.message ?? err) });
        throw err;
      },
    );
    return ready;
  };

  self.onmessage = ({ data: m }) => {
    if (m.type === 'load') model(m.device).catch(() => {});
    else if (m.type === 'transcribe') {
      // One clip at a time: an ONNX session must not run twice at once.
      queue = queue.then(async () => {
        try {
          const { asr } = await model();
          const opts = { language: m.language, task: 'transcribe' };
          if (m.audio.length > 30 * SAMPLE_RATE) Object.assign(opts, { chunk_length_s: 30, stride_length_s: 5 });
          const out = await asr(m.audio, opts);
          post({ type: 'result', id: m.id, text: out.text });
        } catch (err) {
          post({ type: 'result', id: m.id, error: String(err?.message ?? err) });
        }
      });
    }
  };
}
