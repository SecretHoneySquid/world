// The in-world assistant: turns a spoken/typed request into world ops.
//
// One Builder per session. Requests are queued and run one at a time. Each
// request is a streamed Claude turn (plus follow-up turns while Claude keeps
// calling tools). A tool call is applied to the world as soon as it is
// complete in the stream, so players watch the scene assemble piece by piece.

import Anthropic from '@anthropic-ai/sdk';
import Ajv from 'ajv';
import { TOOLS, API_TOOLS, SYSTEM_PROMPT, GUIDES } from './tools.js';
import { searchAssets, assetInfo, MAX_MODEL_MB, sketchfabConnected, modelClips } from './assets.js';
import { cityProps, PROPS_VERSION, isAdultAsset, adultInput, adultAssetIn } from './curated.js';
import { autoInteract, describeInteract } from './interact.js';
import { applyRulesTool } from './rules.js';
import { isScriptTool, canEdit, isCreator } from './scripts.js';
import { autoTool, describeEquip, giveItem, setGame } from './equip.js';
import { checkCharacter, mergeCharacter, describeCharacter } from './characters.js';
import { getProfile, waitForProfile, describeProfile, sizeWarning, ALIVE } from './profiles.js';
import { findAnimationsTool, findAnims, createAnim, animSummary, editAnimTool } from './anims.js';
import { generateAnimation } from './anim-generated.js';
import { measureAsset, assetDims, entityDims, entityDimsAsync, footprint, overlapsOf, placeWarnings, heightWarning, describeFootprint, describeOverlaps, footprintFields, areaLayout, placeRelative, arrangePoses, kindOf } from './geometry.js';
import { look, LOOK } from './look.js';
import { MAX_SCAN_MB, MAX_SCANS, SCAN_NOTE, scanMeta } from './scans.js';

import { zoneOf, spotsIn, areaAround, ROADWAY } from './zones.js';
import { zoneMatches } from '../public/js/zones.js';

// Rough classification of what an object is, for placement sanity checks.
const VEHICLE = /\b(cars?|trucks?|bus|buses|vans?|vehicles?|taxi|tanks?|bikes?|bicycles?|motorbikes?|motorcycles?|scooters?|tram|tractor|jeep|suv|sedan|hatchback|limo|ambulance|firetruck|forklift|roadblock|traffic cone|barrier)\b/i;
const AQUATIC = /\b(fish|boats?|ships?|ducks?|buoys?|swans?|kayaks?|canoes?|yachts?|whales?|sharks?|dolphins?|lily|lilypads?|rafts?|jellyfish|turtles?|frogs?|dock|pier|jetty)\b/i;

const MODEL = process.env.WORLD_MODEL || 'claude-opus-5-5';
// Effort follows the request (requestPlan): low for quick edits, medium for ordinary builds, high
// for a starting world or a big multi-part build. WORLD_EFFORT=low|medium|high|xhigh|max pins one
// level for every request instead.
const EFFORT_OVERRIDE = process.env.WORLD_EFFORT || null;
// The top-level effort, the same on every request: changing it would invalidate the prompt cache.
// A request's own level goes in a per-message effort change after its user turn instead.
const BASE_EFFORT = EFFORT_OVERRIDE ?? 'medium';
const EFFORT_BETA = 'mid-conversation-output-config-2026-07-01';
let perMessageEffort = !EFFORT_OVERRIDE; // switched off for good if the API refuses it
// WORLD_FAST=1: fast mode (about 2.5x the output speed at twice the token price). Off by default.
const FAST = process.env.WORLD_FAST === '1';
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
const MAX_TOKENS = 32000;
const MAX_ITERATIONS = 8;
const MAX_HISTORY_MESSAGES = 80;
const MAX_CONTEXT_TOKENS = 400_000;
const MAX_TOTAL_INSTANCES = 8000;
const MAX_LIGHTS = 16;
const MAX_SCATTER_TRIANGLES = 3_000_000;
const MAX_CITY_BLOCKS = 196;
const PROFILE_WAIT_MS = 5000; // create_object waits this long for a browser to measure a new model
// List prices in dollars per million tokens (input, 5-minute cache write, cache read, output), for the metrics line.
const PRICES = { 'claude-opus-5-5': { in: 4, write: 5, read: 0.2, out: 20 } };
const MAX_ARRANGE = 60; // copies one arrange call may place

// The fixed prefix of every request: the tools, then the system prompt with a cache breakpoint at
// its end, so every session and every conversation reads the same cached entry.
const SYSTEM = [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }];

const ajv = new Ajv({ removeAdditional: true, useDefaults: true, strict: false, allErrors: false });
const validate = Object.fromEntries(TOOLS.map((t) => [t.name, ajv.compile(t.input_schema)]));
const CREATE_TOOL = { terrain: 'create_terrain', water: 'create_water', scatter: 'scatter', object: 'create_object', city: 'create_city' };

let client = null;
function getClient() {
  // Resolves ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN or an `ant auth login` profile.
  client ??= new Anthropic();
  return client;
}

class BuildError extends Error {}

export class Builder {
  constructor(session) {
    this.session = session;
    this.messages = []; // Anthropic.Beta.BetaMessageParam[], append-only within a conversation
    this.lastContextTokens = 0;
    this.queue = [];
    this.running = false;
    this.stream = null;
    this.stopped = false;
    this.effort = BASE_EFFORT; // the effort level the conversation is at (per-message changes)
    this.interior = false; // the last build was an interior: edits keep that scope
  }

  enqueue(request) {
    this.queue.push(request);
    if (this.running) {
      this.session.system(`Queued ${request.player.name}'s request (${this.queue.length} waiting).`);
    }
    this.#pump();
  }

  stop() {
    this.queue.length = 0;
    if (this.stream) {
      this.stopped = true;
      this.stream.abort();
    }
  }

