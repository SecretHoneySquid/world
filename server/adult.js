// Adult content is dev-only for now: mature worlds (world.mature), the mature face presets
// ("pleasure", "ahegao"), adult catalog models (server/catalog/adult.json, data/packs/private-adult)
// and sexual generated motions exist only on a server started with WORLD_DEV_ADULT=1 in its
// environment (README, "Adult content"; npm run start:dev sets it). With it, mature content is on in
// every world unless its creator switched it off (world.js). Off by default: without it the server
// behaves as if every world had mature content off, and keeps a world's saved setting as it is (world.js):
//   - world.mature reads false; set_world_access and the character editor's switch refuse it, and
//     the assistant's tool schema, guides and world summary leave it out (scripts.js, tools.js);
//   - the mature presets are left out of the face data clients get, refused everywhere, and a
//     character that kept one shows a neutral face (characters.js, world.js forClients);
//   - adult models are not searched, listed or placed, and their files answer 404 (curated.js
//     adultAssetPath, index.js);
//   - generated animations refuse sexual prompts in every world (anim-generated.js).
// Decided once at startup, so the assistant's tools and prompt stay byte-identical from request to
// request (prompt caching).

export const DEV_ADULT = process.env.WORLD_DEV_ADULT === '1';
