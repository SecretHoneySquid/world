// npm run start:dev — the server with the dev-only features on: adult content (WORLD_DEV_ADULT=1,
// see server/adult.js and README "Adult content"). Set here before the server's modules load, since
// adult.js reads it once at startup. Plain `npm start` stays without it.
process.env.WORLD_DEV_ADULT = '1';
console.log('[dev] dev mode: adult content enabled (WORLD_DEV_ADULT=1)');
await import('./index.js');