  async #pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.queue.length) await this.#handle(this.queue.shift());
    } finally {
      this.running = false;
      this.session.status('idle');
    }
  }

  async #handle(req) {
    // Start a fresh conversation when the old one gets long. The world summary
    // in every user turn carries everything the assistant needs to continue.
    if (this.messages.length > MAX_HISTORY_MESSAGES || this.lastContextTokens > MAX_CONTEXT_TOKENS) {
      this.messages = [];
      this.effort = BASE_EFFORT;
    }
    req.plan = requestPlan(req.text, this.session.world);
    // An edit keeps the scope of what it edits ("add a chair" in a bedroom is still an interior).
    if (req.plan.effort !== 'low') this.interior = req.plan.interior;
    req.plan.interior ||= !!this.interior;
    req.startLength = this.messages.length;
    const startEffort = this.effort;
    // The world summary gives every object its size: models measured once from their files (cheap).
    const unmeasured = [...new Set([...this.session.world.entities.values()].map((e) => e.asset).filter((a) => typeof a === 'string' && !assetDims(a)))];
    await Promise.all(unmeasured.slice(0, 200).map((a) => measureAsset(a).catch(() => null)));
    this.messages.push({ role: 'user', content: this.#userContent(req) });
    // This request's effort: a per-message effort change right after its turn. It stays in the
    // history like any message, so the cached prefix (tools, system, earlier turns) never changes.
    if (perMessageEffort && req.plan.effort !== this.effort) {
      this.messages.push({ role: 'system', content: [], output_config: { effort: req.plan.effort } });
      this.effort = req.plan.effort;
    }
    this.stopped = false;
    this.session.status('thinking', req.player);
    const texts = [];
    req.steps = 0; // tool calls started, for the status line
    req.early = null; // the opening sentence, spoken as soon as the first tool call starts
    req.touched = new Set(); // ids this request created or changed: what look frames by default
    req.looks = 0;
    // Timing and token use of this request, logged when it ends (see #logMetrics).
    req.metrics = { t0: performance.now(), effort: EFFORT_OVERRIDE ?? req.plan.effort, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, firstToken: null, firstText: null, firstChange: null, tools: 0, looks: 0, lookTokens: 0 };

    try {
      // (each look costs a turn, so a request that looked gets up to two more: room to fix and to say so)
      for (let i = 0; i < MAX_ITERATIONS + Math.min(2, req.looks); i++) {
        const { message, toolResults } = await this.#streamTurn(req);
        texts.push(textOf(message));

        if (message.stop_reason === 'refusal') throw new BuildError("I can't build that one.");
        if (message.stop_reason === 'max_tokens') throw new BuildError('That build was too big for one go. Try asking for it in parts.');

        this.messages.push({ role: 'assistant', content: message.content });
        if (message.stop_reason !== 'tool_use' || toolResults.length === 0) break;
        this.messages.push({ role: 'user', content: toolResults });
        this.session.status('thinking', req.player, `${req.steps} step${req.steps === 1 ? '' : 's'} done`);
      }
      // The closing words are the last response's text; notes written between steps are not said
      // again, and the opening sentence was already spoken.
      const tidy = (x) => x.replace(/\s+/g, ' ').trim();
      let spoken = tidy(texts.at(-1) ?? '');
      if (!spoken) spoken = tidy(texts.join(' '));
      if (req.early && spoken.startsWith(req.early)) spoken = spoken.slice(req.early.length).trim();
      this.session.assistantDone(req, spoken || 'Done.');
    } catch (err) {
      // Roll back the unfinished exchange; the world keeps whatever was built.
      this.messages.length = req.startLength;
      this.effort = startEffort;
      this.session.assistantDone(req, describeError(err, this.stopped), true);
    } finally {
      this.stream = null;
      this.#logMetrics(req);
    }
  }

  /** One line per request: where the time went and what it cost in tokens. */
  #logMetrics(req) {
    const m = req.metrics;
    if (!m) return;
    const s = (t) => (t == null ? '-' : `${(t / 1000).toFixed(1)}s`);
    const total = m.input + m.cacheRead + m.cacheWrite;
    // Dollars at the list price per million tokens (FAST doubles it), when the model's price is known.
    const p = PRICES[MODEL];
    const usd = p ? ((m.input * p.in + m.cacheWrite * p.write + m.cacheRead * p.read + m.output * p.out) / 1e6) * (FAST ? 2 : 1) : null;
    console.log(
      `[builder] ${req.rid} "${req.text.slice(0, 40)}" effort ${m.effort}${req.plan.interior ? ', interior' : ''}${FAST ? ', fast' : ''}: first token ${s(m.firstToken)}, first text ${s(m.firstText)}, first change ${s(m.firstChange)}, done ${s(performance.now() - m.t0)}; ` +
        `${m.calls} calls, ${m.tools} tools${m.looks ? `, ${m.looks} looks (~${m.lookTokens} image tokens)` : ''}; tokens in ${total} (cache read ${m.cacheRead}, write ${m.cacheWrite}, uncached ${m.input}${total ? `; ${Math.round((100 * m.cacheRead) / total)}% from cache` : ''}), out ${m.output}${usd !== null ? `; about $${usd.toFixed(3)}` : ''}`,
    );
  }

  /** The request body. Everything ahead of the messages is the same on every request (cached). */
  #params(req) {
    return {
      model: MODEL,
      max_tokens: MAX_TOKENS,
      betas: perMessageEffort ? [FALLBACK_BETA, EFFORT_BETA] : [FALLBACK_BETA],
      fallbacks: 'default',
      output_config: { effort: perMessageEffort ? BASE_EFFORT : (EFFORT_OVERRIDE ?? req.plan.effort) },
      ...(FAST ? { speed: 'fast' } : {}),
      cache_control: { type: 'ephemeral' }, // the growing conversation; SYSTEM has its own breakpoint
      system: SYSTEM,
      tools: API_TOOLS,
      messages: this.messages,
    };
  }

  /** One streamed request. Retries the same request on unparseable tool JSON or a dropped connection. */
  async #streamTurn(req) {
    for (let attempt = 0; ; attempt++) {
      const results = new Map();
      let pending = null;
      const flush = () => {
        if (!pending) return;
        const block = pending;
        pending = null;
        if (!results.has(block.id)) results.set(block.id, this.#execute(block, req));
      };

      const revision = this.session.world.revision;
      const stream = getClient().beta.messages.stream(this.#params(req));
      this.stream = stream;
      const m = req.metrics;
      const callStart = performance.now();
      let callFirst = null;
      let said = ''; // text of this response so far
      // The status line names the step being written ("placing Bed · step 3"), at most 4 times a second.
      let writing = null;
      let label = null;
      let shown = null;
      let timer = null;
      const show = (text) => {
        label = text;
        if (timer || label === shown) return;
        shown = label;
        this.session.status('building', req.player, label);
        timer = setTimeout(() => {
          timer = null;
          if (label !== shown) show(label);
        }, 250);
      };

      // A finished tool_use block is held until the next block starts (or the
      // message ends cleanly), so an input cut off by max_tokens is never applied.
      stream.on('contentBlock', (block) => {
        if (block.type === 'tool_use') pending = block;
      });
      stream.on('streamEvent', (event) => {
        if (callFirst === null && event.type !== 'message_start') {
          callFirst = performance.now() - callStart;
          m.firstToken ??= performance.now() - m.t0;
        }
        if (event.type === 'content_block_start') {
          flush();
          writing = event.content_block.type === 'tool_use' ? event.content_block.name : null;
          if (writing) {
            // The opening sentence ("On it: ...") is spoken now, not after the whole build.
            const early = said.replace(/\s+/g, ' ').trim();
            if (req.early === null && early) {
              req.early = early;
              this.session.assistantInterim(req, early);
            }
            req.steps++;
            show(stepLabel(writing, {}, req.steps));
          }
        } else if (event.type === 'message_delta') {
          const reason = event.delta.stop_reason;
          if (reason === 'tool_use' || reason === 'end_turn') flush();
        }
      });
      stream.on('inputJson', (_, snapshot) => {
        if (writing) show(stepLabel(writing, snapshot, req.steps));
      });
      stream.on('text', (delta) => {
        m.firstText ??= performance.now() - m.t0;
        said += delta;
        this.session.assistantDelta(req, delta);
      });

      try {
        const message = await stream.finalMessage().finally(() => clearTimeout(timer));
        if (message.stop_reason === 'tool_use' || message.stop_reason === 'end_turn') flush();
        const u = message.usage;
        this.lastContextTokens = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        m.calls++;
        m.input += u.input_tokens ?? 0;
        m.output += u.output_tokens ?? 0;
        m.cacheRead += u.cache_read_input_tokens ?? 0;
        m.cacheWrite += u.cache_creation_input_tokens ?? 0;
        const tools = message.content.filter((b) => b.type === 'tool_use').map((b) => b.name);
        console.log(
          `[builder]   call ${m.calls}: first token ${((callFirst ?? 0) / 1000).toFixed(1)}s, ${((performance.now() - callStart) / 1000).toFixed(1)}s; ` +
            `in ${u.input_tokens} + cache read ${u.cache_read_input_tokens ?? 0} + write ${u.cache_creation_input_tokens ?? 0}, out ${u.output_tokens}${u.speed ? `, speed ${u.speed}` : ''}; ${message.stop_reason}${tools.length ? `: ${tools.join(', ')}` : ''}`,
        );
        // Every tool_use needs exactly one result, in one user message.
        const toolResults = await Promise.all(
          message.content
            .filter((b) => b.type === 'tool_use')
            .map((b) => results.get(b.id) ?? errorResult(b.id, 'Not executed: the response ended before this call completed.')),
        );
        // After a step that changed the world, the last result says what the world now costs to draw.
        if (toolResults.length && this.session.world.revision !== revision) {
          const last = toolResults.at(-1);
          const cost = this.session.world.cost({ interior: req.plan.interior });
          // (a look's result is a list of blocks: the cost goes in a text block of its own)
          toolResults[toolResults.length - 1] = { ...last, content: Array.isArray(last.content) ? [...last.content, { type: 'text', text: cost }] : `${last.content}\n${cost}` };
        }
        return { message, toolResults };
      } catch (err) {
        if (perMessageEffort && err instanceof Anthropic.BadRequestError && /output_config|system/i.test(err.message)) {
          // This account or model does not take per-message effort: drop those messages and set
          // effort on the request itself from now on.
          console.warn('[builder] per-message effort refused, using top-level effort from now on:', err.message);
          perMessageEffort = false;
          const before = this.messages.slice(0, req.startLength).filter((x) => x.role === 'system').length;
          this.messages = this.messages.filter((x) => x.role !== 'system');
          req.startLength -= before;
          continue;
        }
        const retryable = !(err instanceof Anthropic.APIError) && !(err instanceof Anthropic.CredentialsError) && !this.stopped;
        if (!retryable || attempt >= 2) throw err;
        console.warn('[builder] tool input unparseable or connection dropped; re-issuing the turn:', err.message);
      }
    }
  }

  #userContent(req) {
    const p = req.player;
    const aim = req.aim ? `\nThe speaker is aiming at the point ${fmt(req.aim)}.` : '';
    // Errors scripts threw on the players' machines since the last turn come back by themselves.
    const fresh = this.session.scripts?.takeFresh() ?? [];
    const errors = fresh.length ? `\n<script_errors>\nScripts reported these errors while running (fix them with write_script unless the request says otherwise):\n${fresh.map((e) => `- ${e}`).join('\n')}\n</script_errors>` : '';
    return [
      { type: 'text', text: `<world>\n${this.session.world.summary({ near: p.p, interior: req.plan.interior })}\n</world>${errors}` },
      {
        type: 'text',
        text: `<speaker name="${p.name}">\nPosition ${fmt(p.p)}, facing ${compass(p.yaw)} (${Math.round(heading(p.yaw))} degrees), looking ${p.pitch > 0.25 ? 'up' : p.pitch < -0.25 ? 'down' : 'ahead'}.${aim}\n</speaker>\n\n${req.text}`,
      },
    ];
  }

  /** Validates and applies one tool call; resolves to its tool_result block. */
  async #execute(block, req) {
    const before = this.session.world.revision;
    const t0 = performance.now();
    const r = await runTool(this.session, block.name, block.input, req.player, req);
    const m = req.metrics;
    m.tools++;
    if (m.firstChange == null && this.session.world.revision !== before) m.firstChange = performance.now() - m.t0;
    const took = performance.now() - t0;
    if (took > 2000) console.log(`[builder]   slow tool ${block.name}: ${(took / 1000).toFixed(1)}s`);
    return r.is_error ? errorResult(block.id, r.content) : { type: 'tool_result', tool_use_id: block.id, content: r.content };
  }
}

