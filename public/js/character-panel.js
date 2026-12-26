// The character editor: body and face sliders, skin and eyes, hair, and the wardrobe. One
// widget for both places a character is edited: a character object in focus mode (focus.js)
// and the player's own character (player.js "Customize my character").
//
//   const ed = characterEditor(host, {
//     data,                       // characterData()
//     getSpec: () => spec,        // the spec being edited (a clone the editor may change)
//     apply: (spec, { now }) => , // show it at once and save / send it (now: not a drag)
//     instance: () => character,  // the live Character (for its height), or null
//     notify, scroller,           // toast function; the element whose scroll is kept on redraw
//     state,                      // an object kept by the caller between redraws (open groups, tab, search)
//     onDrag: (dragging) => ,     // a slider is being dragged (the caller holds back echoes)
//   });
//   ed.render();                  // (re)draws into host
//
// The sliders are limited like the game limits the shape (character-limits.js): each one runs
// over its human range, the main ones over what the age allows, and a note shows when stacked
// features are being scaled down. Only the most telling sliders show at first; "More detail"
// opens the rest.
//
// Expression: preset chips, an intensity slider and, under "More detail", every pose unit
// (brows, lids, eyes, cheeks, mouth, lips, jaw, tongue) as a slider; the spec's expression field.
// Mature presets show only when the world has mature content on and the character is 18 or
// older (character-limits.js expressionGate); the creator gets the switch for it here.

import { resolveSpec, wardrobe, toggleClothes, clothesList, packClothes, randomCharacter, characterBase, modifierValues, expressionPresets, expressionUnits, matureContent, ageYears, findModifier } from './character.js';
import { clampModifiers, applyBudget, rangeGiven, isUnrealistic, ADULT_AGE } from './character-limits.js';
import { hooks } from './interact-api.js';

const el = (tag, props = {}, children = []) => {
  const n = Object.assign(document.createElement(tag), props);
  for (const c of [].concat(children)) if (c != null) n.append(c);
  return n;
};
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

// Natural hair colors, and skin tones / eye colors for data without a skins.json.
const SKIN_TONES = ['#f6dccb', '#f1d3c2', '#e8bfa2', '#e0ac8b', '#d09a74', '#c68863', '#a8714f', '#8d5a3c', '#71452d', '#5c3a28', '#3b2419'];
const HAIR_COLORS = [['#e8d08a', 'Blond'], ['#b98a4e', 'Dark blond'], ['#6b3e26', 'Brown'], ['#3b2519', 'Dark brown'], ['#16110e', 'Black'], ['#a33a1d', 'Red'], ['#bdbdbd', 'Grey'], ['#f2f2f2', 'White']];
const EYE_COLORS = ['#4a2d1a', '#6b4423', '#8a6a3a', '#5a7a4a', '#3a6ea5', '#6b8bb0', '#7a7f86'];
const TINTS = [['#f2f2f2', 'White'], ['#1c1c1f', 'Black'], ['#7d7f86', 'Grey'], ['#1b2a4a', 'Navy'], ['#2f5fb3', 'Blue'], ['#c0182a', 'Red'], ['#2e7d4f', 'Green'], ['#e0b021', 'Yellow'], ['#7a4a2b', 'Brown'], ['#c9b28a', 'Beige'], ['#d9628f', 'Pink'], ['#6b3fa0', 'Purple']];

