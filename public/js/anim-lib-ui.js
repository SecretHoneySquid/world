// The focus panel's own-animation controls (focus.js, Animation section), over anim-lib.js:
//
//   nowBar(ctx)            for what plays now: Save as my animation, Download, and its credits
//   ownClipList(names, ctx)  the model's own clips: click plays it; Save as mine, Download
//   myAnimations(ctx)      the creator's own clips (made in the editor, saved, imported, written by
//                          the assistant), newest first, with length, keys and when each was made
//                          so copies of one name can be told apart: click plays it; Rename,
//                          Download, Delete (asks first); Import a file
//   libraryRow(p, ctx)     a library search result: click plays it; Save as mine, Download
//
//   ctx = { entity (the focused object), aliases (Map renamed copy -> own clip), library (own
//           clip names that are shared library clips), roles ({ clip: role }), current (its clip),
//           play(p) (plays { id, own, kind, label }), stop(), notify(text), title (the model's name) }

import { LIBRARY, resolveAnim } from './anims.js';
import { listMine, copyToMine, renameMine, deleteMine, saveOwnClip, exportClip, importFile, modelCredits, onAnimLibChange } from './anim-lib.js';

const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) if (c != null) n.append(c);
  return n;
};

// (the stylesheet is shared; these rules come with the module)
let styled = false;
function style() {
  if (styled) return;
  styled = true;
  document.head.append(el('style', { textContent: `
.al-list { display: flex; flex-direction: column; gap: 4px; margin-top: 4px; max-height: 290px; overflow-y: auto; }
.al-row { display: flex; align-items: stretch; gap: 4px; }
.al-row .al-main { flex: 1; min-width: 0; display: flex; flex-direction: column; align-items: flex-start; text-align: left; padding: 4px 9px; font-size: 12px; gap: 1px; }
.al-row.on .al-main { border-color: #7fefff; background: rgba(127, 239, 255, 0.25); }
.al-name, .al-meta { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.al-meta { color: #8f9bc4; font-size: 11px; font-variant-numeric: tabular-nums; }
.al-acts { display: flex; gap: 3px; align-items: center; flex: none; }
.al-ic { padding: 2px 5px; font-size: 13px; min-width: 27px; line-height: 1.3; }
.al-ic.al-text { font-size: 11px; padding: 3px 7px; }
.al-ic:disabled { opacity: 0.45; cursor: default; }
.al-form { border: 1px solid rgba(79, 216, 255, 0.3); border-radius: 9px; padding: 7px 8px; margin: 2px 0 4px; font-size: 12px; background: rgba(5, 8, 20, 0.6); color: #c8d0ef; }
.al-form input { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 7px; border: 1px solid rgba(79, 216, 255, 0.35); background: rgba(5, 8, 20, 0.8); color: inherit; font: inherit; outline: none; margin: 4px 0; }
.al-form .al-btns { display: flex; gap: 6px; margin-top: 6px; flex-wrap: wrap; }
.al-form .al-small { font-size: 11px; color: #8f9bc4; margin-top: 3px; }
.al-form .al-err { font-size: 11px; color: #ff9d9d; margin-top: 4px; }
.al-form.al-danger { border-color: rgba(255, 120, 120, 0.6); }
.al-del-btn { border-color: rgba(255, 120, 120, 0.8); color: #ffd0d0; background: rgba(255, 90, 90, 0.18); }
.al-own { color: #ffd27f; }
.al-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin: 8px 0 2px; }
.al-head .f-sub { margin: 0; }
.al-credit { font-size: 11px; color: #8f9bc4; margin: 2px 0 6px; }
.al-bar { margin-top: 6px; }
` }));
}

const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const r2 = (s) => +(+s).toFixed(2);

/** "18 Dec 01:54" (seconds too with `long`), local time. */
export function when(ms, long = false) {
  if (!ms) return '';
  const d = new Date(ms);
  const date = d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', ...(long ? { second: '2-digit' } : {}) });
  return `${date} ${time}`;
}

/** One line of credits: '"Model" by author (licence)'. */
const creditLine = (s) => `${s.title ? `“${s.title}”` : ''}${s.author ? ` by ${s.author}` : ''}${s.license ? ` (${s.license})` : ''}`.trim();

/** A button that runs fn once at a time (disabled meanwhile). */
function action(text, title, fn, cls = 'al-ic') {
  const b = el('button', { textContent: text, title, className: cls });
  b.addEventListener('click', async (ev) => {
    ev.stopPropagation();
    b.blur();
    if (b.disabled) return;
    b.disabled = true;
    try {
      await fn(b);
    } finally {
      b.disabled = false;
    }
  });
  return b;
}

