// Keeps parametric characters human. Pure functions on the data of modifiers.json, shared by
// the runtime (character.js), the Character panel (focus.js), the server (server/characters.js)
// and the pipeline's analysis (tools/characters/analyze.mjs), so all of them agree.
//
// Three layers (the numbers come from tools/characters/analyze.mjs, see FORMAT.md "Limits"):
//  1. Safe ranges: every modifier has min / max inside MakeHuman's raw range (rawMin / rawMax),
//     set where the raw extreme takes a measured proportion outside what people have, or folds
//     the mesh.
//  2. Anthropometric clamp of the main sliders: what height, muscle, weight and breast size may
//     be depends on the age (a 6-year-old is not 2 m tall or a bodybuilder), and the least
//     muscle on the weight (the heaviest body with no muscle at all folds in on itself).
//  3. Plausibility budget: one extreme feature is human, forty at once are not. Each regular
//     modifier's value counts as a fraction u = value / its safe extreme. Per body part (nose,
//     mouth, eyes, torso, ...) and per region (face, body) the combined deviation is
//     D = sqrt(sum u^2), left / right twins counted once. Where D is over its budget, that
//     part's (then the region's) values are scaled down together by budget / D.
//     Layers 1 and 2 change the stored values (the server clamps too); layer 3 only changes
//     the shape that is baked, so sliders stay where they were put.
//
// A spec with "unrealistic": true skips all three (MakeHuman's raw ranges): stylized people.