/**
 * Validates and applies one tool call against a session's world.
 * Used by the assistant and by the local build endpoint. Resolves to { content, is_error }.
 * req: the assistant's request, when it comes from one (a long step tells its speaker it is busy).
 */
export async function runTool(session, name, rawInput, player, req = null) {
  const input = structuredClone(rawInput ?? {}); // never mutate the block that goes back into history
  const check = validate[name];
  if (!check) return { content: `Unknown tool ${name}.`, is_error: true };
  if (!check(input)) return { content: `Invalid input: ${ajv.errorsText(check.errors)}`, is_error: true };
  if (adultInput(input)) return { content: 'That model is not available on this server.', is_error: true }; // without WORLD_DEV_ADULT=1 (adult.js)
  try {
    return { content: await applyTool(session, name, input, player, req) };
  } catch (err) {
    if (err instanceof BuildError) return { content: err.message, is_error: true };
    throw err;
  }
}

async function applyTool(session, name, input, player, req = null) {
  const world = session.world;
  const upsert = async (kind) => {
    const entity = { ...input, kind };
    await checkBudgets(world, entity);
    session.applyOp({ kind: 'upsert', entity });
    return `ok: ${world.entities.size} entities in the world`;
  };

  switch (name) {
    case 'set_environment':
      session.applyOp({ kind: 'env', env: input });
      return 'ok';
    case 'create_terrain':
      return upsert('terrain');
    case 'create_water':
      return upsert('water');
    case 'create_city': // its props / prop_overrides / overrides may name models: same adult rule as create_object
      if (adultAssetIn(input) && !world.mature) throw new BuildError('That model is adult content: it is only available in worlds where the creator has switched mature content on.');
      if (sketchfabConnected() && (input.look ?? 'realistic') === 'realistic') {
        input.props = { ...cityProps(input.seed ?? 7), ...(input.props ?? {}) };
        input.props_version = PROPS_VERSION; // has the full street life; upgradeCity leaves it alone
      } else delete input.props_version;
      return upsert('city');
    case 'scatter':
      if (!input.prefab && !input.asset) throw new BuildError('Give prefab or asset.');
      if (input.asset && isAdultAsset(input.asset) && !world.mature) throw new BuildError('That model is adult content: it is only available in worlds where the creator has switched mature content on.');
      await packHeight(input);
      return upsert('scatter');
    case 'create_object':
      return (await createObject(session, input, player, req)).text;
    case 'arrange':
      return arrange(session, input, player, req);
    case 'look':
      try {
        return await look(session, input, player, req);
      } catch (err) {
        throw new BuildError(err.message);
      }
    case 'find_assets': {
      const limit = input.limit ?? 8;
      const found = await searchAssets(input.query, { source: input.source ?? 'all', limit, animated: input.animated ?? false, adult: !!world.mature });
      // Sizes: Poly Haven's catalog and models already downloaded here (no downloads for a search).
      await Promise.all(found.slice(0, limit + 6).filter((r) => r.asset).map((r) => measureAsset(r.asset).catch(() => null)));
      return found.length ? JSON.stringify(compactAssets(found, limit, input.query)) : 'No matches. Try other or simpler keywords, or build it from parts.';
    }
    case 'read_guide':
      return GUIDES[input.topic];
    case 'find_animations': {
      const text = await findAnimationsTool({ query: input.query, kind: input.kind ?? null, limit: input.limit ?? 8 });
      if (!input.show_keyframes) return text;
      // (procedural clips: their keyframes; edits of a clip, e.g. from the animation editor: the edit)
      const defs = findAnims(input.query, { limit: input.limit ?? 8, kind: input.kind ?? null }).filter((e) => e.proc || e.edit).slice(0, 3).map((e) => ({ id: e.id, ...(e.proc ?? e.edit) }));
      return defs.length ? `${text}\nKeyframes: ${JSON.stringify(defs)}` : text;
    }
    case 'edit_animation': {
      let made;
      try {
        made = await editAnimTool(input);
      } catch (err) {
        throw new BuildError(`Animation not saved: ${err.message}`);
      }
      return `Saved ${JSON.stringify(animSummary(made))}; ${input.from} is unchanged. Play it with clip: "${made.id}" (update_entity / create_object).`;
    }
    case 'create_animation': {
      let made;
      try {
        made = await createAnim(input);
      } catch (err) {
        throw new BuildError(`Animation not saved: ${err.message}`);
      }
      return `Saved ${JSON.stringify(animSummary(made))}. Play it with clip: "${made.id}" on a character or humanoid model (update_entity / create_object). It is a hand-made approximation: say so. To improve it, call create_animation again with the same name (it gets a new id) and set that id.`;
    }
    case 'generate_animation': {
      // Text-to-motion on this server's GPU (anim-generated.js); the speaker hears how long it takes.
      if (!isCreator(session, player)) throw new BuildError('Only the creator of this world can generate animations.');
      let made;
      try {
        made = await generateAnimation(input, {
          mature: !!world.mature,
          onStart: (seconds) => {
            const text = `Generating that ${/danc|twerk|groov/i.test(`${input.prompt} ${input.name ?? ''}`) ? 'dance' : 'animation'}, about ${seconds} seconds…`;
            if (req) session.assistantInterim(req, text);
            else session.system(text);
            session.status('building', player ?? req?.player ?? null, `generating ${input.name ?? 'a motion'} · about ${seconds} s`);
          },
        });
      } catch (err) {
        throw new BuildError(`Animation not generated: ${err.message}${err.code === 'not_ready' ? ' Write it with create_animation instead (say it is a hand-made approximation) and do not call generate_animation again in this conversation.' : ''}`);
      }
      const r = made.report;
      const notes = [r.loop ? (r.loop.blended ? `loops (its end eases into its start over ${r.loop.seam_degrees} degrees of difference)` : `loops seamlessly (the best repeating ${(r.loop.to - r.loop.from).toFixed(1)} s of the take)`) : 'plays once', r.travel_removed ? 'its travel was taken out (the game moves characters)' : null].filter(Boolean);
      return `Generated ${JSON.stringify(animSummary(made.entry))} in ${Math.round(made.timing.wall)} s; it ${notes.join(', ')}. Play it with clip: "${made.entry.id}" on a character or humanoid model (update_entity / create_object, behavior {"type":"none"} for a motion on the spot). It is generated motion: if the speaker says it looks wrong, generate again with a more specific sentence.`;
    }
    case 'find_spots': {
      const spots = spotsIn(world, { zone: input.zone, near: input.near, radius: input.radius ?? 60, count: input.count ?? 10, spacing: input.spacing ?? 3, seed: input.seed ?? 1 });
      return spots.length
        ? JSON.stringify(spots)
        : `No ${input.zone} within ${input.radius ?? 60} m of [${input.near.join(', ')}]. Try a larger radius, or describe_area to see what is there.`;
    }
    case 'describe_area':
      await measureWorld(world);
      return JSON.stringify({ ...areaAround(world, input.center, input.radius), ...areaLayout(world, input.center, input.radius) });
    case 'set_player_abilities': {
      // A world setting kept with the environment, so it is saved, broadcast and in the summary.
      const { reset, ...set } = input;
      const next = { ...(reset ? {} : world.env.player_abilities ?? {}), ...set };
      session.applyOp({ kind: 'env', env: { player_abilities: Object.keys(next).length ? next : null, transition_seconds: 0 } });
      return `ok. Players now: ${JSON.stringify(world.env.player_abilities ?? 'normal movement')}. Keys: jetpack = hold Space; free flight = hold Space in the air, then Space up and C down.`;
    }
    case 'set_profile':
      session.applyOp({ kind: 'profile', profile: input });
      return 'ok';
    case 'update_entity': {
      const existing = world.entities.get(input.id);
      if (!existing) throw new BuildError(`No entity with id ${input.id}.`);
      const { kind, ...fields } = existing;
      input.set ??= {};
      // place belongs beside set, not in it (it is not a field of the entity).
      if (input.set.place) (input.place ??= input.set.place), delete input.set.place;
      if (adultAssetIn(input.set) && !world.mature) throw new BuildError('That model is adult content: it is only available in worlds where the creator has switched mature content on.'); // as create_object and scatter
      const set = { ...input.set };
      // Characters: modifiers merge with the current ones; a model swap ends the character.
      if (kind === 'object' && set.character) set.character = mergeCharacter(fields.character, set.character);
      const merged = structuredClone({ ...fields, ...set, id: input.id });
      if (kind === 'object' && !set.character && (set.asset || set.prefab || set.parts)) delete merged.character;
      // A few parts changed by index ("make the walls blue"), the rest kept as they are.
      if (input.part_changes && Object.keys(input.part_changes).length) {
        if (!Array.isArray(merged.parts)) throw new BuildError(`${input.id} is not built from parts; use set.`);
        for (const [key, change] of Object.entries(input.part_changes)) {
          const i = Number(key);
          if (!Number.isInteger(i) || i < 0 || i >= merged.parts.length) throw new BuildError(`part_changes: ${input.id} has parts 0 to ${merged.parts.length - 1}, not ${key}.`);
          merged.parts[i] = { ...merged.parts[i], ...structuredClone(change) };
        }
      }
      // Moved next to, onto or against another object: the position comes from the footprints.
      let placeNote = '';
      if (input.place) {
        if (kind !== 'object') throw new BuildError('place works for objects only.');
        placeNote = await applyPlace(world, merged, { ...input.place, face: input.place.face ?? set.rotation_y }, input.id); // a rotation_y in set = its face
      }
      const check = validate[CREATE_TOOL[kind]];
      if (!check(merged)) throw new BuildError(`Invalid update: ${ajv.errorsText(check.errors)}`);
      if (kind === 'object') checkScan(merged);
      let entity = { ...merged, kind };
      // An expression kept from before that the new age (or the world setting) no longer allows is taken off.
      const notes = [];
      if (kind === 'object' && entity.character) prepareCharacter(entity, { mature: !!world.mature, dropRefused: input.set.character?.expression === undefined || JSON.stringify(input.set.character.expression) === JSON.stringify(fields.character?.expression), notes });
      if (kind === 'object') prepareBehavior(entity, session, player, existing);
      if (kind === 'object' && entity.asset) entity.tags = tagsOf(await assetInfo(entity.asset).catch(() => null));
      if (kind === 'object' || kind === 'scatter') await packHeight(entity);
      // Keep the old key order: clients compare entities as JSON to move a creature in place.
      entity = Object.assign(Object.fromEntries(Object.keys(existing).filter((k) => k in entity).map((k) => [k, entity[k]])), entity);
      await checkBudgets(world, entity);
      session.applyOp({ kind: 'upsert', entity });
      req?.touched?.add(input.id);
      // Where it stands now, when its place, turn or size changed (for the assistant and the local endpoint).
      const moved = kind === 'object' && (input.place || input.part_changes || GEOMETRY_FIELDS.some((k) => k in set)) && (req || !player);
      const geo = moved ? (await geometryReport(world, world.entities.get(input.id))).text : '';
      const tail = [placeNote, geo].filter(Boolean).join(' ');
      if (kind === 'object' && set.character) return `ok. Now ${describeCharacter(entity.character)}.${notes.length ? ` ${notes.join(' ')}` : ''}${tail ? ` ${tail}` : ''}`;
      const base = kind === 'object' && (input.set.interact || input.set.state) ? `ok. ${describeInteract(entity, world)}`.trim() : 'ok';
      return tail ? `${base}${base.endsWith('.') ? '' : '.'} ${tail}` : base;
    }
    case 'give_item': {
      const r = await giveItem(session, input, player, runTool);
      if (r.error) throw new BuildError(r.error);
      return r.content;
    }
    case 'set_game':
      return setGame(session, input);
    case 'set_destruction': {
      // Destruction on / off, protected things, materials, repair (destruction.js).
      const r = session.destruction.runTool(input);
      if (r.error) throw new BuildError(r.error);
      return r.content;
    }
    case 'set_rules': {
      const r = applyRulesTool(session, input);
      if (r.error) throw new BuildError(r.error);
      return r.text;
    }
    case 'remove_entities': {
      const missing = input.ids.filter((id) => !world.entities.has(id));
      const ids = input.ids.filter((id) => world.entities.has(id));
      if (ids.length) session.applyOp({ kind: 'remove', ids });
      return missing.length ? `removed ${ids.length}; not found: ${missing.join(', ')}` : 'ok';
    }
    case 'clear_world':
      session.applyOp({ kind: 'clear', resetEnv: input.reset_environment ?? true });
      return 'ok: the world is empty';
    case 'get_entities': {
      // Objects also get their footprint (size, extent, facing), the free space beside each side and what they overlap.
      await Promise.all(input.ids.map((id) => world.entities.get(id)?.asset).filter(Boolean).map((a) => measureAsset(a).catch(() => null)));
      return JSON.stringify(input.ids.map((id) => {
        const e = world.entities.get(id);
        if (!e) return { id, missing: true };
        const box = e.kind === 'object' ? footprintFields(world, e, { clear: true }) : null;
        return box ? { ...e, footprint: box } : e;
      }));
    }
    case 'teleport_players':
      session.teleport(input.who === 'everyone' || !player ? null : player.id, input.position, input.look_at);
      return 'ok';
    default:
      if (isScriptTool(name)) {
        if (!canEdit(session, player)) throw new BuildError('Only the creator of this world can write, attach or remove scripts.');
        try {
          return await session.scripts.tool(name, input, player);
        } catch (err) {
          throw new BuildError(err.message);
        }
      }
      throw new BuildError(`Unknown tool ${name}.`);
  }
}

