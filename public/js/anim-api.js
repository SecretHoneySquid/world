// hooks.anims: animations for the scripting layer (see interact-api.js for the contract).
// Thin glue over the animation registry (anims.js), the entity views (entities.js
// view.playClip) and the local player's emotes (player.js).

import { hooks } from './interact-api.js';
import { resolveAnim } from './anims.js';

const ME = new Set(['player', 'me', 'self']);

export function installAnimHooks({ entities, player }) {
  const viewOf = (target) => (typeof target === 'string' ? entities.views.get(target) : null);
  hooks.anims = {
    async play(target, clipId, { loop, fade = 0.3, speed = 1 } = {}) {
      if (ME.has(target)) return player.emote(clipId, { loop: loop ?? null, speed, quiet: true });
      const view = viewOf(target);
      return view?.playClip ? view.playClip(clipId, { loop: !!loop, fade, speed }) : false;
    },
    stop(target) {
      if (ME.has(target)) return void player.body.stopEmote();
      viewOf(target)?.stopClip?.();
    },
    playing(target) {
      return ME.has(target) ? player.body.emoting?.id ?? null : null;
    },
    resolve: (name) => resolveAnim(name).then((m) => (m ? { id: m.id, name: m.name, kind: m.kind, loop: m.loop, duration: m.duration } : null)),
    find: (query, { kind = '', limit = 8 } = {}) =>
      fetch(`/api/anims/find?q=${encodeURIComponent(String(query).slice(0, 120))}&kind=${encodeURIComponent(kind)}&limit=${limit | 0}`)
        .then((r) => (r.ok ? r.json() : []))
        .catch(() => []),
  };
  return hooks.anims;
}
