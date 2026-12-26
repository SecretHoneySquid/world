// Motion generation providers: the plug-in point behind find_animations for clips no library
// has (text-to-motion such as Kimodo run locally, or the Uthana API). See README.md in this
// folder. One is written: Kimodo (./kimodo.js), called by the generate_animation tool through
// ../anim-generated.js, and switched on by being installed (WORLD_MOTION_GEN=0 switches it off).
//
// A provider is an object:
//
//   {
//     id: 'kimodo',                          // lowercase, also the registry library its clips go to
//     label: 'Kimodo (local)',               // shown to the assistant and in the credits
//     kind: 'text-to-motion',                // or 'video-to-motion'
//     paid: false,                           // true: costs money per call (needs the creator's opt-in and a cap)
//     library: { name, author, license, url },   // the library.json written for its clips; the
//                                            // licence must pass checkLibrary() in ../anims.js
//     enabled(): boolean,                    // configured on this machine AND switched on (env)
//     estimate({ description, seconds }): { seconds: number, cost_usd: number },
//     async generate({ description, seconds, loop }, { signal, workDir }):
//       { format: 'bvh' | 'glb' | 'proc',    // what it wrote
//         file?: string,                     // path of the BVH / GLB inside workDir
//         def?: object,                      // format 'proc': an anim-proc.js definition
//         skeleton?: string | object,        // bone map for tools/anims (a preset name or { part: bone })
//         credit?: string }                  // attribution a free tier may require
//   }
//
// The caller (../anim-generated.js) then runs the same steps as
// `npm run import:anims` on that one file: BVH / GLB -> motion -> clean-up -> a per-clip file
// under data/anims/<provider id>/clips/, plus its index entry (name, tags and kind from the
// description), and answers the assistant with the new clip id.
//
// Rules for providers:
// - Opt-in only. enabled() must be false unless the server's owner set it up (for example
//   ANIM_PROVIDERS=kimodo in .env, plus the provider's own key or path). Paid ones also need a
//   daily cap (ANIM_PROVIDER_DAILY_USD) that the caller enforces.
// - Outputs must be ours to serve to players as files. Do not wrap services whose terms forbid
//   that, and never fetch clips from Mixamo, ActorCore, MoCap Online or asset stores.
// - Send the provider the motion description only: no player names, no world content.

import { kimodo } from './kimodo.js';

/** Registered providers. */
export const providers = [];

const ID = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Adds a provider after checking it follows the contract above. */
export function registerProvider(p) {
  for (const k of ['id', 'label', 'kind']) if (typeof p?.[k] !== 'string') throw new Error(`provider.${k} must be a string`);
  if (!ID.test(p.id)) throw new Error('provider.id must be lowercase letters, digits, - or _');
  for (const k of ['enabled', 'estimate', 'generate']) if (typeof p[k] !== 'function') throw new Error(`provider.${k} must be a function`);
  if (!p.library?.license) throw new Error('provider.library.license is required');
  if (providers.some((x) => x.id === p.id)) throw new Error(`provider ${p.id} is already registered`);
  providers.push(p);
  return p;
}

/** Providers the owner switched on: ANIM_PROVIDERS is a comma-separated list of ids. */
export const optedIn = (id) => (process.env.ANIM_PROVIDERS ?? '').split(',').map((s) => s.trim()).includes(id);

registerProvider(kimodo);