// ---- objects, footprints and layouts ---------------------------------------------------------

// update_entity fields that move, turn or resize an object (its footprint is reported again).
const GEOMETRY_FIELDS = ['position', 'rotation_y', 'scale', 'height', 'asset', 'parts', 'prefab', 'facing_offset', 'align_long', 'character', 'snap_to_ground', 'zone'];

/** Measures the models of a world that are not measured yet (from their files; no downloads). */
async function measureWorld(world) {
  const todo = [...new Set([...world.entities.values()].map((e) => e.asset).filter((a) => typeof a === 'string' && !assetDims(a)))];
  await Promise.all(todo.slice(0, 200).map((a) => measureAsset(a).catch(() => null)));
}

/**
 * create_object, for the tool and for each copy of arrange. Resolves to { text, geo } (geo: the
 * footprint report). quiet: leave out the model's description (arrange describes it once).
 */
async function createObject(session, input, player, req, { quiet = false, skip = [] } = {}) {
  const world = session.world;
  if (!input.asset && !input.prefab && !input.parts?.length && !input.character) throw new BuildError('Give asset, prefab, parts or character.');
  if (!input.position && !input.place) throw new BuildError('Give position, or place (next to, on top of or against another object).');
  if (input.character) prepareCharacter(input, { mature: !!world.mature });
  if (input.asset && isAdultAsset(input.asset) && !world.mature) throw new BuildError('That model is adult content: it is only available in worlds where the creator has switched mature content on.');
  const info = input.asset ? await checkAsset(input.asset, input.height, { scanOk: true }) : null;
  if (input.asset) input.tags = tagsOf(info);
  await packHeight(input, info);
  checkScan(input);
  const scan = isScanAsset(input.asset);
  if (scan && !input.name && info?.name) input.name = info.name; // (focus mode and labels show it by name)
  let placeNote = '';
  if (input.place) {
    placeNote = await applyPlace(world, input, { ...input.place, face: input.place.face ?? input.rotation_y }, input.id); // a rotation_y given = its face
    delete input.place;
  }
  await checkPlacement(world, input);
  prepareBehavior(input, session, player);
  const auto = input.character || scan ? null : autoInteract(input, info); // doors, benches, lamps... get an obvious interaction
  if (auto) input.interact = auto;
  // A small thing named like a weapon or tool becomes a held item (equip.js); it has to be a pickup.
  const autoItem = !!(!scan && !input.tool && (input.tool = autoTool(input, info) ?? undefined));
  if (input.tool && input.interact?.type !== 'none') input.interact = { ...(input.interact?.type === 'pickup' ? input.interact : {}), type: 'pickup' };
  const entity = { ...input, kind: 'object' };
  await checkBudgets(world, entity);
  session.applyOp({ kind: 'upsert', entity });
  req?.touched?.add(input.id);
  const placed = `ok: ${world.entities.size} entities in the world`;
  const said = (input.interact ? ` ${describeInteract(input, world, !!auto)}` : '') + (input.tool || input.health ? ` ${describeEquip(input, autoItem)}` : '');
  const geo = await geometryReport(world, world.entities.get(input.id) ?? entity, { text: [info?.name, ...(info?.tags ?? [])].filter(Boolean).join(' '), skip });
  let text;
  if (input.character) text = `${placed}. Placed ${describeCharacter(input.character)}. It stands, walks and runs by itself from its behavior; clips "talk" and "sit" are there too. Change its body, face or look with update_entity set {"character": {...}}.${said}`;
  else if (!input.asset || quiet) text = `${placed}.${said}`;
  else text = `${placed}. ${await describeAsset(session, input, info)}${said}`;
  return { text: [text, geo.text, placeNote].filter(Boolean).join(' '), geo, desc: text };
}

