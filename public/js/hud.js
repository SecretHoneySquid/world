// HUD: join screen, conversation log, input, assistant status/subtitles, voice in and out.

import { isTyping } from './controls.js';
import { MicRecorder, SAMPLE_RATE, loadWhisper, onWhisperStatus, transcribe, trimSilence, whisperLanguage, whisperStatus } from './whisper.js';
import { toggleDestructionPanel, setStrength } from './destruct-panel.js';

/**
 * Calls fn once the page has stopped loading things: no new resource for 3 s (at least 4 s after
 * this call, at most 45 s), then when the browser is idle.
 */
function afterLoadSettles(fn) {
  const start = performance.now();
  let last = start;
  let obs = null;
  try {
    obs = new PerformanceObserver(() => (last = performance.now()));
    obs.observe({ type: 'resource' });
  } catch {}
  const check = () => {
    const now = performance.now();
    if ((now - start > 4000 && now - last > 3000) || now - start > 45000) {
      obs?.disconnect();
      (window.requestIdleCallback ?? ((f) => setTimeout(f, 0)))(() => fn(), { timeout: 5000 });
    } else setTimeout(check, 500);
  };
  setTimeout(check, 1000);
}

const $ = (id) => document.getElementById(id);

/** A clear sentence for a getUserMedia failure. */
function micProblem(err) {
  return (
    {
      NotAllowedError: 'Microphone blocked. Click the lock icon in the address bar and allow the microphone, then reload.',
      SecurityError: 'Microphone blocked. Click the lock icon in the address bar and allow the microphone, then reload.',
      NotFoundError: 'No microphone found. Check that one is plugged in and selected in Windows sound settings.',
      NotReadableError: 'The microphone could not be opened. Another app may be using it.',
    }[err?.name] ?? `Microphone error (${err?.name ?? err}).`
  );
}