// Face parts in the order shown, then the body's. Each matches the modifier's part (modifiers.json)
// or, for older data, its MakeHuman group.
const FACE_PARTS = [['head', 'Head'], ['forehead', 'Forehead'], ['brows', 'Brows'], ['eyes', 'Eyes'], ['nose', 'Nose'], ['mouth', 'Mouth'], ['cheeks', 'Cheeks'], ['chin', 'Chin and jaw'], ['ears', 'Ears'], ['neck', 'Neck']];
const BODY_PARTS = [['breast', 'Chest'], ['torso', 'Torso'], ['stomach', 'Stomach'], ['hips', 'Hips'], ['arms', 'Arms'], ['hands', 'Hands'], ['legs', 'Legs'], ['feet', 'Feet']];
const FACE = new Set(FACE_PARTS.map((p) => p[0]));
const OLD_PART = [['head', /(^|[^a-z])head/], ['forehead', /forehead|temple/], ['brows', /brow/], ['eyes', /eye|lid|lash/], ['nose', /nose|nostril/], ['mouth', /mouth|lip/], ['cheeks', /cheek/], ['chin', /chin|jaw/], ['ears', /(^|[^a-z])ears?([^a-z]|$)/], ['neck', /neck/], ['breast', /breast|bust/], ['stomach', /stomach|belly/], ['hips', /hip|pelvis|buttock/], ['torso', /torso|chest|waist/], ['hands', /hand|finger/], ['arms', /arm|wrist|elbow|shoulder/], ['feet', /foot|feet|toe/], ['legs', /leg|knee|calf|thigh|ankle/]];

/**
 * Modifiers for the panel: { main: [item], ancestry: [item], parts: [{ key, label, face, items }] }.
 * Left / right pairs (l-... / r-...) are one item that sets both; item.main marks the sliders
 * shown without opening "More detail".
 */
export function groupModifiers(data) {
  const groups = new Map(data.modifiers.groups.map((g) => [g.id, g]));
  const eth = new Set(data.modifiers.macro?.ethnic ?? []);
  const parts = new Map([...FACE_PARTS, ...BODY_PARTS].map(([key, label]) => [key, { key, label, face: FACE.has(key), items: [] }]));
  const main = [], ancestry = [];
  const pairs = new Map(); // id with the side taken out -> item
  for (const m of data.modifiers.list) {
    const g = groups.get(m.group);
    const sub = (g?.label ?? '').replace(/^(left|right) /i, '');
    const item = { ...m, ids: [m.id], sub: capitalize(sub), main: m.tier ? m.tier === 'main' : !!m.macro };
    if (eth.has(m.id)) { ancestry.push(item); continue; }
    if (m.macro && !/breast/i.test(m.id)) { main.push(item); continue; }
    const own = `${String(m.group ?? '').split('/').pop()} ${g?.label ?? ''} ${m.id}`.toLowerCase();
    const key = m.part && parts.has(m.part) ? m.part : (OLD_PART.find(([, re]) => re.test(own)) ?? ['torso'])[0];
    const side = /(^|\/)([lr])-/.exec(m.id);
    if (side) {
      const pk = m.id.replace(/(^|\/)[lr]-/, '$1*-');
      const it = pairs.get(pk);
      if (it) { it.ids.push(m.id); continue; }
      pairs.set(pk, item);
    }
    parts.get(key).items.push(item);
  }
  const order = ['gender', 'age', 'height', 'weight', 'muscle', 'proportion'];
  const rank = (m) => { const i = order.findIndex((w) => m.id.toLowerCase().includes(w)); return i < 0 ? 99 : i; };
  main.sort((a, b) => rank(a) - rank(b));
  return { main, ancestry, parts: [...parts.values()].filter((p) => p.items.length) };
}

/** A readable label from a modifier id ("nose/nose-hump-decr|incr" -> "Nose hump"). */
function modLabel(id) {
  const last = String(id).split('/').pop().replace(/-(decr|incr|in|out|up|down|less|more|backward|forward|concave|convex|compress|uncompress|min|max)(\|[a-z]+)?$/i, '');
  return capitalize(last.replace(/^(l|r)-/, '').replace(/[-_]+/g, ' '));
}

/** The value next to a slider: years for age, female / male for gender, % for other 0..1 ones, else -100..100. */
function modText(m, v) {
  if (m.macro === 'age' || /\/Age$/.test(m.id)) {
    const pts = [[0, 1], [0.1875, 10], [0.5, 25], [1, 90]];
    for (let i = 1; i < pts.length; i++) if (v <= pts[i][0]) return `${Math.round(pts[i - 1][1] + ((pts[i][1] - pts[i - 1][1]) * (v - pts[i - 1][0])) / (pts[i][0] - pts[i - 1][0]))} y`;
    return '90 y';
  }
  if (m.macro === 'gender' || /\/Gender$/.test(m.id)) return v < 0.5 ? `${Math.round((1 - v) * 100)}% F` : `${Math.round(v * 100)}% M`;
  if ((m.rawMin ?? m.min ?? -1) >= 0) return `${Math.round(v * 100)}%`;
  return `${v > 0 ? '+' : ''}${Math.round(v * 100)}`;
}