/**
 * The entity with this id, waiting up to `ms` for it: calls in one message run side by side, so the
 * room or table that a place or arrange refers to may be created by a call a moment earlier.
 */
async function entityWhenReady(world, id, ms = 4000) {
  const t0 = Date.now();
  while (!world.entities.has(id) && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 100));
  return world.entities.get(id) ?? null;
}

/** Resolves a place spec into obj.position and obj.rotation_y (place: see geometry.js placeRelative). Returns a note. */
async function applyPlace(world, obj, place, selfId) {
  if (place.target === selfId) throw new BuildError('place: target must be another object, not the one being placed.');
  const T = await entityWhenReady(world, place.target);
  if (T?.asset) await measureAsset(T.asset, { download: true }).catch(() => null);
  const dims = await entityDimsAsync({ ...obj, kind: 'object', position: obj.position ?? [0, 0, 0] });
  let r;
  try {
    r = placeRelative(world, obj, dims, place);
  } catch (err) {
    throw new BuildError(err.message);
  }
  obj.position = r.position;
  obj.rotation_y = r.rotation_y;
  return r.note ?? '';
}

/**
 * Where an object stands, for its tool result: its footprint, what it overlaps, and sizes or places
 * that make no sense. Resolves to { text, fp, dims, overlaps, warnings }.
 */
async function geometryReport(world, e, { text = '', skip = [] } = {}) {
  if (!e || e.kind !== 'object' || e.template || !e.position) return { text: '', fp: null, dims: null, overlaps: [], warnings: [] };
  const dims = await entityDimsAsync(e);
  const fp = footprint(world, e, dims);
  const overlaps = overlapsOf(world, e, fp, { skip });
  const warnings = placeWarnings(world, e, fp, dims, text);
  // Objects built from parts or prefabs, by their name (models are checked in describeAsset).
  if (!e.asset && !e.character && dims && e.name) {
    const w = sizeWarning([e.name], Math.round(dims.h * 100) / 100) ?? heightWarning([e.name], dims.h);
    if (w) warnings.push(w);
  }
  return { text: [describeFootprint(e, fp, dims), describeOverlaps(overlaps), ...warnings].filter(Boolean).join(' '), fp, dims, overlaps, warnings };
}

/**
 * arrange: copies of one object laid out by their footprints (row, grid, ring, around, fill). Each
 * copy is an ordinary object "<id>_<n>" placed with create_object's checks; arranging the same id
 * again replaces the group (and removes copies beyond the new count).
 */
async function arrange(session, input, player, req) {
  const world = session.world;
  const tmpl = structuredClone(input.object ?? {});
  for (const k of ['id', 'position', 'rotation_y', 'rotation', 'place', 'spawned', 'template', 'scripts']) delete tmpl[k];
  if (!tmpl.asset && !tmpl.prefab && !tmpl.parts?.length && !tmpl.character) throw new BuildError('arrange: object needs asset, prefab, parts or character (the fields create_object takes, for every copy).');
  const probe = { ...structuredClone(tmpl), id: `${input.id}_1`, position: [0, 0, 0] };
  if (!validate.create_object(probe)) throw new BuildError(`arrange object: ${ajv.errorsText(validate.create_object.errors)}`);
  if (adultInput(probe)) throw new BuildError('That model is not available on this server.');
  if (tmpl.asset) {
    if (isAdultAsset(tmpl.asset) && !world.mature) throw new BuildError('That model is adult content: it is only available in worlds where the creator has switched mature content on.');
    await packHeight(tmpl, await checkAsset(tmpl.asset, tmpl.height, { scanOk: true }));
    checkScan(tmpl);
  }
  const T = input.target ? await entityWhenReady(world, input.target) : null;
  if (input.target && !T) throw new BuildError(`arrange: no entity with id ${input.target}.`);
  if (T?.asset) await measureAsset(T.asset, { download: true }).catch(() => null);
  const dims = await entityDimsAsync({ ...tmpl, kind: 'object', position: [0, 0, 0] });
  if (!dims) throw new BuildError('arrange: the size of this model could not be measured; place the copies with create_object instead.');
  let res;
  try {
    res = arrangePoses(world, input, dims, { speaker: player?.p ?? req?.player?.p ?? null });
  } catch (err) {
    throw new BuildError(err.message);
  }
  const poses = res.poses.slice(0, MAX_ARRANGE);
  const notes = [...res.notes];
  if (res.poses.length > poses.length) notes.push(`Only the first ${MAX_ARRANGE} were placed.`);
  const ids = poses.map((_, i) => `${input.id}_${i + 1}`);
  const made = [], refused = [], over = new Map(), warnings = new Set();
  let first = null;
  for (let i = 0; i < poses.length; i++) {
    const copy = { ...structuredClone(tmpl), id: ids[i], position: poses[i].position, rotation_y: poses[i].rotation_y };
    if (!validate.create_object(copy)) {
      refused.push(`${ids[i]}: ${ajv.errorsText(validate.create_object.errors)}`);
      continue;
    }
    try {
      const r = await createObject(session, copy, player, req, { quiet: !!first, skip: ids });
      first ??= r;
      made.push({ id: ids[i], fp: r.geo.fp });
      for (const o of r.geo.overlaps) over.set(o.id, (over.get(o.id) ?? 0) + 1);
      for (const w of r.geo.warnings) warnings.add(w);
    } catch (err) {
      if (!(err instanceof BuildError)) throw err;
      refused.push(`${ids[i]}: ${err.message}`);
    }
  }
  // Fewer than before: the copies beyond the new count go.
  const extra = [...world.entities.keys()].filter((id) => id.startsWith(`${input.id}_`) && /^\d+$/.test(id.slice(input.id.length + 1)) && Number(id.slice(input.id.length + 1)) > poses.length);
  if (extra.length) session.applyOp({ kind: 'remove', ids: extra });
  if (!made.length) throw new BuildError(`arrange placed nothing. ${refused.slice(0, 3).join(' ')} ${notes.join(' ')}`.trim());
  const xs = [], zs = [];
  for (const { fp } of made) {
    if (!fp) continue;
    const c = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([a, b]) => [fp.x + Math.cos(fp.yaw) * a * fp.hw + Math.sin(fp.yaw) * b * fp.hd, fp.z - Math.sin(fp.yaw) * a * fp.hw + Math.cos(fp.yaw) * b * fp.hd]);
    for (const [x, z] of c) xs.push(x), zs.push(z);
  }
  const f1 = (n) => Math.round(n * 10) / 10;
  const span = xs.length ? ` Together they cover x ${f1(Math.min(...xs))} to ${f1(Math.max(...xs))}, z ${f1(Math.min(...zs))} to ${f1(Math.max(...zs))}.` : '';
  const facing = [...new Set(poses.map((p) => p.rotation_y))];
  const out = [
    `Placed ${made.length} (${made.length > 1 ? `${made[0].id} to ${made.at(-1).id}` : made[0].id}), ${input.pattern === 'around' ? `around ${input.target}` : `${input.pattern}${input.target ? ` at ${input.target}` : ''}`}, each ${f1(dims.w)} × ${f1(dims.d)} m and ${f1(dims.h)} m tall${facing.length === 1 ? `, all at rotation_y ${facing[0]}` : ''}.${span}`,
    ...notes,
    first?.desc.replace(/^ok: \d+ entities in the world\.\s*/, '').trim() ?? '',
    over.size ? `Overlaps: ${[...over].map(([id, n]) => `${id} (${n} of them)`).join(', ')}.` : '',
    ...warnings,
    refused.length ? `Not placed: ${refused.slice(0, 4).join(' ')}${refused.length > 4 ? ` and ${refused.length - 4} more` : ''}` : '',
    extra.length ? `Removed ${extra.length} older copies beyond the new count.` : '',
  ];
  return out.filter(Boolean).join(' ');
}

