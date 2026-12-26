// Running a script without a browser: static checks, and the headless test (script-test-worker.js)
// in a worker thread with a memory cap and a hard time limit.

import { Worker } from 'node:worker_threads';
import vm from 'node:vm';

const HARD_TIMEOUT_MS = 12_000;

// Names a script cannot use, and what to use instead.
const FORBIDDEN = [
  [/\b(window|document|globalThis|self)\b/, 'There is no window, document or global object in a script: use the API (entity, world, players, ui, fx, sound...).'],
  [/\b(fetch|XMLHttpRequest|WebSocket|importScripts)\b/, 'Scripts have no network access.'],
  [/\b(localStorage|sessionStorage|indexedDB)\b/, 'Scripts have no storage: keep data in vars, player.vars or entity.state (replicated and saved).'],
  [/\b(setTimeout|setInterval|requestAnimationFrame)\s*\(/, 'There are no browser timers: use after(seconds, fn), every(seconds, fn), await wait(seconds) or onTick(dt => ...).'],
  [/\b(import|require)\s*\(|^\s*(import|export)\s/m, 'Scripts cannot import or export: everything is in scope already.'],
  [/\bTHREE\b|\bRAPIER\b/, 'three.js and Rapier are not exposed: use entity.position / setRotation / physics() and the vec helpers.'],
  [/\bwhile\s*\(\s*true\s*\)(?![\s\S]*\bawait\b)/, 'while(true) without an await never returns: a script must finish each handler quickly. Use onTick or every().'],
];

/** Syntax and API-usage problems of a script source: [text]. Empty when it looks fine. */
export function staticCheck(source) {
  const problems = [];
  try {
    new vm.Script(`(async function(){"use strict";\n${source}\n})`, { filename: 'script' });
  } catch (err) {
    const line = /script:(\d+)/.exec(String(err.stack ?? ''))?.[1];
    problems.push(`Syntax error${line ? ` on line ${Math.max(1, line - 1)}` : ''}: ${err.message}`);
    return problems;
  }
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '').replace(/(['"`])(?:\\.|(?!\1)[^\\])*\1/g, '""');
  for (const [re, text] of FORBIDDEN) if (re.test(code)) problems.push(text);
  if (!/\bon[A-Z]\w*\s*\(|\bevery\s*\(|\bafter\s*\(|\bon\s*\(/.test(code)) problems.push('Note: the script registers no handler (onTick, onUse, onTouch, onEnterZone, on, every, after...), so it only runs once when it starts.');
  return problems;
}

/**
 * Runs scripts in the fake world. cfg: { scripts: { name: source }, instances: [{ key, script, entity, params }],
 * entities: [...], entity (default target of "use"), seconds, steps, player, water_level }.
 * Resolves to the result object of script-test-worker.js, or { errors: [text] } when the run died.
 */
export function runScriptTest(cfg) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      worker.terminate();
      resolve(r);
    };
    const worker = new Worker(new URL('./script-test-worker.js', import.meta.url), {
      workerData: cfg,
      resourceLimits: { maxOldGenerationSizeMb: 96, maxYoungGenerationSizeMb: 16, stackSizeMb: 2 },
      env: {},
    });
    const timer = setTimeout(() => finish({ errors: ['The test did not finish in time (a script blocks, or the test is too long).'] }), HARD_TIMEOUT_MS);
    worker.on('message', (m) => finish(m.ok ? m.result : { errors: [`The test harness failed: ${m.error}`] }));
    worker.on('error', (err) => finish({ errors: [`The test stopped: ${err.message} (out of memory, or a crash in the script).`] }));
    worker.on('exit', () => finish({ errors: ['The test stopped unexpectedly.'] }));
  });
}

/** A test result as compact text for the assistant. */
export function describeTest(r) {
  const lines = [];
  lines.push(r.errors?.length ? `ERRORS (${r.errors.length}):\n${r.errors.map((e) => `- ${e}`).join('\n')}` : 'No errors.');
  if (r.suspended && Object.keys(r.suspended).length) lines.push(`Stopped by the sandbox: ${JSON.stringify(r.suspended)}`);
  if (r.seconds !== undefined) lines.push(`Simulated ${r.seconds} s; script CPU ${r.cpu.avg_ms} ms per frame on average, ${r.cpu.max_ms} ms at most.`);
  if (r.events && Object.keys(r.events).length) lines.push(`Handlers that ran (times): ${JSON.stringify(r.events)}`);
  if (r.notes?.length) lines.push(`What happened: ${r.notes.slice(0, 12).join('; ')}`);
  if (r.entities && Object.keys(r.entities).length) lines.push(`Entities: ${JSON.stringify(r.entities)}`);
  if (r.players && Object.keys(r.players).length) lines.push(`Players: ${JSON.stringify(r.players)}`);
  const v = r.vars ?? {};
  if (Object.keys(v.g ?? {}).length || Object.keys(v.p ?? {}).length || Object.keys(v.e ?? {}).length) lines.push(`Variables written: ${JSON.stringify(v)}`);
  if (r.ui && Object.keys(r.ui).length) lines.push(`On screen: ${JSON.stringify(r.ui)}`);
  if (r.effects && Object.keys(r.effects).length) lines.push(`Effects and calls (times): ${JSON.stringify(r.effects)}`);
  if (r.logs?.length) lines.push(`log():\n${r.logs.map((l) => `- ${l}`).join('\n')}`);
  return lines.join('\n').slice(0, 6000);
}
