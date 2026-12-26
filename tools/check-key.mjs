// Checks the Anthropic API key the world server will use, without printing it.
// Run from the world folder:  npm run check:key
// (same as: node --env-file-if-exists=.env tools/check-key.mjs)
import Anthropic from '@anthropic-ai/sdk';

const key = process.env.ANTHROPIC_API_KEY;
if (!key) {
  console.log('No ANTHROPIC_API_KEY found in .env (or the environment).');
  console.log('Open .env in the world folder and add a line:  ANTHROPIC_API_KEY=sk-ant-...');
  process.exit(1);
}
const problems = [];
if (!key.startsWith('sk-ant-')) problems.push('it does not start with "sk-ant-"');
if (/\s/.test(key)) problems.push('it contains spaces or line breaks');
if (/["']/.test(key)) problems.push('it contains quote marks (write it without quotes)');
if (key.length < 90) problems.push(`it is only ${key.length} characters long (a full key is about 100+)`);
console.log(`Key found: ${key.length} characters${problems.length ? '' : ', looks well formed'}.`);
for (const p of problems) console.log(`  Problem: ${p}.`);

try {
  await new Anthropic().models.list({ limit: 1 });
  console.log('The API accepted the key. Restart the server (Ctrl+C, then npm start) and it will work.');
} catch (err) {
  const msg = String(err?.message ?? err).replace(/sk-ant-[A-Za-z0-9_-]+/g, '[key]');
  if (err?.status === 401) console.log('The API refused the key (401): it is wrong, incomplete or revoked. Make a new one at https://platform.claude.com/keys/api-keys');
  else if (err?.status === 403) console.log('The key is valid but not allowed here (403): check the Console organization and workspace.');
  else console.log(`Could not check the key: ${msg.slice(0, 200)}`);
  process.exit(1);
}