const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Piecewise-linear y(x) through [[x, y], ...] (x ascending), clamped at the ends. */
function piecewise(pts, x) {
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return x1 === x0 ? y1 : y0 + ((y1 - y0) * (x - x0)) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

/** [min, max] a modifier may take. young: the child targets exist (age below 25). */
export function modifierRange(m, { unrealistic = false, young = true } = {}) {
  if (unrealistic) return [(young ? m.rawYoungMin : null) ?? m.rawMin ?? (young ? m.youngMin : null) ?? m.min ?? -1, m.rawMax ?? m.max ?? 1];
  return [(young ? m.youngMin : null) ?? m.min ?? -1, m.max ?? 1];
}

/**
 * Layers 1 and 2 on a { id: value } map: every given value inside its safe range, and the main
 * sliders inside what the others allow. limits.macro.rules = [{ id, by, points: [[x, lo, hi], ...] }]:
 * modifier `id` stays within [lo, hi] at the value x of modifier `by` (linear in between), in
 * the order listed (height, muscle, weight and breast size by age; then muscle by weight).
 * Only ids present in `values` are returned, so partial specs stay partial; `context` supplies
 * the values not given (the preset, or the character's current values).
 * list: modifiers.json modifiers (array or Map by id); limits: modifiers.json limits.
 */
export function clampModifiers(list, limits, values = {}, { unrealistic = false, context = {} } = {}) {
  const out = {};
  const byId = list instanceof Map ? list : new Map(list.map((m) => [m.id, m]));
  for (const [id, raw] of Object.entries(values)) {
    const v = num(raw);
    const m = byId.get(id);
    if (v === null || !m) continue;
    const [lo, hi] = modifierRange(m, { unrealistic });
    out[id] = Math.min(hi, Math.max(lo, v));
  }
  if (unrealistic) return out;
  for (const r of limits?.macro?.rules ?? []) {
    if (out[r.id] === undefined) continue;
    const [lo, hi] = macroRange(r, out[r.by] ?? num(context[r.by]) ?? byId.get(r.by)?.default ?? 0.5);
    out[r.id] = Math.min(hi, Math.max(lo, out[r.id]));
  }
  return out;
}

/** [lo, hi] of a macro rule at the value x of its `by` modifier. */
export function macroRange(rule, x) {
  return [piecewise(rule.points.map((p) => [p[0], p[1]]), x), piecewise(rule.points.map((p) => [p[0], p[2]]), x)];
}

/** The range of modifier m given the other values (its safe range narrowed by every macro rule on it). */
export function rangeGiven(m, limits, values = {}, opts = {}) {
  let [lo, hi] = modifierRange(m, opts);
  if (opts.unrealistic) return [lo, hi];
  for (const r of limits?.macro?.rules ?? []) {
    if (r.id !== m.id || values[r.by] === undefined) continue;
    const [a, b] = macroRange(r, values[r.by]);
    lo = Math.max(lo, a);
    hi = Math.min(hi, b);
  }
  return [lo, hi];
}

/**
 * Layer 3 on a full { id: value } map (every modifier present, already clamped): returns
 * { values, scale: { "<part or region>": factor < 1 }, deviation: { "<part or region>": D / budget } }.
 * `values` is a new map with the parts over budget scaled toward their defaults.
 */
export function applyBudget(list, limits, values, { unrealistic = false } = {}) {
  const out = { ...values };
  const scale = {}, deviation = {};
  const B = limits?.budgets;
  if (unrealistic || !B) return { values: out, scale, deviation };
  const mods = list instanceof Map ? [...list.values()] : list;
  const groups = new Map(); // part -> [{ m, u }]
  const seen = new Set();
  const frac = (m) => {
    const d = m.default ?? 0;
    const x = (out[m.id] ?? d) - d;
    const ext = x >= 0 ? (m.max ?? 1) - d : d - (m.min ?? -1);
    return ext > 1e-6 ? x / ext : 0;
  };
  for (const m of mods) {
    if (m.macro || !m.part) continue;
    if (!groups.has(m.part)) groups.set(m.part, []);
    groups.get(m.part).push(m);
  }
  // D of a set of modifiers: a left / right pair counts once (its larger side).
  const D = (ms) => {
    seen.clear();
    let sum = 0;
    for (const m of ms) {
      if (seen.has(m.id)) continue;
      let u = Math.abs(frac(m));
      const twin = m.symmetric && ms.find((o) => o.id === m.symmetric);
      if (twin) {
        seen.add(twin.id);
        u = Math.max(u, Math.abs(frac(twin)));
      }
      sum += u * u;
    }
    return Math.sqrt(sum);
  };
  const shrink = (ms, k) => {
    for (const m of ms) {
      const d = m.default ?? 0;
      out[m.id] = d + ((out[m.id] ?? d) - d) * k;
    }
  };
  for (const [part, ms] of groups) {
    const budget = B.parts?.[part] ?? B.part;
    if (!budget) continue;
    const d = D(ms);
    deviation[part] = d / budget;
    if (d > budget) shrink(ms, (scale[part] = budget / d));
  }
  for (const [region, budget] of Object.entries(B.regions ?? {})) {
    const ms = mods.filter((m) => !m.macro && m.region === region);
    const d = D(ms);
    deviation[region] = d / budget;
    if (d > budget) shrink(ms, (scale[region] = budget / d));
  }
  return { values: out, scale, deviation };
}

/** True when a spec asks for the raw MakeHuman ranges. */
export const isUnrealistic = (spec) => spec?.unrealistic === true;

// ---- mature expressions ------------------------------------------------------------------------
//
// Some face expressions are sexual (expressions.json presets with mature: true, e.g. "pleasure",
// "ahegao"). They only ever show on adult characters (the age modifier maps to ADULT_AGE years or
// more, MakeHuman's ageYears points) and only in worlds whose creator switched mature content on
// (world.mature). Every place that sets an expression asks expressionGate: the server (entity
// specs, players' "/face", scripts), the runtime (character.js), the panel and the assistant.

export const ADULT_AGE = 18;

/** Years for an Age modifier value, on MakeHuman's points ([[0, 1], [0.1875, 10], [0.5, 25], [1, 90]]). */
export function yearsOf(age, points = [[0, 1], [0.1875, 10], [0.5, 25], [1, 90]]) {
  return piecewise(points, typeof age === 'number' && Number.isFinite(age) ? age : 0.5);
}

/**
 * The mature preset an expression is or comes close to, or null. expr: { name?, units: { unit: w },
 * intensity? }; presets: expressions.json presets. A named non-mature preset is never mature; raw
 * unit weights count as mature when they point the same way as a mature preset's (cosine >= 0.9)
 * with at least half its strength, so the gate cannot be dodged by sending the units themselves.
 */
export function matureLike(expr, presets = []) {
  if (!expr) return null;
  const byName = new Map(presets.map((p) => [p.name, p]));
  if (expr.name) return byName.get(expr.name)?.mature ? expr.name : null;
  const k = Number.isFinite(expr.intensity) ? expr.intensity : 1;
  const a = Object.fromEntries(Object.entries(expr.units ?? {}).map(([u, w]) => [u, w * k]));
  const norm = (o) => Math.sqrt(Object.values(o).reduce((s, w) => s + w * w, 0));
  const na = norm(a);
  if (na < 1e-6) return null;
  for (const p of presets) {
    if (!p.mature) continue;
    const nb = norm(p.units ?? {});
    if (nb < 1e-6) continue;
    let dot = 0;
    for (const [u, w] of Object.entries(p.units)) dot += w * (a[u] ?? 0);
    if (dot / (na * nb) >= 0.9 && na >= 0.5 * nb) return p.name;
  }
  return null;
}

/**
 * May this expression show? null if yes, else why not: 'mature-off' (the world has mature content
 * off) or 'under-age' (the character is younger than minAge years). ageYears: the character's
 * age in years (character.js years(), or yearsOf(the Age modifier)).
 */
export function expressionGate(expr, { presets = [], ageYears = 0, mature = false, minAge = ADULT_AGE } = {}) {
  if (!matureLike(expr, presets)) return null;
  if (!mature) return 'mature-off';
  if (!(ageYears >= Math.max(ADULT_AGE, minAge ?? ADULT_AGE))) return 'under-age';
  return null;
}