/**
 * What a placed asset can do, for the assistant: from its measured profile (profiles.js) when
 * one is known, or arrives from a player's browser within a few seconds (browsers measure a
 * model when they first load it); otherwise from its animation names, without claiming what
 * names cannot tell ("GltfAnimation 0" may well be a walk).
 */
async function describeAsset(session, input, info) {
  const asset = input.asset;
  if (isScanAsset(asset)) {
    const h = (input.height ?? info?.height_m ?? 0) * (input.scale ?? 1);
    return `A ${SCAN_NOTE}${info?.splats ? `; ${info.splats} splats` : ''}${h ? `; ${Math.round(h * 100) / 100} m tall as placed` : ''}.`;
  }
  const alive = ALIVE.test([input.name, info?.name, ...(info?.tags ?? [])].filter(Boolean).join(' '));
  // A vehicle modeled with its long side left-right drives sideways unless turned.
  const vehicle = VEHICLE.test([input.name, info?.name, ...(info?.tags ?? [])].filter(Boolean).join(' '));
  let profile = getProfile(asset);
  // Only what moves is worth waiting for (its walk, run and facing); a chair or a lamp is described
  // from what is known now, and measured in the background all the same.
  if (!profile && session.players?.size && (alive || vehicle || input.behavior || input.clip)) profile = await waitForProfile(asset, PROFILE_WAIT_MS);
  // Poly Haven models come in meters; local pack models get their catalog height (packHeight).
  const native = asset.startsWith('ph:') ? (profile?.height ?? info?.height_m ?? null) : /^(pk|si):/.test(asset) ? (info?.height_m ?? null) : null;
  const tall = input.height ?? native; // before scale, which multiplies it
  const texts = [input.name, info?.name, (info?.tags ?? []).join(' ')];
  const warn = sizeWarning(texts, tall && Math.round(tall * (input.scale ?? 1) * 100) / 100) ?? heightWarning(texts, tall && tall * (input.scale ?? 1));
  let extra = warn ? ` ${warn}` : '';
  if (vehicle && profile && !input.align_long && !profile.forward && profile.size.w > profile.size.d * 1.3) extra += ' Its long side runs left-right: pass align_long: true so it points the way it faces.';
  if (profile) return describeProfile(profile, { height: input.height ?? null, behavior: input.behavior, clip: input.clip, alive }) + extra;
  const clips = await modelClips(asset).catch(() => []);
  if (!clips.length) return `This model has no animations (static).${extra}`;
  const by = (re) => clips.some((c) => re.test(c));
  const told = [by(/walk|trot|stroll/i) && 'walk', by(/run|gallop|sprint|jog/i) && 'run', by(/idle|breath|stand/i) && 'idle'].filter(Boolean);
  const names = clips.length > 20 ? `${clips.slice(0, 20).join(', ')} and ${clips.length - 20} more` : clips.join(', ');
  const what = told.length
    ? `By their names it has ${told.join(', ')}; the game measures what each animation really does when the model first loads.`
    : "The names don't say what these animations do; the game measures each one when the model first loads (walk, run, idle).";
  return `Animations: ${names}. ${what} With a behavior, walk, run and idle are picked automatically (humanoid characters also get them from a shared library), so do not set clip for that.${extra}`;
}

/** A character object (create or update): checks its spec; it replaces any model fields. */
function prepareCharacter(e, opts = {}) {
  const err = checkCharacter(e.character, opts);
  if (err) throw new BuildError(err);
  delete e.asset;
  delete e.prefab;
  delete e.parts;
  delete e.height;
  e.tags = ['person', e.character.base === 'jane' ? 'woman' : 'man', 'character'];
}

const isScanAsset = (asset) => typeof asset === 'string' && asset.startsWith('sc:');

/**
 * Photoreal scans (scans.js) are still captures: they do not walk, animate, get used, held or hurt.
 * Throws for those fields, and for a scan that is not imported here.
 */
function checkScan(e) {
  if (!isScanAsset(e?.asset)) return;
  if (!scanMeta(e.asset.slice(3))) throw new BuildError(`Unknown scan ${e.asset}. Use find_assets with source "scans".`);
  const no = [e.behavior && e.behavior.type !== 'none' && 'a behavior', e.interact && e.interact.type !== 'none' && 'an interaction', e.tool && 'a tool', e.health && 'health', e.clip && 'a clip', e.pose && 'a pose', e.animation && 'an animation'].filter(Boolean);
  if (no.length) throw new BuildError(`${e.asset} is a photoreal scan, a still capture: it cannot have ${no.join(', ')}. Use a library model for that.`);
}

/** A few lowercase library tags (lets focus mode find "the dog" when it is named "German Shepherd"). */
const tagsOf = (info) => [...new Set((info?.tags ?? []).map((t) => String(t).toLowerCase()))].slice(0, 12);

/**
 * Stamp the shared start time and resolve "follow" targets to player ids. An update (prev =
 * the entity before it) that leaves the movement alone keeps the old start time, so the
 * creature carries on along its route instead of starting over. The route also depends on
 * the position (wander and circle go around it), so moving the creature restarts it.
 */
function prepareBehavior(e, session, player, prev = null) {
  if (!e.behavior || e.behavior.type === 'none') return;
  if (e.behavior.type === 'follow') {
    const t = (e.behavior.target ?? 'speaker').toLowerCase();
    const target = t === 'speaker' || t === 'me' ? player : [...session.players.values()].find((p) => p.name.toLowerCase() === t);
    e.behavior.target_id = target?.id ?? player?.id ?? null;
  }
  if (Number.isFinite(prev?.t0) && sameValue(prev.behavior, e.behavior) && sameValue(prev.position, e.position)) {
    e.behavior = structuredClone(prev.behavior); // same key order too
    e.t0 = prev.t0;
  } else e.t0 = Date.now();
}

