// The plausibility limits written into modifiers.json (see FORMAT.md "Limits" and
// public/js/character-limits.js, which applies them). Per-modifier safe ranges are measured by
// tools/characters/analyze.mjs and stored in tools/characters/limits.json; the rest is here.

/** Body part of a regular modifier (budget group), from MakeHuman's target folder and name. */
export function partOf(id) {
  const [folder, name] = id.split('/');
  if (folder === 'armslegs') {
    if (/hand/.test(name)) return 'hands';
    if (/foot/.test(name)) return 'feet';
    if (/arm/.test(name)) return 'arms';
    return 'legs';
  }
  return { head: 'head', forehead: 'forehead', eyebrows: 'brows', neck: 'neck', eyes: 'eyes', nose: 'nose', mouth: 'mouth', ears: 'ears', chin: 'chin', cheek: 'cheeks', torso: 'torso', hip: 'hips', stomach: 'stomach', buttocks: 'hips', pelvis: 'hips', breast: 'breast' }[folder] ?? folder;
}
const FACE = new Set(['head', 'forehead', 'brows', 'neck', 'eyes', 'nose', 'mouth', 'ears', 'chin', 'cheeks']);
export const regionOf = (part) => (FACE.has(part) ? 'face' : 'body');

/**
 * Budgets, in units of "one modifier at its safe extreme" (character-limits.js applyBudget).
 * part 1.6: two features of one part at their extreme (sqrt 2), or five at 70%; more than that
 * and the part scales down. face 3.2 / body 3.0: about ten features at their extreme over the
 * whole face. Tuned with `node tools/characters/analyze.mjs --stacks`.
 */
export const BUDGETS = { part: 1.6, parts: { head: 1.3, neck: 1.3, forehead: 1.2 }, regions: { face: 3.2, body: 3.0 } };

/**
 * Anthropometric clamp of the main sliders by age: [age value, lo, hi] (linear in between).
 * Age 0.08 is about 5 years, 0.1875 = 10, 0.34 about 17, 0.5 = 25, 1 = 90.
 *  - Height: MakeHuman's slider runs from a 1.22 m to a 2.31 m woman (1.36 to 2.45 m man).
 *    Adults keep 0.28..0.74: women about 1.43 to 1.94 m, men 1.57 to 2.08 m. Children vary less.
 *  - Muscle and weight: children stay near the middle (no bodybuilder or obese 5-year-olds:
 *    those targets fold the small body). Adults keep everything but the emaciated end.
 *  - Breast size: at most average under about 14.
 */
const AGE = 'macrodetails/Age';
export const MACRO_LIMITS = {
  rules: [
    { id: 'macrodetails-height/Height', by: AGE, points: [[0.08, 0.45, 0.6], [0.1875, 0.36, 0.64], [0.34, 0.3, 0.72], [0.5, 0.28, 0.74], [1, 0.28, 0.72]] },
    { id: 'macrodetails-universal/Muscle', by: AGE, points: [[0.08, 0.4, 0.55], [0.1875, 0.3, 0.62], [0.34, 0.1, 0.9], [0.45, 0, 1], [1, 0, 1]] },
    { id: 'macrodetails-universal/Weight', by: AGE, points: [[0.08, 0.4, 0.62], [0.1875, 0.3, 0.75], [0.34, 0.1, 0.95], [0.45, 0.04, 1], [1, 0.04, 1]] },
    { id: 'breast/BreastSize', by: AGE, points: [[0.08, 0.4, 0.5], [0.26, 0.2, 0.5], [0.34, 0, 0.85], [0.42, 0, 1], [1, 0, 1]] },
    // The heaviest bodies keep some muscle: weight 1 with muscle 0 folds the belly and fingers.
    { id: 'macrodetails-universal/Muscle', by: 'macrodetails-universal/Weight', points: [[0.75, 0, 1], [1, 0.25, 1]] },
  ],
};
/** Youngest age (about 5 years; MakeHuman's baby end folds the hands and face of this mesh). */
export const AGE_YOUNG_MIN = 0.08;

/** Lateral shifts of midline parts make a lopsided body: a small range whatever the measures say. */
const LATERAL = /^(torso\/torso|hip\/hip|head\/head|neck\/neck|nose\/nose|mouth\/mouth)-trans-in\|out$/;
export const FIXED_RANGES = (id) => (LATERAL.test(id) ? [-0.3, 0.3] : null);