/** The single form open under a row (a new one closes the one before). */
let openForm = null;
function showForm(after, form) {
  openForm?.remove();
  openForm = form;
  after.after(form);
  form.querySelector('input')?.focus();
  form.querySelector('input')?.select();
}
function closeForm(form) {
  form.remove();
  if (openForm === form) openForm = null;
}

/** Keys inside the panel's inputs stay there (no walking, no focus keys). */
function input(value, onEnter, onEscape) {
  const i = el('input', { type: 'text', value, maxLength: 40, spellcheck: false });
  i.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') onEnter();
    else if (ev.key === 'Escape') onEscape();
  });
  return i;
}

// ---- names ------------------------------------------------------------------------------------------

const NOISE = /\b(free|animated|animation|animations|anim|rigged|low ?poly|lowpoly|game ?ready|model|3d|pbr|download|character|v\d+)\b/gi;
const GENERIC = /^(mixamo\.com|take ?\d*|animation|anim|action|clip|default|scene|armature.*|[a-z]*\|?take ?\d*)$/i;
/** A clip name as the server keeps it: lowercase words. */
export const cleanName = (text) => (String(text ?? '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? []).join(' ').slice(0, 40).trim();

let known = null; // names of one's own clips (lowercase), from the last list
/** `name`, else "name 2", "name 3"... that none of one's own clips has (as far as the last list knows). */
function unique(name) {
  const base = cleanName(name) || 'my animation';
  if (!known?.has(base)) return base;
  for (let i = 2; i < 500; i++) {
    const n = `${base.slice(0, 39 - String(i).length)} ${i}`;
    if (!known.has(n)) return n;
  }
  return base;
}
/** A name for a model's clip: the model's name for an unnamed clip ("mixamo.com"), else the clip's and the model's. */
function ownName(clip, title) {
  const model = cleanName(String(title ?? '').replace(NOISE, ' ')).split(' ').filter(Boolean);
  const words = cleanName(String(clip).replace(/^.*\|/, ''));
  return GENERIC.test(String(clip).trim()) || !words ? model.slice(0, 5).join(' ') || 'her dance' : `${words} ${model.slice(0, 2).join(' ')}`.trim();
}

/** The clips list once per few seconds is enough (the panel draws again often). */
let listing = null;
function mine(fresh = false) {
  if (fresh || !listing || Date.now() - listing.at > 4000) {
    const p = listMine().then((r) => ((known = new Set(r.clips.map((c) => cleanName(c.name)))), r));
    listing = { at: Date.now(), p };
    p.catch(() => listing?.p === p && (listing = null));
  }
  return listing.p;
}
onAnimLibChange(() => (listing = null));

// ---- what a row can do ---------------------------------------------------------------------------------

/**
 * What an own clip of the focused model is: a shared library clip ({ id }), the model's own
 * ({ asset, clip, ... }), or nothing to save (a character's clip with no file of its own).
 */
function ownSource(name, ctx) {
  const e = ctx.entity;
  if (LIBRARY.clips[name] && (ctx.library?.includes(name) || !e.asset)) return { id: `${LIBRARY.id}/${LIBRARY.clips[name]}`, label: name };
  if (!e.asset) return null;
  const clip = ctx.aliases?.get(name) ?? name;
  return { asset: e.asset, clip, label: name, name: ownName(clip, ctx.title), height: e.height ?? null, idleClip: e.idle_clip ?? null, locomotion: ['walk', 'run'].includes(ctx.roles?.[name] ?? ctx.roles?.[clip]) };
}

/** The Save-as form for a source ({ id } or { asset, clip }), under `row`. */
async function saveForm(row, src, ctx, label) {
  const form = el('div', { className: 'al-form' });
  const credit = el('div', { className: 'al-small', textContent: 'Looking up where it comes from…' });
  const err = el('div', { className: 'al-err' });
  let name = null;
  const go = async () => {
    const n = cleanName(name.value);
    if (!/[a-z]/.test(n)) return void (err.textContent = 'Give it a name with letters.');
    if (known?.has(n)) return void (err.textContent = `You have an animation called "${n}" already: pick another name.`);
    err.textContent = src.id ? 'Saving…' : 'Reading the motion from the model and saving it…';
    save.disabled = true;
    try {
      const entry = src.id ? await copyToMine(src.id, n) : await saveOwnClip({ ...src, name: n });
      closeForm(form);
      ctx.notify(`Saved "${entry.name}" as your own animation (${entry.id}). It is under My animations; any humanoid can play it.${entry.source?.own_use ? ' Marked for your own use only (see its credits).' : ''}`);
    } catch (e) {
      err.textContent = `Not saved: ${e.message}`;
    } finally {
      save.disabled = false;
    }
  };
  await mine().catch(() => null);
  name = input(unique(src.id ? `my ${label}` : ownName(src.clip, ctx.title)), go, () => closeForm(form));
  const save = el('button', { textContent: '💾 Save', className: 'f-move', onclick: go });
  form.append(el('div', { textContent: `Save “${label}” as my animation` }), name, credit, el('div', { className: 'al-btns' }, [save, el('button', { textContent: 'Cancel', onclick: () => closeForm(form) })]), err);
  showForm(row, form);
  // Who made it, and whether it may be shared (the server records the same when it saves).
  const s = src.id ? await resolveAnim(src.id).then((m) => m?.source ?? (m?.library ? { title: m.library.name, author: m.library.author, license: m.library.license, own_use: m.library.license === 'private', note: m.library.license === 'private' ? 'Private material of the server owner: not for sharing.' : null } : null)) : await modelCredits(src.asset, src.clip);
  credit.replaceChildren(...(s ? [`From ${creditLine(s)}. The credits stay with the copy and go into its downloads.`, ...(s.own_use ? [el('div', { className: 'al-own', textContent: `For your own use only: ${s.note ?? 'its licence does not allow sharing it.'}` })] : [])] : ['Made in this game.']));
}

/** Download button for a source. */
const downloadButton = (src, ctx, text = '⤓', cls = 'al-ic') =>
  action(text, 'Download: BVH (Blender, MotionBuilder…), GLB, the game’s own file and the credits, in one .zip', async (b) => {
    const was = b.textContent;
    b.textContent = '…';
    try {
      const file = await exportClip(src);
      ctx.notify(`Downloaded ${file} (BVH, GLB, the game's own .anim.json and CREDITS.txt) to your downloads folder.`);
    } catch (e) {
      ctx.notify(`Could not export it: ${e.message}`);
    } finally {
      b.textContent = was;
    }
  }, cls);

// ---- the parts ------------------------------------------------------------------------------------------

/** Save / Download for what plays now (any clip but the automatic ones), and its credits. */
export function nowBar(ctx) {
  style();
  const box = el('div', { className: 'al-bar' });
  const cur = ctx.current;
  if (!cur) return box;
  const row = el('div', { className: 'f-chips' });
  box.append(row);
  const credit = el('div', { className: 'al-credit' });
  if (cur.includes('/')) {
    // A clip of the registry: one's own (custom/) is managed below; any other can be saved.
    if (!cur.startsWith('custom/')) row.append(action('💾 Save as my animation', 'A copy of this clip in your own animations, under a name you choose', async () => saveForm(box, { id: cur }, ctx, (await resolveAnim(cur))?.name ?? cur), ''));
    row.append(downloadButton({ id: cur }, ctx, '⤓ Download', ''));
    resolveAnim(cur).then((m) => {
      const s = m?.source;
      if (s) credit.replaceChildren(`From ${creditLine(s)}`, ...(s.own_use ? [el('span', { className: 'al-own', textContent: ' · for your own use only' })] : []));
    });
  } else {
    const src = ownSource(cur, ctx);
    if (!src) return box;
    row.append(action('💾 Save as my animation', 'Copy this clip into your own animations: it plays on every humanoid (characters, other models)', () => saveForm(box, src, ctx, cur), ''));
    row.append(downloadButton(src, ctx, '⤓ Download', ''));
  }
  box.append(credit);
  return box;
}

/** The model's own clips as rows: click plays it; Save as mine, Download. */
export function ownClipList(names, ctx) {
  style();
  const list = el('div', { className: 'al-list' });
  for (const name of names) {
    const src = ownSource(name, ctx);
    const lib = !!src?.id;
    const row = el('div', { className: `al-row${name === ctx.current ? ' on' : ''}` });
    const main = el('button', { className: 'al-main', title: `Play “${name}” on it`, onclick: () => ctx.play({ id: name, own: true, label: name }) }, [el('span', { className: 'al-name', textContent: name }), el('span', { className: 'al-meta', textContent: lib ? (ctx.entity.character ? 'shared library clip' : 'shared library clip (the model has none of its own)') : ctx.aliases?.has(name) ? `its own clip “${ctx.aliases.get(name)}”` : 'its own clip' })]);
    row.append(main);
    if (src) row.append(el('span', { className: 'al-acts' }, [action('💾', 'Save as my animation: a copy in your own animations that every humanoid can play', () => saveForm(row, src, ctx, name)), downloadButton(src, ctx)]));
    list.append(row);
  }
  return list;
}

/** A library search result as a row: click plays it; Save as mine, Download. */
export function libraryRow(p, ctx) {
  style();
  const row = el('div', { className: `al-row${p.id === ctx.current ? ' on' : ''}` });
  row.append(
    el('button', { className: 'al-main', title: `${p.name} · ${p.seconds} s · ${p.loop ? 'loops' : 'plays once'} · ${p.library} (${p.id})`, onclick: () => ctx.play(p) }, [el('span', { className: 'al-name', textContent: p.name }), el('span', { className: 'al-meta', textContent: `${p.seconds} s · ${p.loop ? 'loop' : 'once'}${p.related_words_only ? ' · related' : ''} · ${p.library === 'custom' ? 'mine' : p.library}` })]),
    el('span', { className: 'al-acts' }, [...(p.library !== 'custom' ? [action('💾', 'Save as my animation', () => saveForm(row, { id: p.id }, ctx, p.name))] : []), downloadButton({ id: p.id }, ctx)]),
  );
  return row;
}

/** What a clip of one's own is, in a few words: "2 s · 9 keys · 18 Dec 01:54". */
function metaOf(c, names) {
  // (when it was made comes early: it is what tells copies of one name apart)
  const what = c.type === 'keys' ? plural(c.keys ?? 0, 'key') : c.type === 'edit' ? `edit of ${names.get(c.edit_of) ?? c.edit_of}` : c.source ? '' : 'recorded';
  const by = { assistant: 'by the assistant', imported: 'imported' }[c.origin] ?? '';
  return [`${r2(c.seconds)} s`, what, when(c.created), by, c.source ? `from ${c.source.title ?? 'a model'}` : ''].filter(Boolean).join(' · ');
}
function titleOf(c, names) {
  const s = c.source;
  return [
    `${c.name} (${c.id})`,
    `${r2(c.seconds)} s, ${c.loop ? 'loops' : 'plays once'}${c.upper_body ? ', upper body' : ''}`,
    c.type === 'keys' ? `${plural(c.keys ?? 0, 'key')} (made with keys)` : c.type === 'edit' ? `an edit of ${names.get(c.edit_of) ?? c.edit_of} (${c.edit_of})` : 'recorded motion',
    `made ${when(c.created, true)}`,
    ...(s ? [`From ${creditLine(s)}`, ...(s.url ? [s.url] : []), ...(s.own_use ? [`For your own use only. ${s.note ?? ''}`.trim()] : [])] : []),
    'Click: play it on this one',
  ].join('\n');
}

/** The creator's own clips: rows with Rename, Download, Delete, and Import. */
export function myAnimations(ctx) {
  style();
  const box = el('div', { className: 'al-mine' });
  const head = el('div', { className: 'al-head' });
  const list = el('div', { className: 'al-list' });
  const file = el('input', { type: 'file', accept: '.json,.zip,application/json,application/zip', style: 'display:none' });
  file.addEventListener('change', async () => {
    const f = file.files?.[0];
    file.value = '';
    if (!f) return;
    ctx.notify(`Importing ${f.name}…`);
    try {
      const entry = await importFile(f);
      ctx.notify(`Imported "${entry.name}" (${entry.id}) into your animations.`);
    } catch (e) {
      ctx.notify(`Could not import ${f.name}: ${e.message}`);
    }
  });
  const importBtn = el('button', { className: 'al-ic al-text', textContent: '⤒ Import…', title: 'Bring back an animation downloaded from this game (.anim.json, or the .zip it came in)', onclick: () => file.click() });
  head.append(sub('My animations'), el('span', { className: 'al-acts' }, [importBtn, file]));
  box.append(head, list);
  let all = [];
  const draw = (fresh = false) => {
    mine(fresh)
      .then(({ clips }) => {
        all = clips;
        const shown = clips.filter((c) => c.origin !== 'pose'); // (pose presets are the pose editor's)
        const names = new Map(clips.map((c) => [c.id, c.name]));
        head.firstChild.textContent = `My animations (${shown.length})`;
        if (!shown.length) return void list.replaceChildren(sub('None yet: make one with Animate below, or save a clip with 💾.'));
        // Copies of one name are told apart by when they were made (and their length and keys).
        const count = new Map();
        for (const c of shown) count.set(c.name, (count.get(c.name) ?? 0) + 1);
        list.replaceChildren(...shown.map((c) => rowOf(c, names, count.get(c.name) > 1)));
      })
      .catch((e) => list.replaceChildren(sub(`Could not list them: ${e.message}`)));
  };
  const rowOf = (c, names, dup) => {
    const row = el('div', { className: `al-row${c.id === ctx.current ? ' on' : ''}` });
    const meta = el('span', { className: 'al-meta', textContent: metaOf(c, names) });
    const label = el('span', { className: 'al-name' }, [c.name, ...(c.source?.own_use ? [el('span', { className: 'al-own', textContent: ' · own use' })] : [])]);
    row.append(el('button', { className: 'al-main', title: titleOf(c, names), onclick: () => ctx.play({ id: c.id, kind: c.kind, label: c.name }) }, [label, meta]));
    const acts = [];
    if (c.may) acts.push(action('✎', 'Rename', () => renameForm(row, c)));
    acts.push(downloadButton({ id: c.id, name: c.name }, ctx));
    if (c.may) acts.push(action('🗑', `Delete “${c.name}”${dup ? ` (${when(c.created, true)})` : ''}… (asks first)`, () => deleteForm(row, c, names)));
    row.append(el('span', { className: 'al-acts' }, acts));
    return row;
  };
  const renameForm = (row, c) => {
    const form = el('div', { className: 'al-form' });
    const err = el('div', { className: 'al-err' });
    const go = async () => {
      const n = cleanName(name.value);
      if (!/[a-z]/.test(n)) return void (err.textContent = 'Give it a name with letters.');
      if (n === cleanName(c.name)) return void closeForm(form);
      if (known?.has(n)) return void (err.textContent = `You have an animation called "${n}" already: pick another name.`);
      ok.disabled = true;
      err.textContent = 'Renaming…';
      try {
        const e = await renameMine(c.id, n);
        closeForm(form);
        ctx.notify(`Renamed to "${e.name}". Everything that plays it keeps playing it.`);
      } catch (e) {
        err.textContent = `Not renamed: ${e.message}`;
      } finally {
        ok.disabled = false;
      }
    };
    const name = input(c.name, go, () => closeForm(form));
    const ok = el('button', { textContent: 'Rename', className: 'f-move', onclick: go });
    form.append(el('div', { textContent: `Rename “${c.name}” (${metaOf(c, new Map())})` }), name, el('div', { className: 'al-btns' }, [ok, el('button', { textContent: 'Cancel', onclick: () => closeForm(form) })]), err);
    showForm(row, form);
  };
  const deleteForm = (row, c, names) => {
    const form = el('div', { className: 'al-form al-danger' });
    const err = el('div', { className: 'al-err' });
    const deps = all.filter((x) => x.edit_of === c.id).map((x) => x.name); // (edits play only while the clip they edit is there)
    const go = async () => {
      del.disabled = true;
      err.textContent = 'Deleting…';
      try {
        const r = await deleteMine(c.id);
        closeForm(form);
        if (ctx.current === c.id) ctx.stop?.();
        ctx.notify(`Deleted "${r.name}" (${r.id}).${r.edits?.length ? ` ${plural(r.edits.length, 'edit')} of it stop playing: ${r.edits.join(', ')}.` : ''} The file is kept in data/anims/custom/.deleted on the server.`);
      } catch (e) {
        err.textContent = `Not deleted: ${e.message}`;
        del.disabled = false;
      }
    };
    const del = el('button', { textContent: '🗑 Delete', className: 'al-del-btn', onclick: go });
    const keep = el('button', { textContent: 'Keep it', onclick: () => closeForm(form) });
    form.append(
      el('div', {}, [el('b', { textContent: `Delete “${c.name}”?` })]),
      el('div', { className: 'al-small', textContent: `${metaOf(c, names)} · ${c.id}` }),
      el('div', { className: 'al-small', textContent: 'Not sure it is the right one? Click its row first: it plays on this one. Deleting takes it out of every world (characters that play it go back to their usual animation); the server keeps the file in its deleted folder.' }),
      ...(deps.length ? [el('div', { className: 'al-own', textContent: `${plural(deps.length, 'edit')} of it stop playing too: ${deps.join(', ')}.` })] : []),
      el('div', { className: 'al-btns' }, [del, keep]),
      err,
    );
    showForm(row, form);
    keep.focus();
  };
  // Drawn again when one's own clips change (while this panel is shown).
  const off = onAnimLibChange(() => (box.isConnected ? draw(true) : off()));
  draw();
  return box;
}