/** Deep equality of JSON-like values, ignoring key order and undefined fields. */
function sameValue(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a).filter((k) => a[k] !== undefined);
  const kb = Object.keys(b).filter((k) => b[k] !== undefined);
  return ka.length === kb.length && ka.every((k) => Object.hasOwn(b, k) && sameValue(a[k], b[k]));
}

/**
 * Local pack models (pk:) come in their pack's own units: without a height, they get the
 * real-world height their pack's import worked out (catalog `height`), so a pack keeps its
 * relative sizes.
 */
async function packHeight(input, info = undefined) {
  // Smithsonian scans (si:) carry their object's real height the same way.
  if (input.height || typeof input.asset !== 'string' || !/^(pk|si):/.test(input.asset)) return;
  const h = (info ?? (await assetInfo(input.asset).catch(() => null)))?.height_m;
  if (h >= 0.02 && h <= 300) input.height = h;
}

async function checkAsset(asset, height, { scanOk = false } = {}) {
  let info;
  try {
    info = await assetInfo(asset);
  } catch (err) {
    throw new BuildError(err.message);
  }
  if (!info) throw new BuildError(isScanAsset(asset) ? `Unknown scan ${asset}. Use find_assets with source "scans".` : `Unknown asset ${asset}. Use find_assets.`);
  if (isScanAsset(asset)) {
    // Photoreal scans (scans.js): one object each, never scattered or used as city props.
    if (!scanOk) throw new BuildError(`${asset} is a photoreal scan: place it with create_object (or arrange a few copies), not in a scatter or as a city prop.`);
    if (info.download_mb > MAX_SCAN_MB) throw new BuildError(`${asset} is a ${info.download_mb} MB download, too large to stream to players.`);
    return info;
  }
  if (info.download_mb > MAX_MODEL_MB) throw new BuildError(`${asset} is a ${info.download_mb} MB download, too large to stream to players. Pick another asset.`);
  if (asset.startsWith('sf:') && !height) throw new BuildError(`Pass height (meters) for Sketchfab assets: their units vary.`);
  if (asset.startsWith('pp:') && !height) throw new BuildError(`Pass height (meters) for Poly Pizza assets: their units vary.`);
  if (asset.startsWith('ov:') && !height) throw new BuildError(`Pass height (meters) for Objaverse assets: their scale is arbitrary.`);
  if (asset.startsWith('si:') && !height && !info.height_m) throw new BuildError(`Pass height (meters): this scan's real size is not on record.`);
  return info;
}

/** Refuses positions that make no sense for the object, and says what is actually there. */
async function checkPlacement(world, input) {
  if (input.snap_to_ground === false) return; // explicit absolute placement (bridges, floating things)
  const [x, y, z] = input.position;
  const here = zoneOf(world, x, z);
  const at = `[${Math.round(x)}, ${Math.round(z)}]`;
  const a = (word) => (/^[aeiou]/.test(word) ? `an ${word}` : `a ${word}`);
  if (input.zone) {
    if (!zoneMatches(here, input.zone)) throw new BuildError(`${at} is ${here.zone}, not ${input.zone}. Use find_spots with zone "${input.zone}".`);
    return;
  }
  const info = input.asset ? await assetInfo(input.asset).catch(() => null) : null;
  const text = [input.name, input.prefab, info?.name, ...(info?.tags ?? [])].filter(Boolean).join(' ');
  const what = input.name ?? info?.name ?? input.prefab ?? 'that';
  if (ROADWAY.has(here.zone) && !VEHICLE.test(text)) {
    throw new BuildError(`${at} is ${a(here.zone)}, where cars drive. Put ${what} on a sidewalk, plaza or in a park (find_spots), or pass zone "${here.zone}" if it really belongs there.`);
  }
  if (here.zone === 'building' && y < here.height - 0.5) {
    throw new BuildError(`${at} is inside a building (${here.height} m tall). Use find_spots for a free spot, or zone "rooftop" to put it on the roof.`);
  }
  if (here.zone === 'water' && !AQUATIC.test(text)) {
    throw new BuildError(`${at} is water (${here.depth} m deep). Pass zone "water" or "underwater" if ${what} belongs there, or use find_spots for land.`);
  }
}

async function checkBudgets(world, entity) {
  const others = [...world.entities.values()].filter((e) => e.id !== entity.id);
  if (entity.kind === 'object' && isScanAsset(entity.asset) && others.filter((e) => isScanAsset(e.asset)).length >= MAX_SCANS) {
    throw new BuildError(`A world can hold at most ${MAX_SCANS} photoreal scans (each draws all of its splats). Remove one first.`);
  }
  if (entity.kind === 'scatter') {
    const used = others.filter((e) => e.kind === 'scatter').reduce((n, e) => n + e.count, 0);
    if (used + entity.count > MAX_TOTAL_INSTANCES) {
      throw new BuildError(`Instance budget exceeded: ${used} already scattered, limit ${MAX_TOTAL_INSTANCES}. Use a smaller count or remove a scatter.`);
    }
    if (entity.asset) {
      const info = await checkAsset(entity.asset, entity.height);
      if ((info.polycount ?? 0) * entity.count > MAX_SCATTER_TRIANGLES) {
        const max = Math.max(1, Math.floor(MAX_SCATTER_TRIANGLES / info.polycount));
        throw new BuildError(`Too heavy: ${entity.asset} has ${info.polycount} polygons, so at most ${max} copies fit.`);
      }
    }
  }
  if (entity.kind === 'city' && entity.blocks_x * entity.blocks_z > MAX_CITY_BLOCKS) {
    throw new BuildError(`A city can have at most ${MAX_CITY_BLOCKS} blocks.`);
  }
  if (entity.kind === 'city') {
    for (const p of Object.values(entity.props ?? {})) for (const m of [p, ...(p.variants ?? [])]) await checkAsset(m.asset, m.height);
    for (const o of Object.values(entity.prop_overrides ?? {})) if (o.asset) await checkAsset(o.asset, o.height);
  }
  if (entity.light) {
    const lights = others.filter((e) => e.light).length;
    if (lights >= MAX_LIGHTS) throw new BuildError(`Light budget reached (${MAX_LIGHTS}). Use emissive parts instead of a light.`);
  }
}

// ---- request size --------------------------------------------------------------------------

const BUILD_BIG = /\b(build|create|make|generate|design|construct|set up)\b[^.!?]{0,30}?\b(a|an|my|our|some|whole)\b[^.!?]{0,30}?\b(world|village|town|city|island|valley|landscape|kingdom|level|map|forest|castle|fortress|palace|neighbou?rhood|district|region|planet|arena|race ?track|maze|dungeon|campus|harbou?r|farm|resort|theme park|zoo|airport|stadium|mountains?|coast(line)?|desert|jungle|canyon)\b/;
const QUICK_EDIT = /^(please\s+|now\s+|and\s+|can you\s+|could you\s+)?(make|turn|paint|colou?r|change|move|rotate|put|place|add|remove|delete|hide|show|open|close|rename|scale|resize|raise|lower|shrink|grow|swap|replace|set|switch|light|dim|brighten|darken|undo|give|stop|start|teleport|take)\b/;
const QUESTION = /^(what|where|which|who|why|how|is|are|do|does|did|can i|could i)\b/;
// Words that mean logic, motion or a guide's worth of detail: never a "quick" edit.
const NOT_QUICK = /\b(script|rules?|game|score|points?|timer|when|whenever|if|working|drivable|drive|fly|flying|ride|rideable|anim\w*|dance|wave|walk\w*|follow|patrol|wander|elevator|lift|lever|switch|button|trigger|health|gun|weapon|sword|npc|quest|story|enem(y|ies)|race|jump|pose|expression|smile|face|whole|every|all the|lots|many|forest|village|town|city|island|landscape)\b/;
const INTERIOR = /\b(rooms?|bedroom|kitchen|bathroom|living ?room|dining ?room|office|interior|indoors?|apartment|classroom|lobby|cellar|basement|attic|hallway|corridor|nursery|throne ?room)\b/;