let styled = false;
function style() {
  if (styled) return;
  styled = true;
  document.head.append(el('style', { textContent: `
    .ce details.f-group { border-top: 1px solid rgba(255, 255, 255, 0.07); padding: 3px 0; }
    .ce details.f-group > summary { cursor: pointer; font-size: 12px; color: #c8d0ef; padding: 4px 0; list-style: none; }
    .ce details.f-group > summary::-webkit-details-marker { display: none; }
    .ce details.f-group > summary::before { content: '▸ '; color: #7fefff; }
    .ce details.f-group[open] > summary::before { content: '▾ '; }
    .ce details.ce-more { margin-top: 6px; }
    .ce details.ce-more > summary { color: #7fefff; }
    .ce details.ce-more > details { margin-left: 10px; }
    .ce .ce-soft { color: #ffd27f; font-size: 11px; margin: 6px 0 0; }
    .ce .ce-worn { display: grid; grid-template-columns: 1fr auto auto; gap: 4px 6px; align-items: center; font-size: 12px; margin-bottom: 8px; }
    .ce .ce-worn span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ce .ce-worn input[type=color] { width: 28px; height: 22px; padding: 0; border: 1px solid rgba(255, 255, 255, 0.25); border-radius: 5px; background: none; }
    .ce .ce-worn button { padding: 1px 7px; font-size: 11px; }
    .ce .ce-tints { display: flex; flex-wrap: wrap; gap: 4px; grid-column: 1 / -1; margin-bottom: 4px; }
    .ce .ce-tints button { width: 18px; height: 18px; min-width: 18px; padding: 0; border-radius: 50%; border: 1px solid rgba(255, 255, 255, 0.3); }
    .ce .ce-tabs { margin: 6px 0; }
    .ce .ce-tabs button { font-size: 11px; padding: 3px 7px; }
    .ce .f-grid { max-height: 300px; overflow-y: auto; }
    .ce .f-tile img { object-fit: contain; }
    .ce .ce-lic { color: #8f9bc4; font-size: 10px; margin-top: 4px; }
    .ce .f-search { margin-top: 0; }
    .ce .f-search input { padding: 5px 8px; font-size: 12px; }
    .ce .ce-faces button { font-size: 11px; padding: 3px 7px; }
    .ce .ce-mature { display: flex; gap: 6px; align-items: center; font-size: 11px; color: #c8d0ef; margin-top: 6px; }
  ` }));
}