export class Hud {
  constructor({ onAsk, onChat, onCommand, onAnswer, onSkipSetup, focusRouter = () => false }) {
    this.onAsk = onAsk;
    this.focusRouter = focusRouter;
    this.onAnswer = onAnswer;
    this.onSkipSetup = onSkipSetup;
    this.question = null;
    this.onChat = onChat;
    this.onCommand = onCommand;
    this.myId = null;
    this.muted = localStorage.getItem('world.muted') === '1';
    this.subtitleRid = null;
    this.subtitleTimer = null;
    this.input = $('input');
    this.log = $('log');

    $('form').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = this.input.value.trim();
      this.input.value = '';
      this.input.blur();
      if (text) this.#submit(text);
    });
    this.input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') this.input.blur();
      e.stopPropagation();
    });
    window.addEventListener('keydown', (e) => {
      if (isTyping()) return;
      if (e.code === 'Enter' || e.code === 'KeyT') {
        e.preventDefault();
        document.exitPointerLock?.();
        this.input.focus();
      } else if (e.code === 'KeyH') $('help').classList.toggle('hidden');
      else if (e.code === 'KeyM') this.#toggleMute();
      else if (e.code === 'KeyV' && !e.repeat) this.#listen(true);
    });
    window.addEventListener('keyup', (e) => e.code === 'KeyV' && this.#listen(false));
    $('invite').addEventListener('click', async () => {
      await navigator.clipboard?.writeText(location.href);
      $('invite').textContent = 'Link copied';
      setTimeout(() => ($('invite').textContent = 'Copy invite link'), 1500);
    });
    $('mute').addEventListener('click', () => this.#toggleMute());
    $('q-form').addEventListener('submit', (e) => {
      e.preventDefault();
      const text = $('q-input').value.trim();
      $('q-input').value = '';
      if (text && this.question) this.onAnswer(this.question.id, text);
    });
    $('q-input').addEventListener('keydown', (e) => e.stopPropagation());
    $('q-skip').addEventListener('click', () => this.onSkipSetup());
    this.#setupVoice();
    this.#renderMute();
    // Buttons must not keep focus, or Space (fly up) would click them again.
    for (const b of document.querySelectorAll('#topbar button')) b.addEventListener('click', () => b.blur());
  }

  /** Shows the join overlay; resolves with the chosen name (the click also unlocks audio). */
  join() {
    const nameInput = $('name');
    nameInput.value = localStorage.getItem('world.name') ?? '';
    nameInput.focus();
    const preset = new URLSearchParams(location.search).get('name');
    // Fetch the speech model once the world has loaded, so the first push-to-talk does not wait for
    // it and it does not compete with the world for bandwidth and CPU (holding V before that loads
    // it at once).
    const warmVoice = () => afterLoadSettles(() => this.#warmWhisper());
    if (preset) {
      $('join').classList.add('hidden');
      warmVoice();
      return Promise.resolve(preset.slice(0, 24));
    }
    return new Promise((resolve) => {
      $('join-form').addEventListener('submit', (e) => {
        e.preventDefault();
        const name = nameInput.value.trim().slice(0, 24) || 'guest';
        localStorage.setItem('world.name', name);
        this.primeMicrophone();
        warmVoice();
        $('join').classList.add('hidden');
        if (!localStorage.getItem('world.seenHelp')) {
          $('help').classList.remove('hidden');
          localStorage.setItem('world.seenHelp', '1');
        }
        resolve(name);
      }, { once: true });
    });
  }

  setSession(id, players) {
    $('session').textContent = `Session ${id} · ${players} ${players === 1 ? 'person' : 'people'} here`;
  }

  setConnection(ok) {
    $('offline').classList.toggle('hidden', ok);
  }

  addLog(e, replay = false) {
    const row = document.createElement('div');
    row.className = `entry ${e.role}${e.error ? ' error' : ''}`;
    const who = document.createElement('span');
    who.className = 'who';
    if (e.role === 'player') {
      who.textContent = e.toAssistant ? `${e.from} →` : `${e.from}:`;
      who.style.color = e.color;
    } else if (e.role === 'assistant') who.textContent = 'Assistant:';
    const text = document.createElement('span');
    text.textContent = ` ${e.text}`;
    row.append(who, text);
    this.log.append(row);
    while (this.log.children.length > 40) this.log.firstChild.remove();
    this.log.scrollTop = this.log.scrollHeight;

    if (e.role === 'assistant' && !replay) {
      // The opening sentence ("On it: ...") comes while it still builds; the closing words wait
      // for it to be said instead of cutting it off.
      this.#subtitle(e.rid, e.text, !e.interim);
      if (e.toId === this.myId) this.speak(e.text, !!e.rid && e.rid === this.interimRid);
      this.interimRid = e.interim ? e.rid : null;
    }
  }

  status(state, by, detail) {
    const el = $('status');
    el.dataset.state = state;
    const more = detail ? ` · ${detail.replace(/_/g, ' ')}` : '';
    const labels = { idle: 'Assistant ready · hold V to talk, Enter to type', thinking: `Thinking about ${by}'s request${more}…`, building: `Building for ${by}${more}…` };
    el.textContent = labels[state] ?? state;
  }

  delta(rid, text) {
    if (this.subtitleRid !== rid) {
      this.subtitleRid = rid;
      $('subtitle').textContent = '';
    }
    this.#subtitle(rid, $('subtitle').textContent + text, false);
  }

  #subtitle(rid, text, final) {
    const el = $('subtitle');
    this.subtitleRid = rid;
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(this.subtitleTimer);
    if (final) this.subtitleTimer = setTimeout(() => el.classList.remove('show'), 7000);
  }

  /** Shows a setup question with clickable answers; it is also spoken aloud. */
  showQuestion(q) {
    this.question = q;
    document.exitPointerLock?.();
    $('q-progress').textContent = `Setting up your world · ${q.index + 1} of ${q.total}`;
    $('q-text').textContent = q.text;
    const opts = $('q-options');
    opts.replaceChildren();
    for (const label of q.options) {
      const b = document.createElement('button');
      b.textContent = label;
      b.addEventListener('click', () => this.onAnswer(q.id, label));
      opts.append(b);
    }
    $('question').classList.remove('hidden');
    this.speak(q.text);
  }

  hideQuestion() {
    this.question = null;
    $('question').classList.add('hidden');
  }

  /** Text from voice or the chat box: answers the open setup question, otherwise goes to the assistant. */
  #heard(text) {
    if (this.question) this.onAnswer(this.question.id, text);
    else if (!this.focusRouter(text)) this.onAsk(text);
  }

  #submit(text) {
    if (text.startsWith('/say ')) return this.onChat(text.slice(5));
    const cmd = text.match(/^\/(demo|stop|clear|setup|restart)$/);
    if (cmd) return this.onCommand(cmd[1]);
    // Destruction (builders): /repair puts everything back, /destruction on|off switches it,
    // /destruction strength 0-100 sets how hard things break, /destruction alone opens its panel.
    const dmg = text.match(/^\/(repair|destruction (on|off))$/);
    if (dmg) return this.onCommand(dmg[2] ? `destruction-${dmg[2]}` : 'repair');
    const ds = text.match(/^\/destruction(?:\s+strength(?:\s+(\d{1,3}))?)?\s*$/i);
    if (ds) return ds[1] !== undefined ? setStrength(Math.min(100, +ds[1])) : toggleDestructionPanel((t) => this.addLog({ role: 'system', text: t, error: true, at: Date.now() }));
    if (text === '/help') return $('help').classList.toggle('hidden');
    if (text.startsWith('/focus')) return this.focusRouter(`focus ${text.slice(6)}`);
    this.#heard(text);
  }

  // ---- voice -----------------------------------------------------------
  // Two recognizers. Whisper (the default) runs locally in this browser (whisper.js): free, private, and
  // much better with accents. The browser's Web Speech API is the fallback, picked with the "Voice:"
  // button in the top bar, or automatically for this visit when Whisper cannot load or record.

  #setupVoice() {
    const lang = $('lang');
    lang.value = localStorage.getItem('world.lang') ?? 'en-US';
    lang.addEventListener('change', () => {
      localStorage.setItem('world.lang', lang.value);
      if (this.recognizer) this.recognizer.lang = lang.value;
      lang.blur();
    });
    $('micbtn').addEventListener('click', () => this.#listen(!this.listening));
    this.#setupWhisper();
    this.#setupBrowserRecognizer();
  }

  #setupWhisper() {
    this.voiceEngine = localStorage.getItem('world.voice') === 'browser' ? 'browser' : 'whisper';
    this.whisperFailed = MicRecorder.supported ? null : 'This browser cannot record audio for Whisper.';
    this.whisperPending = 0;
    this.recorder = new MicRecorder();
    const b = document.createElement('button');
    b.id = 'voicemode';
    b.addEventListener('click', () => {
      if (this.listening) this.#listen(false);
      if (this.#usingWhisper()) this.voiceEngine = 'browser';
      else {
        this.voiceEngine = 'whisper';
        if (MicRecorder.supported) this.whisperFailed = null;
        this.#warmWhisper();
      }
      localStorage.setItem('world.voice', this.voiceEngine);
      this.#renderVoiceMode();
    });
    $('lang').after(b);
    onWhisperStatus(() => {
      this.#renderVoiceMode();
      if (this.listeningWith === 'whisper' || this.whisperPending) this.#whisperPill();
    });
    this.#renderVoiceMode();
  }

  #usingWhisper() {
    return this.voiceEngine === 'whisper' && !this.whisperFailed;
  }

  #renderVoiceMode() {
    const b = $('voicemode');
    const s = whisperStatus();
    const whisper = this.#usingWhisper();
    b.textContent = whisper
      ? `Voice: Whisper${s.state === 'loading' ? ` ${Math.round(s.progress * 100)}%` : ''}`
      : `Voice: Browser${this.voiceEngine === 'whisper' ? ' (Whisper failed)' : ''}`;
    b.classList.toggle('fallback', !whisper && this.voiceEngine === 'whisper');
    b.title = whisper
      ? "Speech recognition: Whisper, running locally in this browser (free, private, good with accents). Click to use the browser's built-in recognizer instead."
      : "Speech recognition: the browser's built-in recognizer (Chrome and Edge send the audio to an online service). Click to use Whisper, which runs locally.";
  }

  /** Starts loading the Whisper model in the background; does nothing once it is loading or loaded. */
  #warmWhisper() {
    if (!this.#usingWhisper()) return;
    if (whisperStatus().state === 'idle' && !localStorage.getItem('world.whisperCached')) {
      this.addLog({ role: 'system', text: 'Downloading the Whisper speech model (100–200 MB, first time only). Voice input then runs on this computer; your audio is not sent anywhere.' });
    }
    loadWhisper().then(
      () => localStorage.setItem('world.whisperCached', '1'),
      (err) => this.#whisperFail(`Could not load the Whisper speech model (${err.message}).`),
    );
  }

  /** Whisper cannot run (model or microphone): say why, and use the browser's recognizer for the rest of this visit. */
  #whisperFail(why) {
    if (this.whisperFailed) return;
    this.whisperFailed = why;
    const next = this.recognizer ? "Using the browser's speech recognizer instead; hold V to try again." : 'You can still type (Enter).';
    this.addLog({ role: 'system', text: `${why} ${next}`, error: true });
    this.#micPill(`⚠ ${why}`, true);
    this.#renderVoiceMode();
  }

  async #whisperStart() {
    this.listening = true;
    this.listeningWith = 'whisper';
    speechSynthesis.cancel();
    this.#renderMic();
    this.#warmWhisper();
    if (!this.recorder.live) this.#micPill('🎙 Starting microphone…', false);
    try {
      await this.recorder.start();
    } catch (err) {
      if (this.listeningWith === 'whisper') {
        this.listening = false;
        this.listeningWith = null;
        this.#renderMic();
      }
      return this.#whisperFail(micProblem(err));
    }
    if (this.listeningWith === 'whisper') this.#whisperPill();
  }

  async #whisperStop() {
    this.listening = false;
    this.listeningWith = null;
    this.#renderMic();
    const audio = await this.recorder.stop();
    if (audio.length < 0.3 * SAMPLE_RATE) return this.#micPill('🎙 Hold V (or keep Talk on) while you speak.', true, 'info');
    const clip = trimSilence(audio);
    if (!clip) return this.#micPill('🎙 I did not hear anything. Check the microphone input level.', true, 'info');
    this.whisperPending++;
    this.#whisperPill();
    let text = '';
    let error = null;
    try {
      text = await transcribe(clip, whisperLanguage($('lang').value));
    } catch (err) {
      error = err;
    }
    this.whisperPending--;
    this.#whisperPill();
    if (error && whisperStatus().state === 'error') return this.#whisperFail(`Could not load the Whisper speech model (${error.message}).`);
    if (error) {
      const why = `Whisper could not transcribe that (${error.message}). Try again, or type it.`;
      this.addLog({ role: 'system', text: why, error: true });
      return this.#micPill(`⚠ ${why}`, true);
    }
    if (!text) return this.#micPill('🎙 I did not catch that. Try again?', true, 'info');
    if (!this.listening) this.#micPill(`🎙 “${text}”`, true, 'info');
    this.#heard(text);
  }

  /** Mic pill while Whisper records or works: listening, waiting for the model, transcribing. */
  #whisperPill() {
    const s = whisperStatus();
    const pct = `${Math.round(s.progress * 100)}%`;
    if (this.listeningWith === 'whisper') {
      const note = s.state === 'loading' ? ` (speech model loading ${pct})` : s.state === 'warming' ? ' (speech model starting)' : '';
      this.#micPill(`🎙 Listening… speak now${note}`, false);
    } else if (this.whisperPending) {
      if (s.state === 'loading') this.#micPill(`⏳ Loading the speech model… ${pct} (first time only)`, false, 'busy');
      else if (s.state === 'warming') this.#micPill('⏳ Starting the speech model…', false, 'busy');
      else this.#micPill('⏳ Transcribing…', false, 'busy');
    } else if (!this.listening) $('mic').classList.add('hidden');
  }

  #setupBrowserRecognizer() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      this.recognizer = null;
      if (!this.#usingWhisper()) $('micbtn').title = 'Voice input needs Chrome or Edge';
      return;
    }
    const r = new SR();
    const lang = $('lang');
    r.lang = lang.value;
    r.interimResults = true;
    r.continuous = true;
    let finalText = '';
    let failed = false;
    r.onstart = () => this.#micPill('🎙 Listening… speak now', false);
    r.onresult = (ev) => {
      let interim = '';
      for (let i = ev.resultIndex; i < ev.results.length; i++) {
        if (ev.results[i].isFinal) finalText += ev.results[i][0].transcript;
        else interim += ev.results[i][0].transcript;
      }
      this.#micPill(`🎙 ${finalText}${interim}`, false);
    };
    r.onerror = (ev) => {
      failed = true;
      const why = {
        'not-allowed': 'Microphone blocked. Click the lock icon in the address bar and allow the microphone, then reload.',
        'service-not-allowed': 'This browser does not allow speech recognition here. Try Chrome or Edge.',
        'audio-capture': 'No microphone found. Check that one is plugged in and selected in Windows sound settings.',
        network: /Electron|Code\//.test(navigator.userAgent)
          ? `Voice does not work inside VS Code's built-in browser. Open ${location.origin}${location.pathname} in Chrome or Edge instead.`
          : 'The browser could not reach its speech service (Brave and some privacy settings block it). Try Chrome or Edge.',
        'no-speech': 'I did not hear anything. Check the microphone input level.',
        'language-not-supported': 'That voice language is not supported in this browser.',
      }[ev.error] ?? `Voice input error: ${ev.error}`;
      if (ev.error !== 'aborted') {
        this.#micPill(`⚠ ${why}`, true);
        this.addLog({ role: 'system', text: why, error: true });
      }
    };
    r.onend = () => {
      if (this.listeningWith !== 'whisper') {
        this.listening = false;
        this.listeningWith = null;
        this.#renderMic();
      }
      const text = finalText.trim();
      finalText = '';
      if (!failed) $('mic').classList.add('hidden');
      failed = false;
      if (text) this.#heard(text);
    };
    this.recognizer = r;
  }

  /** Ask for microphone access up front (on the join click), not mid push-to-talk. */
  async primeMicrophone() {
    if ((!this.recognizer && !this.#usingWhisper()) || !navigator.mediaDevices?.getUserMedia) return;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop());
    } catch (err) {
      this.addLog({ role: 'system', text: `Microphone unavailable (${err.name}). Voice input will not work until it is allowed; typing still works.`, error: true });
    }
  }

  /** kind: 'rec' (red: recording or error), 'busy' (working), 'info' (hint). */
  #micPill(text, sticky, kind = 'rec') {
    const el = $('mic');
    el.textContent = text;
    el.dataset.kind = kind;
    el.classList.remove('hidden');
    clearTimeout(this.micTimer);
    if (sticky) this.micTimer = setTimeout(() => el.classList.add('hidden'), 6000);
  }

  #renderMic() {
    $('micbtn').textContent = this.listening ? '■ Send (V)' : '🎙 Talk (hold V)';
    $('micbtn').classList.toggle('live', !!this.listening);
  }

  #listen(on) {
    if (on && !this.listening && this.#usingWhisper()) return this.#whisperStart();
    if (!on && this.listening && this.listeningWith === 'whisper') return this.#whisperStop();
    if (!this.recognizer) {
      if (on) this.addLog({ role: 'system', text: 'Voice input needs Chrome or Edge. You can type instead (Enter).' });
      return;
    }
    if (on && !this.listening) {
      this.listening = true;
      this.listeningWith = 'browser';
      speechSynthesis.cancel();
      this.#micPill('🎙 Starting microphone…', false);
      try {
        this.recognizer.start();
      } catch {}
    } else if (!on && this.listening) {
      this.listening = false;
      this.recognizer.stop();
    }
    this.#renderMic();
  }

  /** queue: say it after whatever is being said (otherwise that is cut off). */
  speak(text, queue = false) {
    if (this.muted || !window.speechSynthesis) return;
    if (!queue) speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const voices = speechSynthesis.getVoices();
    u.voice = voices.find((v) => /Google UK English Male|Daniel|Ryan|Guy/i.test(v.name)) ?? voices.find((v) => v.lang?.startsWith('en')) ?? null;
    u.rate = 1.05;
    speechSynthesis.speak(u);
  }

  #toggleMute() {
    this.muted = !this.muted;
    localStorage.setItem('world.muted', this.muted ? '1' : '0');
    if (this.muted) speechSynthesis?.cancel();
    this.#renderMute();
  }

  #renderMute() {
    $('mute').textContent = this.muted ? 'Voice off (M)' : 'Voice on (M)';
  }
}