/**
 * How big a request is, from its words and the world, cheaply: its effort and whether it is about
 * an interior (for the cost warnings).
 *   low:    a short edit of what is there ("make the walls blue", "move the lamp", "add a chair")
 *   high:   the starting world, or a big or many-part build ("build a small village by a lake")
 *   medium: everything else (an ordinary build: "build a cozy bedroom", "add a fountain")
 */
export function requestPlan(text, world) {
  const t = text.toLowerCase().trim();
  const words = t.split(/\s+/).filter(Boolean).length;
  const parts = t.split(/,|;|\band then\b|\bthen\b|\balso\b|\bplus\b/).length;
  const indoorProfile = /indoor/i.test(world.profile?.setting ?? '');
  const interior = INTERIOR.test(t) || (indoorProfile && !/\b(outside|outdoors?|garden|street|landscape|village|town|city)\b/.test(t));
  let effort = 'medium';
  if (t.startsWith('build the starting world') || BUILD_BIG.test(t) || words > 45 || parts >= 4) effort = 'high';
  // A whole new room is a build, even when it is asked for as "add a kitchen".
  else if (world.entities.size > 0 && words <= 14 && (QUICK_EDIT.test(t) || QUESTION.test(t)) && !NOT_QUICK.test(t) && !(/^\W*(\w+\s+)?(add|build|create)\b/.test(t) && INTERIOR.test(t))) effort = 'low';
  return { effort, interior };
}

// ---- status line ---------------------------------------------------------------------------

const STEP_LABELS = {
  arrange: (i) => `arranging ${i.object?.name ?? (i.id ? i.id.replace(/_/g, ' ') : 'things')}`,
  look: () => 'taking a look',
  set_environment: () => 'setting the sky and light',
  create_terrain: (i) => `shaping ${i.name ?? 'the ground'}`,
  create_water: (i) => `adding ${i.name ?? 'water'}`,
  scatter: (i) => `scattering ${i.name ?? i.prefab ?? 'plants'}`,
  create_object: (i) => `placing ${i.name ?? i.prefab ?? 'an object'}`,
  create_city: (i) => `laying out ${i.name ?? 'the city'}`,
  find_assets: (i) => `looking for models${i.query ? `: ${i.query}` : ''}`,
  find_spots: () => 'finding spots',
  describe_area: () => 'looking around',
  find_animations: (i) => `looking for an animation${i.query ? `: ${i.query}` : ''}`,
  create_animation: (i) => `animating${i.name ? ` ${i.name}` : ''}`,
  edit_animation: (i) => `adjusting an animation${i.name ? `: ${i.name}` : ''}`,
  generate_animation: (i) => `generating ${i.name ?? 'an animation'}`,
  update_entity: (i) => `changing ${i.id ? i.id.replace(/_/g, ' ') : 'something'}`,
  remove_entities: () => 'removing things',
  get_entities: () => 'reading details',
  read_guide: (i) => (i.topic ? `reading the ${i.topic} guide` : 'reading a guide'),
  set_rules: () => 'writing game rules',
  write_script: (i) => `writing a script${i.name ? ` (${i.name})` : ''}`,
  test_script: () => 'testing a script',
  attach_script: () => 'attaching a script',
  teleport_players: () => 'moving you to the view',
  give_item: () => 'making an item',
  set_destruction: (i) => (i.repair ? 'repairing' : 'changing what can break'),
  set_profile: () => 'updating the style',
  set_player_abilities: () => 'changing how players move',
  clear_world: () => 'clearing the world',
};

/** "placing Bed · step 3": what the assistant is writing now. input may be a partial snapshot. */
function stepLabel(name, input, n) {
  const f = STEP_LABELS[name];
  let what;
  try {
    what = f ? f(input && typeof input === 'object' ? input : {}) : name.replace(/_/g, ' ');
  } catch {
    what = name.replace(/_/g, ' ');
  }
  what = String(what);
  return `${what.length > 48 ? `${what.slice(0, 47)}…` : what} · step ${n}`;
}

// ---- tool results --------------------------------------------------------------------------

const ASSET_FIELDS = ['asset', 'name', 'source', 'curated', 'category', 'style', 'height_m', 'animated', 'faces', 'polycount', 'download_mb', 'caption', 'about', 'profile', 'vetted'];
const f2 = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 100) / 100);

/**
 * A model's size for find_assets: "w × d m, h m tall" at the height it gets by default (height_m,
 * or its real size), or its footprint per meter of height when it needs a height. Plus its type.
 */
function sizeFields(r) {
  const out = { type: kindOf([r.name, r.kind, r.category, ...(r.categories ?? []), r.caption]) };
  const d = assetDims(r.asset);
  if (!d || !(d.h > 0)) return out;
  const H = r.height_m ?? d.native ?? null;
  if (H) out.size = `${f2((d.w * H) / d.h)} × ${f2((d.d * H) / d.h)} m, ${f2(H)} m tall`;
  else out.size = `footprint ${f2(d.w / d.h)} × ${f2(d.d / d.h)} m per meter of height`;
  return out;
}

/**
 * find_assets results as the assistant needs them: no duplicates, at most `limit`, and only the
 * fields it chooses by (no thumbnails, licences, authors or likes: credits are automatic). Rank order
 * is kept, except that results matching every word of the query come first (a vetted "wooden
 * cabin" should not push the "wooden double bed" out of a search for a wooden bed).
 */
function compactAssets(found, limit, query = '') {
  const stem = (w) => w.replace(/(es|s)$/, '');
  const words = String(query).toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3).map(stem);
  const all = (r) => {
    const text = [r.name, r.category, r.kind, r.caption, r.about].filter(Boolean).join(' ').toLowerCase();
    return words.length > 0 && words.every((w) => text.includes(w));
  };
  const ranked = found.map((r, i) => ({ r, i, all: all(r) })).sort((a, b) => b.all - a.all || a.i - b.i).map((x) => x.r);
  const seen = new Set();
  const out = [];
  for (const r of ranked) {
    if (!r.asset) {
      out.push(r); // a note ("Sketchfab is not connected...")
      continue;
    }
    if (seen.has(r.asset)) continue;
    seen.add(r.asset);
    const x = {};
    for (const k of ASSET_FIELDS) {
      const v = r[k];
      if (v === undefined || v === null || v === '' || v === false) continue;
      x[k] = typeof v === 'string' && v.length > 120 ? `${v.slice(0, 119)}…` : v;
    }
    if (r.vetted === false) x.vetted = false;
    Object.assign(x, sizeFields(r));
    out.push(x);
    if (seen.size >= limit) break;
  }
  return out;
}

function textOf(message) {
  return message.content.filter((b) => b.type === 'text').map((b) => b.text).join(' ');
}

function errorResult(id, text) {
  return { type: 'tool_result', tool_use_id: id, content: text, is_error: true };
}

function describeError(err, stopped) {
  if (stopped) return 'Stopped.';
  if (err instanceof BuildError) return err.message;
  if (err instanceof Anthropic.CredentialsError || err instanceof Anthropic.AuthenticationError) {
    return 'I have no valid Anthropic credentials. Run "ant auth login" or set ANTHROPIC_API_KEY, then restart the server. (Type /demo to see a prebuilt scene.)';
  }
  if (err instanceof Anthropic.RateLimitError) return 'I am being rate limited. Try again in a moment.';
  if (err instanceof Anthropic.APIConnectionError) return 'I cannot reach the Anthropic API right now.';
  if (err instanceof Anthropic.APIError) {
    console.error('[builder] API error', err.status, err.message);
    return `The API returned an error (${err.status ?? 'unknown'}).`;
  }
  console.error('[builder]', err);
  if (err instanceof Anthropic.AnthropicError) return 'I garbled my build instructions. Ask again and I will retry.';
  return 'Something went wrong while building.';
}

const fmt = (p) => `[${p.map((n) => Math.round(n)).join(', ')}]`;
// Client yaw follows three.js: yaw 0 looks toward -Z (north), positive yaw turns left (west).
const heading = (yaw) => (((-yaw * 180) / Math.PI) % 360 + 360) % 360;
function compass(yaw) {
  const names = ['north', 'north-east', 'east', 'south-east', 'south', 'south-west', 'west', 'north-west'];
  return names[Math.round(heading(yaw) / 45) % 8];
}