/** The sliders the panel shows first (the rest sit under "More detail"); l- ids stand for the pair. */
export const MAIN_SLIDERS = new Set([
  'macrodetails/Gender', 'macrodetails/Age', 'macrodetails-universal/Muscle', 'macrodetails-universal/Weight', 'macrodetails-height/Height', 'macrodetails-proportions/BodyProportions',
  'macrodetails/African', 'macrodetails/Asian', 'macrodetails/Caucasian', 'breast/BreastSize', 'breast/BreastFirmness',
  'head/head-fat-decr|incr', 'head/head-age-decr|incr',
  'eyes/l-eye-scale-decr|incr', 'eyes/l-eye-trans-in|out', 'eyebrows/eyebrows-trans-down|up',
  'nose/nose-scale-vert-decr|incr', 'nose/nose-scale-horiz-decr|incr', 'nose/nose-scale-depth-decr|incr', 'nose/nose-hump-decr|incr',
  'mouth/mouth-scale-horiz-decr|incr', 'mouth/mouth-upperlip-volume-decr|incr', 'mouth/mouth-lowerlip-volume-decr|incr',
  'cheek/l-cheek-bones-decr|incr', 'cheek/l-cheek-volume-decr|incr',
  'chin/chin-width-decr|incr', 'chin/chin-height-decr|incr', 'chin/chin-prominent-decr|incr', 'chin/chin-bones-decr|incr',
  'ears/l-ear-scale-decr|incr', 'ears/l-ear-wing-decr|incr',
  'neck/neck-scale-horiz-decr|incr',
  'torso/torso-vshape-decr|incr', 'torso/torso-scale-horiz-decr|incr', 'hip/hip-scale-horiz-decr|incr', 'stomach/stomach-tone-decr|incr', 'stomach/stomach-pregnant-decr|incr', 'buttocks/buttocks-volume-decr|incr',
  'armslegs/l-upperarm-muscle-decr|incr', 'armslegs/upperlegs-height-decr|incr',
]);
const twin = (id) => id.replace(/(^|\/)r-/, '$1l-');

/**
 * Adds the limits to the pipeline's modifier list (mutates): rawMin / rawMax keep MakeHuman's
 * range, min / max become the safe one; part, region and tier are set. Returns the `limits`
 * block of modifiers.json. measured: limits.json's { modifiers: { id: [min, max] } } or null.
 */
export function applyLimits(modifiers, measured) {
  let tightened = 0;
  for (const m of modifiers) {
    m.tier = MAIN_SLIDERS.has(m.id) || MAIN_SLIDERS.has(twin(m.id)) ? 'main' : 'detail';
    if (m.macro) continue;
    m.part = partOf(m.id);
    m.region = regionOf(m.part);
    m.rawMin = m.rawMin ?? m.min;
    m.rawMax = m.rawMax ?? m.max;
    const r = FIXED_RANGES(m.id) ?? measured?.modifiers?.[m.id] ?? null;
    m.min = r ? Math.max(m.rawMin, r[0]) : m.rawMin;
    m.max = r ? Math.min(m.rawMax, r[1]) : m.rawMax;
    if (m.min !== m.rawMin || m.max !== m.rawMax) tightened++;
  }
  const age = modifiers.find((m) => m.id === AGE);
  if (age) {
    age.rawYoungMin = age.rawYoungMin ?? age.youngMin ?? 0;
    age.youngMin = AGE_YOUNG_MIN;
  }
  for (const r of MACRO_LIMITS.rules) {
    const m = modifiers.find((x) => x.id === r.id);
    if (!m || r.by !== AGE) continue;
    m.rawMin = m.rawMin ?? m.min;
    m.rawMax = m.rawMax ?? m.max;
    m.min = Math.min(...r.points.map((p) => p[1]));
    m.max = Math.max(...r.points.map((p) => p[2]));
  }
  return {
    limits: {
      note: 'Applied by public/js/character-limits.js. min/max of each modifier are the safe range (rawMin/rawMax: MakeHuman\'s); macro.rules = [{ id, by, points: [[x, lo, hi], ...] }] keeps main slider `id` within [lo, hi] at value x of slider `by`; budgets: per part and region, sqrt(sum((value / safe extreme)^2)) above the budget scales that part down. A spec with unrealistic: true skips all of it.',
      macro: MACRO_LIMITS,
      budgets: BUDGETS,
      measured: measured ? { by: 'tools/characters/analyze.mjs', date: measured.generated ?? null, tolerances: measured.tolerances ?? null } : null,
    },
    tightened,
  };
}
