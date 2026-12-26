// Shared by the server and the client (pure, no DOM, no three.js).

/**
 * Entity id for a city walker / car / standing person that focus mode turned into its own
 * object. Fits the id pattern ^[a-z0-9_]{1,48}$ and stays unique for long city ids (hashed).
 */
export function detachId(cityId, prop, idx) {
  const id = `${cityId}__${prop}_${idx}`;
  if (id.length <= 48) return id;
  let h = 2166136261;
  for (const ch of cityId) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  return `${cityId.slice(0, 20)}_${h.toString(36)}__${prop}_${idx}`.slice(0, 48);
}
