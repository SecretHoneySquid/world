// Destruction settings for a world's builders (docs/destruction.md 2): the "Destruction strength"
// slider (0 gentle, 50 the default, 100 wild), on / off and repair everything. It opens from the
// "Destruction" button in the top bar (builders only), /destruction in chat, and focus mode on a
// building or an object shows the slider too (strengthControl). The server checks who may change it
// (server/destruction.js) and sends the new setting to everyone.

import { hooks } from './interact-api.js';

const DEFAULT = 50;

/** A word for a strength (server/destruction.js strengthWord says the same). */
export function strengthWord(n) {
  return n <= 15 ? 'gentle' : n < 40 ? 'light' : n <= 60 ? 'default' : n < 85 ? 'strong' : 'wild';
}

/** May this player change the world (the creator, or anyone in a world open to everyone)? */
export function canChangeDestruction() {
  const s = hooks.scripts;
  return !!hooks.destruction && (!s || !!s.creator || s.edit === 'everyone');
}

/** Sets the world's strength (0-100). */
export function setStrength(n) {
  hooks.destruction?.setStrength(n);
}

const el = (tag, props = {}, children = []) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const c of children) if (c) e.append(c);
  return e;
};

/**
 * The strength slider: a range input with its value and word, Gentle / Default / Wild under it.
 * It follows the world's setting while nobody drags it (another builder, the assistant).
 */
export function strengthControl() {
  const D = hooks.destruction;
  const now = () => D?.strength ?? DEFAULT;
  const input = el('input', { type: 'range', min: 0, max: 100, step: 5, value: now(), title: 'How hard things break in this world: low = chips and small holes, high = buildings fall apart fast' });
  const out = el('span', { className: 'f-value' });
  out.style.minWidth = '92px';
  const show = (v) => (out.textContent = `${v} · ${strengthWord(+v)}`);
  show(input.value);
  let timer = null, dragging = false, sent = null, sentAt = 0;
  input.addEventListener('input', () => {
    dragging = true;
    show(input.value);
    clearTimeout(timer);
    timer = setTimeout(() => {
      dragging = false;
      sent = +input.value;
      sentAt = Date.now();
      setStrength(sent);
    }, 250);
  });
  input.addEventListener('keydown', (ev) => ev.stopPropagation());
  input.addEventListener('pointerdown', (ev) => ev.stopPropagation());
  const ticks = el('div', {}, ['Gentle', 'Default', 'Wild'].map((t) => el('span', { textContent: t })));
  Object.assign(ticks.style, { display: 'flex', justifyContent: 'space-between', fontSize: '11px', color: '#8f9bc4', marginTop: '2px', paddingRight: '102px' });
  const wrap = el('div', {}, [el('div', { className: 'f-slider' }, [input, out]), ticks]);
  // Follow the world's value (checked while it is on the page).
  const follow = setInterval(() => {
    if (!wrap.isConnected) return clearInterval(follow);
    const v = now();
    if (dragging || (sent !== null && v !== sent && Date.now() - sentAt < 2000)) return;
    sent = null;
    if (+input.value !== v) {
      input.value = v;
      show(v);
    }
  }, 500);
  return wrap;
}

// ---- the panel -------------------------------------------------------------------------------------

let panel = null;

function build() {
  const D = hooks.destruction;
  const close = el('button', { textContent: '✕', title: 'Close', onclick: () => hide() });
  close.style.padding = '2px 9px';
  const head = el('div', {}, [el('div', { textContent: 'Destruction' }), close]);
  Object.assign(head.style, { display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontWeight: '600', fontSize: '15px' });
  const onBtn = el('button');
  const renderOn = () => {
    const on = D?.on !== false;
    onBtn.textContent = on ? 'On: things break' : 'Off: nothing breaks';
    onBtn.className = on ? 'on' : '';
    onBtn.title = on ? 'Switch destruction off for this world (what is broken stays until repaired)' : 'Switch destruction on for this world';
  };
  onBtn.onclick = () => {
    D?.setOn(D?.on === false);
    setTimeout(renderOn, 400);
  };
  renderOn();
  const reset = el('button', { textContent: `Default (${DEFAULT})`, title: 'Back to the default strength', onclick: () => setStrength(DEFAULT) });
  const repair = el('button', { textContent: '🔧 Repair everything', title: 'Put everything that was damaged back as it was', onclick: () => D?.repair(null) });
  const label = el('div', { className: 'f-label', textContent: 'Destruction strength' });
  label.style.marginTop = '10px';
  const note = el('div', { className: 'f-note', textContent: 'For everyone in this world, saved with it. Low: grenades chip walls and leave small holes. Default: ragged holes that grow with every hit, buildings come down a section at a time. High: wild.' });
  note.style.fontSize = '12px';
  const p = el('div', { id: 'destruct-panel' }, [head, label, strengthControl(), el('div', { className: 'f-chips' }, [reset, onBtn, repair]), note]);
  p.querySelector('.f-chips').style.marginTop = '10px';
  Object.assign(p.style, {
    position: 'fixed', top: '52px', left: '12px', width: 'min(340px, 92vw)', background: 'rgba(8, 12, 28, 0.92)', border: '1px solid rgba(79, 216, 255, 0.45)',
    borderRadius: '12px', padding: '10px 14px 12px', zIndex: '20', boxShadow: '0 12px 40px rgba(0, 0, 0, 0.5)',
  });
  p.addEventListener('keydown', (ev) => ev.key === 'Escape' && hide());
  p.renderOn = renderOn;
  return p;
}

function hide() {
  panel?.remove();
  panel = null;
}

/** /destruction and the top bar button: opens (or closes) the panel. notify(text) explains when this player may not. */
export function toggleDestructionPanel(notify = () => {}) {
  if (panel) return hide();
  if (!canChangeDestruction()) return notify('Only the creator can change destruction in this world.');
  panel = build();
  document.body.append(panel);
}

// The top bar button, for builders only (shown once the world says who this player is).
function topbarButton() {
  const bar = document.getElementById('topbar');
  if (!bar) return;
  const b = el('button', { id: 'destruct-btn', textContent: '💥 Destruction', title: 'Destruction strength, on / off, repair (/destruction)' });
  b.style.display = 'none';
  b.addEventListener('click', () => (toggleDestructionPanel(), b.blur()));
  bar.append(b);
  setInterval(() => {
    const show = !!hooks.destruction?.loaded && canChangeDestruction();
    b.style.display = show ? '' : 'none';
    if (!show && panel) hide();
    panel?.renderOn?.();
  }, 1000);
}
if (typeof document !== 'undefined') {
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', topbarButton);
  else topbarButton();
}