export function characterEditor(host, { data, getSpec, apply, instance = () => null, notify = () => {}, scroller = null, state = {}, onDrag = () => {}, extra = [] }) {
  style();
  host.classList.add('ce');
  state.open ??= new Set();
  state.tab ??= 'outfits';
  state.search ??= '';
  const mods = data.modifiers;

  const change = (fn, opts = {}) => {
    const spec = getSpec();
    fn(spec);
    for (const k of Object.keys(spec)) if (spec[k] === undefined) delete spec[k];
    apply(spec, opts);
  };
  /** Sets look fields (or a whole new spec when it has a base), then redraws. */
  const set = (fields, keepBase = true) => {
    change((s) => {
      if (fields.base && !keepBase) for (const k of Object.keys(s)) delete s[k];
      Object.assign(s, fields);
    }, { now: true });
    setTimeout(render, 60);
  };

  function render() {
    const scroll = scroller?.scrollTop ?? 0;
    const spec = getSpec();
    const full = resolveSpec(data, spec);
    const unreal = isUnrealistic(spec);
    const preset = data.presets[full.base]?.modifiers ?? {};
    const body = [];

    // ---- who: start over, a new random person, small variations, copy / paste ----
    body.push(el('div', { className: 'f-chips' }, [
      el('button', { textContent: 'John', title: 'Start over from John Doe', onclick: () => set({ base: 'john' }, false) }),
      el('button', { textContent: 'Jane', title: 'Start over from Jane Doe', onclick: () => set({ base: 'jane' }, false) }),
      el('button', { textContent: 'Random person', title: 'A new plausible person: age, build, face, skin, hair and outfit', onclick: () => set(randomCharacter(data, { base: Math.random() < 0.5 ? 'jane' : 'john' }), false) }),
      el('button', { textContent: 'Vary a little', title: 'The same person, a slightly different face and build', onclick: () => set({ modifiers: randomCharacter(data, { base: full.base, keep: { ...preset, ...(spec.modifiers ?? {}) } }).modifiers }) }),
      el('button', { textContent: 'Copy look', onclick: () => { state.copied = structuredClone(getSpec()); navigator.clipboard?.writeText(JSON.stringify(state.copied)).catch(() => {}); notify('Look copied. Open another character and press "Paste look".'); render(); } }),
      ...(state.copied ? [el('button', { textContent: 'Paste look', onclick: () => set(structuredClone(state.copied), false) })] : []),
      ...extra,
    ]));

    // ---- sliders ----
    const groups = groupModifiers(data);
    const eth = mods.macro?.ethnic ?? [];
    const setters = new Map(); // modifier id -> (value, range) updates its slider
    const heightLabel = el('span', { textContent: '' });
    const showHeight = () => (heightLabel.textContent = instance()?.size?.y ? ` · ${instance().size.y.toFixed(2)} m tall` : '');
    const soft = el('div', { className: 'ce-soft' });
    const showSoft = (values) => {
      const { scale } = applyBudget(mods.list, mods.limits, values, { unrealistic: unreal });
      const parts = Object.entries(scale).map(([p, k]) => `${p} ${Math.round(k * 100)}%`);
      soft.textContent = parts.length ? `Many strong features at once: scaled down to stay human (${parts.join(', ')}).` : '';
    };
    showHeight();
    showSoft(full.modifiers);
    const slider = (m) => {
      const cur = full.modifiers[m.id] ?? m.default ?? 0;
      const [lo, hi] = rangeGiven(m, mods.limits, full.modifiers, { unrealistic: unreal });
      const out = el('span', { className: 'f-value', textContent: modText(m, cur) });
      const input = el('input', { type: 'range', min: lo, max: hi, step: 0.01, value: cur });
      input.addEventListener('input', () => {
        const v = +input.value;
        out.textContent = modText(m, v);
        change((s) => {
          const next = { ...(s.modifiers ?? {}) };
          for (const id of m.ids) next[id] = +v.toFixed(2);
          if (eth.includes(m.id)) {
            // MakeHuman's ethnic mix sums to 1: the other two share the rest as they were
            const now = resolveSpec(data, s).modifiers;
            const others = eth.filter((id) => id !== m.id);
            const sum = others.reduce((a, id) => a + now[id], 0);
            for (const id of others) {
              next[id] = +((sum > 0.001 ? now[id] / sum : 1 / others.length) * (1 - v)).toFixed(3);
              setters.get(id)?.(next[id]);
            }
          }
          // The age moves what height, muscle and weight may be (and weight the least muscle).
          const all = { ...preset, ...next };
          const safe = clampModifiers(mods.byId, mods.limits, all, { unrealistic: unreal });
          for (const r of mods.limits?.macro?.rules ?? []) {
            const rm = mods.byId.get(r.id);
            if (!rm || unreal) continue;
            if (next[r.id] !== undefined && Math.abs(safe[r.id] - next[r.id]) > 1e-4) next[r.id] = +safe[r.id].toFixed(3);
            setters.get(r.id)?.(safe[r.id] ?? rm.default, rangeGiven(rm, mods.limits, safe, {}));
          }
          s.modifiers = next;
          showSoft(modifierValues(mods, { ...preset, ...next }, { unrealistic: unreal }));
        });
        showHeight();
      });
      input.addEventListener('dblclick', () => {
        input.value = m.default ?? 0;
        input.dispatchEvent(new Event('input'));
      });
      input.addEventListener('pointerdown', () => onDrag(true));
      input.addEventListener('pointerup', () => (onDrag(false), setTimeout(showHeight, 80)));
      input.addEventListener('change', () => onDrag(false));
      input.addEventListener('keydown', (ev) => ev.stopPropagation());
      setters.set(m.id, (v, range) => {
        if (range) (input.min = range[0]), (input.max = range[1]);
        input.value = v;
        out.textContent = modText(m, +input.value);
      });
      const label = m.label && !/decr|incr/i.test(m.label) ? m.label : modLabel(m.id);
      return el('label', { className: 'f-cslider', title: `${m.ids?.join(' + ') ?? m.id}${m.description ? ` — ${m.description}` : ''} (double-click: back to default)` }, [el('span', { textContent: label }), input, out]);
    };
    const group = (key, title, children, cls = 'f-group') => {
      const d = el('details', { className: cls, open: state.open.has(key) }, [el('summary', { textContent: title }), ...children]);
      d.addEventListener('toggle', () => (d.open ? state.open.add(key) : state.open.delete(key)));
      return d;
    };
    const mainOf = (face) => groups.parts.filter((p) => p.face === face).flatMap((p) => p.items.filter((i) => i.main));
    const more = (face) => groups.parts.filter((p) => p.face === face && p.items.some((i) => !i.main)).map((p) => {
      const rest = p.items.filter((i) => !i.main);
      return group(`part:${p.key}`, `${p.label} (${rest.length})`, rest.map(slider));
    });
    const count = (face) => groups.parts.filter((p) => p.face === face).reduce((n, p) => n + p.items.filter((i) => !i.main).length, 0);
    body.push(el('div', { className: 'f-section' }, [
      el('div', { className: 'f-label' }, ['Body', heightLabel]),
      el('div', { className: 'f-main' }, [...groups.main.map(slider), ...mainOf(false).map(slider)]),
      ...(groups.ancestry.length ? [group('ancestry', 'Ancestry (3)', groups.ancestry.map(slider))] : []),
      ...(count(false) ? [group('more:body', `More detail: body (${count(false)} sliders)`, more(false), 'f-group ce-more')] : []),
    ]));
    body.push(el('div', { className: 'f-section' }, [
      el('div', { className: 'f-label', textContent: 'Face' }),
      el('div', { className: 'f-main' }, mainOf(true).map(slider)),
      ...(count(true) ? [group('more:face', `More detail: face (${count(true)} sliders)`, more(true), 'f-group ce-more')] : []),
      soft,
    ]));

    // ---- expression: presets, intensity, every pose unit ----
    const presets = expressionPresets(data, { years: ageYears(mods, full.modifiers[findModifier(data, /Age$/)?.id] ?? 0.5), mature: matureContent() });
    if (presets.length) {
      const cur = spec.expression ?? null;
      const curName = cur?.name ?? (cur?.units ? null : 'neutral');
      const intensity = cur?.intensity ?? 1;
      const setFace = (e) => set({ expression: e && e.name !== 'neutral' ? e : undefined });
      const chip = (p) => el('button', { textContent: p.label, className: p.name === curName ? 'on' : '', title: `${p.name}${p.tags?.length ? ` · ${p.tags.join(', ')}` : ''}`, onclick: () => setFace({ name: p.name, ...(intensity !== 1 ? { intensity } : {}) }) });
      const basic = presets.filter((p) => p.group === 'basic'), mh = presets.filter((p) => p.group === 'makehuman'), adult = presets.filter((p) => p.mature);
      const out = el('span', { className: 'f-value', textContent: `${Math.round(intensity * 100)}%` });
      const strength = el('input', { type: 'range', min: 0, max: 1.25, step: 0.05, value: intensity, disabled: !cur });
      strength.addEventListener('input', () => {
        out.textContent = `${Math.round(+strength.value * 100)}%`;
        change((s) => s.expression && (s.expression = { ...s.expression, intensity: +(+strength.value).toFixed(2) }));
      });
      strength.addEventListener('keydown', (ev) => ev.stopPropagation());
      // Every unit: starting from the preset showing, a slider turns it into a face of its own.
      const unitsNow = cur?.units ?? (cur?.name ? data.expr?.presetByName.get(cur.name)?.units : null) ?? {};
      const byGroup = new Map();
      for (const u of expressionUnits(data)) (byGroup.get(u.group) ?? byGroup.set(u.group, []).get(u.group)).push(u);
      const unitSlider = (u) => {
        const v = unitsNow[u.name] ?? 0;
        const val = el('span', { className: 'f-value', textContent: `${Math.round(v * 100)}` });
        const input = el('input', { type: 'range', min: 0, max: 1, step: 0.01, value: v });
        input.addEventListener('input', () => {
          val.textContent = `${Math.round(+input.value * 100)}`;
          change((s) => {
            const base = s.expression?.units ?? (s.expression?.name ? data.expr?.presetByName.get(s.expression.name)?.units : null) ?? {};
            const units = { ...base, [u.name]: +(+input.value).toFixed(2) };
            for (const k of Object.keys(units)) if (!units[k]) delete units[k];
            s.expression = Object.keys(units).length ? { units, ...(s.expression?.intensity !== undefined ? { intensity: s.expression.intensity } : {}) } : undefined;
          });
        });
        input.addEventListener('pointerdown', () => onDrag(true));
        input.addEventListener('pointerup', () => onDrag(false));
        input.addEventListener('change', () => (onDrag(false), setTimeout(render, 60)));
        input.addEventListener('keydown', (ev) => ev.stopPropagation());
        input.addEventListener('dblclick', () => ((input.value = 0), input.dispatchEvent(new Event('input'))));
        return el('label', { className: 'f-cslider', title: `${u.name} (double-click: 0)` }, [el('span', { textContent: u.label }), input, val]);
      };
      const GROUPS = [['brows', 'Brows'], ['eyelids', 'Eyelids'], ['eyes', 'Eye direction'], ['cheeks', 'Cheeks'], ['nose', 'Nose'], ['mouth', 'Mouth corners'], ['lips', 'Lips'], ['jaw', 'Jaw'], ['tongue', 'Tongue']];
      const unitGroups = GROUPS.filter(([g]) => byGroup.has(g)).map(([g, label]) => group(`face:${g}`, `${label} (${byGroup.get(g).length})`, byGroup.get(g).map(unitSlider)));
      // The creator's switch for mature content (world setting; adult expressions and models).
      const creator = !!hooks.scripts?.creator;
      const matureBox = el('input', { type: 'checkbox', checked: matureContent() });
      matureBox.addEventListener('change', () => {
        hooks.scripts?.send?.({ t: 'cmd', name: matureBox.checked ? 'mature-on' : 'mature-off' });
        notify(matureBox.checked ? 'Mature content on for this world: adult expressions on adult characters (18 or older), and adult models.' : 'Mature content off.');
        setTimeout(render, 400);
      });
      const years = ageYears(mods, full.modifiers[findModifier(data, /Age$/)?.id] ?? 0.5);
      body.push(el('div', { className: 'f-section' }, [
        el('div', { className: 'f-label', textContent: `Expression · ${cur?.name ? data.expr?.presetByName.get(cur.name)?.label ?? cur.name : cur?.units ? 'own face' : 'neutral'}` }),
        el('div', { className: 'f-chips ce-faces' }, [chip({ name: 'neutral', label: 'Neutral', tags: [] }), ...basic.filter((p) => p.name !== 'neutral').map(chip)]),
        ...(adult.length ? [el('div', { className: 'f-note f-sub', textContent: 'Mature (adults, this world only)' }), el('div', { className: 'f-chips ce-faces' }, adult.map(chip))] : []),
        el('label', { className: 'f-cslider', title: 'How strong the expression is' }, [el('span', { textContent: 'Intensity' }), strength, out]),
        ...(mh.length ? [group('face:mh', `MakeHuman's expressions (${mh.length})`, [el('div', { className: 'f-chips ce-faces' }, mh.map(chip))])] : []),
        group('more:expression', `More detail: every face unit (${expressionUnits(data).length} sliders)`, unitGroups, 'f-group ce-more'),
        ...(creator && !hooks.scripts?.matureUnavailable ? [el('label', { className: 'ce-mature', title: years < ADULT_AGE ? `Mature expressions never show on characters under ${ADULT_AGE}; this one is about ${Math.round(years)}.` : 'World setting: adult expressions ("pleasure", "ahegao") on adult characters, and adult models.' }, [matureBox, el('span', { textContent: 'Mature content (adult expressions and models)' })])] : []),
      ]));
    }

    // ---- skin (flat tones, and photo skins whose gender / age variant follows the body) and eyes ----
    const swatches = (items, current, onPick) => el('div', { className: 'f-chips' }, items.map((it) => el('button', {
      className: `${it.color ? 'f-swatch' : ''}${it.id === current ? ' on' : ''}`, title: it.label, style: it.color ? `background: ${it.color}` : '', textContent: it.color ? '' : it.label, onclick: () => onPick(it.id),
    })));
    const sub = (text) => el('div', { className: 'f-note f-sub', textContent: text });
    const skins = data.skins.list ?? [];
    const tones = skins.filter((x) => !x.texture);
    const photo = [...new Set(skins.filter((x) => x.texture).map((x) => x.ethnicity ?? x.id))].map((k) => skins.find((x) => x.texture && (x.ethnicity ?? x.id) === k && x.age === 'young') ?? skins.find((x) => (x.ethnicity ?? x.id) === k));
    const curSkin = skins.find((x) => x.id === full.skin);
    const skinOn = curSkin?.texture ? photo.find((x) => (x.ethnicity ?? x.id) === (curSkin.ethnicity ?? curSkin.id))?.id : full.skin;
    const eyes = data.skins.eyes ?? [];
    body.push(el('div', { className: 'f-section' }, [
      el('div', { className: 'f-label', textContent: 'Skin and eyes' }),
      sub('Photo skin'),
      swatches(photo.map((x) => ({ id: x.id, color: x.swatch, label: x.ethnicity ? `${capitalize(x.ethnicity)} (photo)` : x.label })), skinOn, (id) => set({ skin: id })),
      sub('Tone'),
      swatches((tones.length ? tones : SKIN_TONES.map((c) => ({ id: c, swatch: c, label: c }))).map((x) => ({ id: x.id, color: x.swatch ?? x.color, label: x.label ?? x.id })), skinOn, (id) => set({ skin: id })),
      sub('Eyes'),
      swatches((eyes.length ? eyes : EYE_COLORS.map((c) => ({ id: c, swatch: c, label: c }))).map((x) => ({ id: x.id, color: x.swatch, label: x.label ?? x.id })), full.eyes, (id) => set({ eyes: id })),
      sub('Hair color (hair, brows and beard)'),
      swatches([{ id: '', label: 'Natural', color: null }, ...HAIR_COLORS.map(([c, label]) => ({ id: c, color: c, label }))], full.hair_color ?? '', (id) => set({ hair_color: id || undefined })),
    ]));

    // ---- wardrobe: what is worn (with a tint each), then everything by category ----
    const cats = wardrobe(data);
    if (cats.length) {
      const worn = clothesList(spec.clothes ?? data.presets[full.base]?.clothes ?? []);
      const wornIds = new Set(worn.map((c) => c.id));
      const field = { hair: 'hair', eyebrows: 'eyebrows', eyelashes: 'eyelashes' };
      const isOn = (p) => (field[p.kind] ? full[field[p.kind]] === p.name : wornIds.has(p.name));
      const pick = (p) => {
        if (field[p.kind]) return set({ [field[p.kind]]: isOn(p) ? 'none' : p.name });
        set({ clothes: toggleClothes(data, worn, p.name) });
      };
      const tint = (id, color) => change((s) => {
        s.clothes = packClothes(worn.map((c) => (c.id === id ? { ...c, color } : c)));
        for (const c of worn) if (c.id === id) c.color = color;
      }, { now: false });
      const wornBox = el('div', { className: 'ce-worn' });
      for (const c of worn) {
        const p = data.proxyByName.get(c.id);
        const input = el('input', { type: 'color', value: c.color ?? '#808080', title: 'Tint this piece' });
        input.addEventListener('input', () => tint(c.id, input.value));
        input.addEventListener('keydown', (ev) => ev.stopPropagation());
        wornBox.append(
          el('span', { textContent: `${p?.label ?? c.id}${c.color ? '' : ' · own colors'}`, title: c.id }), input,
          el('button', { textContent: '✕', title: 'Take off', onclick: () => set({ clothes: packClothes(worn.filter((x) => x.id !== c.id)) }) }),
          el('div', { className: 'ce-tints' }, [
            el('button', { title: 'Its own colors', textContent: '∅', style: 'font-size: 10px; width: 22px; border-radius: 6px', onclick: () => set({ clothes: packClothes(worn.map((x) => (x.id === c.id ? { id: x.id, color: null } : x))) }) }),
            ...TINTS.map(([hex, name]) => el('button', { title: name, style: `background: ${hex}`, onclick: () => set({ clothes: packClothes(worn.map((x) => (x.id === c.id ? { id: x.id, color: hex } : x))) }) })),
          ]),
        );
      }
      const search = el('input', { type: 'search', placeholder: `Search ${data.proxies.length} items (suit, boots, beard, helmet...)`, value: state.search });
      const grid = el('div', { className: 'f-grid' });
      const tabs = el('div', { className: 'f-chips ce-tabs' });
      const lic = el('div', { className: 'ce-lic' });
      const fill = () => {
        const q = state.search.trim().toLowerCase().split(/\s+/).filter(Boolean);
        const hay = (p) => `${p.name} ${p.label} ${p.category} ${p.slot} ${(p.tags ?? []).join(' ')} ${p.author ?? ''}`.toLowerCase();
        const items = q.length ? data.proxies.filter((p) => q.every((w) => hay(p).includes(w))) : cats.find((c) => c.id === state.tab)?.items ?? cats[0].items;
        tabs.replaceChildren(...cats.map((c) => el('button', { textContent: `${c.label} ${c.items.length}`, className: !q.length && c.id === state.tab ? 'on' : '', onclick: () => { state.tab = c.id; state.search = search.value = ''; fill(); } })));
        grid.replaceChildren(...items.slice(0, 120).map((p) => el('button', { className: `f-tile${isOn(p) ? ' on' : ''}`, title: `${p.label} (${p.name})${p.author ? ` by ${p.author}` : ''}, ${p.license ?? ''}`, onclick: () => pick(p) }, [
          p.thumb ? el('img', { src: characterBase() + p.thumb, loading: 'lazy', alt: '' }) : el('div', { className: 'f-noimg', textContent: '◆' }),
          el('span', { textContent: p.label }),
        ])));
        if (!items.length) grid.append(el('div', { className: 'f-note', textContent: 'Nothing matches.' }));
        const by = items.filter((p) => p.license && !/^CC0/.test(p.license)).length;
        lic.textContent = by ? `${by} of these are CC-BY: their authors are listed in Credits while worn.` : '';
      };
      search.addEventListener('input', () => { state.search = search.value; fill(); });
      search.addEventListener('keydown', (ev) => ev.stopPropagation());
      fill();
      body.push(el('div', { className: 'f-section' }, [
        el('div', { className: 'f-label', textContent: `Wardrobe · wearing ${worn.length}` }),
        wornBox,
        el('div', { className: 'f-search' }, [search]),
        tabs, grid, lic,
      ]));
    }

    // ---- stylized bodies ----
    body.push(el('div', { className: 'f-section' }, [group('unreal', 'Beyond human', [
      el('div', { className: 'f-note f-sub', textContent: 'Sliders normally stay inside what people look like. For an orc, a giant or a caricature, lift the limits (MakeHuman\'s full ranges, no softening).' }),
      el('div', { className: 'f-chips' }, [el('button', { textContent: unreal ? 'Limits lifted: back to human' : 'Lift the human limits', className: unreal ? 'on' : '', onclick: () => set({ unrealistic: unreal ? undefined : true }) })]),
    ])]));

    host.replaceChildren(...body);
    if (scroller) scroller.scrollTop = scroll;
  }

  return { render };
}
