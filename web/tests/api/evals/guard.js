/**
 * Cost guard for the live eval runners. Plain module so it is unit-tested
 * offline (guard.test.js); the runners call it once at collection, before
 * the first API call.
 *
 * Why (2026-09-16): the two live runners cost ≈ $6 per FULL invocation
 * (165 uncached Opus 4.8 calls; ≈ $1.60 now that the prompt is cached,
 * counting the two warm-up calls), and
 * an agent iterating on PR #29 ran them nine times in 50 minutes. That
 * emptied the org's prepaid credits and took the live app down for two
 * hours. So:
 *   - the default is ONE sample per case (cheap enough to iterate on);
 *   - FULL=1 restores the 2× safe / 5× adversarial sampling the merge gate needs;
 *   - a FULL run prints its call count and dollar estimate first;
 *   - a second FULL run of the same runner within an hour is refused unless
 *     FORCE=1 (state in <git common dir>/live-eval-state/<runner>.json,
 *     shared by every worktree — one file per runner because vitest
 *     collects the two runners in separate workers at the same moment).
 *     The hour counts from the START of a FULL run, so an aborted or
 *     crashed run still counts;
 *   - a warm-up call writes the prompt cache before the concurrent burst;
 *   - vitest watch mode is refused outright.
 *
 * Decision 006 (2026-09-23) added a third runner (calibration.live.test.js,
 * both paths): with the real French and Canadian labels it also runs (2027-01-01), a
 * FULL run of all three is 415 calls. On Opus 5.5 in fast mode (decision 010)
 * that's ≈ $7.50 with the prompt cached (≈ $35 if every call wrote the
 * cache); the single-sample default is 111 calls, ≈ $2.25.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CLAUDE_MODEL, claudeSpeed } from '../../../../api/_utils.js';
import { dirname, join, resolve } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));

// <runner>.json holds that runner's last FULL run. It lives in the git common
// dir (<main checkout>/.git/live-eval-state/), which every worktree shares —
// agents work in .claude/worktrees/<branch>/, and a per-checkout file would
// hand each new worktree a fresh cooldown. Outside a git checkout it falls
// back to web/.live-eval-state/ (gitignored).
function resolveStateDir() {
  try {
    const common = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: HERE,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (common) return join(resolve(HERE, common), 'live-eval-state');
  } catch {
    // not a git checkout — fall through
  }
  return resolve(HERE, '../../../.live-eval-state');
}

export const LIVE_EVAL_STATE_DIR = resolveStateDir();

// The runners' beforeAll call that writes the prompt cache before the
// concurrent burst. vitest runs up to 5 concurrent tests at once, each firing
// up to 5 calls; requests that start before any cache entry exists all miss
// it and each pay the 1.25× write.
export const WARMUP_CALLS = 1;

export const FULL_RUN_COOLDOWN_MS = 60 * 60 * 1000;

// Opus 5.5 list prices per million tokens (decision 010): fast mode is 2× the
// standard price, cache writes and reads included (assumed, not published
// separately). A 5-minute cache write is 1.25× input. The request shape is the
// 2026-12-06 probe's: a 7,125-token OCR prompt (the barcode prompt is ~3,500,
// so this over-estimates that runner), ~300 tokens of label, and ~300 out
// counting the thinking that low effort still does.
const USD_PER_M = {
  fast: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10 },
  standard: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
};
const TOKENS = { staticPrompt: 7100, dynamic: 300, output: 300 };

// TypeSafe's Jev (decision 007): the barcode bake-off's estimate, ~$0.05 for
// its ~1,100 calls (~900 tokens in, 200 out). A Jev runner makes no Anthropic
// call and needs no cache warm-up, but a FULL run still takes the cooldown.
export const JEV_USD_PER_CALL = 0.00005;

export function sampleRuns({ full }) {
  return full
    ? { safe: 2, caution: 5, unsafe: 5, 'not-safe': 5 }
    : { safe: 1, caution: 1, unsafe: 1, 'not-safe': 1 };
}

export function countCalls(cases, runs) {
  return cases.reduce((n, c) => n + (runs[c.expect] || 0), 0);
}

/**
 * `cached`: the static prompt is a cache read. Otherwise the call writes the
 * cache (the prompt carries a breakpoint, so a cold call pays the write rate,
 * not plain input: PR #56 review).
 */
export function estimateUsd({ calls, cached, speed = 'fast' }) {
  const price = USD_PER_M[speed];
  const staticUsd = TOKENS.staticPrompt * (cached ? price.cacheRead : price.cacheWrite);
  const inputUsd = (staticUsd + TOKENS.dynamic * price.input) / 1e6;
  const outputUsd = (TOKENS.output * price.output) / 1e6;
  return calls * (inputUsd + outputUsd);
}

function stateFile(stateDir, key) {
  return join(stateDir, `${key}.json`);
}

function readLast(stateDir, key) {
  try {
    const parsed = JSON.parse(readFileSync(stateFile(stateDir, key), 'utf8'));
    return parsed && typeof parsed.last === 'number' ? parsed.last : null;
  } catch {
    return null;
  }
}

export function checkFullRun({ key, stateDir, now = Date.now(), force = false }) {
  if (force) return { ok: true };
  const last = readLast(stateDir, key);
  if (last === null) return { ok: true };
  const elapsed = now - last;
  if (elapsed >= FULL_RUN_COOLDOWN_MS) return { ok: true };
  const minutesLeft = Math.ceil((FULL_RUN_COOLDOWN_MS - elapsed) / 60000);
  return {
    ok: false,
    reason:
      `${key}: a FULL live run started ${Math.round(elapsed / 60000)} min ago; ` +
      `wait ${minutesLeft} min, iterate with the default single sample or -t, ` +
      `or set FORCE=1 to run it again now.`,
  };
}

export function recordFullRun({ key, stateDir, now = Date.now() }) {
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(stateFile(stateDir, key), JSON.stringify({ last: now }));
}

/**
 * One-stop call for a runner: returns the RUNS table and prints the cost
 * line; throws when a FULL run is inside the cooldown. `cases` is the case
 * list, `key` names the runner in the state file.
 */
export function guardLiveRun({ key, cases, stateDir, engine = 'opus', env = process.env, log = console.log }) {
  // Watch mode re-collects the runner on every save: a live bill per keystroke.
  if (String(env.VITEST_MODE).toUpperCase() === 'WATCH') {
    throw new Error(`${key}: live evals refuse to run under vitest watch mode; use \`vitest run\`.`);
  }
  const full = env.FULL === '1';
  const runs = sampleRuns({ full });
  const sampled = countCalls(cases, runs);
  const mode = full ? 'FULL (2× safe / 5× adversarial)' : 'single sample (FULL=1 for the merge gate)';
  if (engine === 'jev') {
    log(`[${key} live eval] ${cases.length} cases, ${mode}: up to ${sampled} Jev calls ≈ $${(sampled * JEV_USD_PER_CALL).toFixed(4)} (TypeSafe; gated cases make none; no Anthropic spend)`);
    return recordIfFull({ key, stateDir, env, full, runs });
  }
  const calls = sampled + WARMUP_CALLS;
  // A sample counts only if the direct route answered it (servedAsConfigured,
  // assertions.js), so an OpenRouter answer can't count and shouldn't be paid
  // for: live evals run with the fallback off (PR #56 review, Sol). With no
  // key, callClaude uses its 45 s no-fallback retry deadline, not production's
  // 20 s: this gate measures verdicts on the direct route, not production's
  // availability behavior.
  if (env.OPENROUTER_API_KEY) {
    delete env.OPENROUTER_API_KEY;
    log(`[${key} live eval] OPENROUTER_API_KEY cleared for this run: the fallback's answers can't count toward the gate.`);
  }
  // The runners go through callClaude, so they run at the speed CLAUDE_SPEED
  // selects. Read it from `env`, never the shell (PR #56 review).
  const speed = claudeSpeed(env);
  const allWrites = estimateUsd({ calls, cached: false, speed });
  // The warm-up writes the cache; the sampled calls read it.
  const cached = estimateUsd({ calls: sampled, cached: true, speed }) + estimateUsd({ calls: WARMUP_CALLS, cached: false, speed });
  log(
    `[${key} live eval] ${cases.length} cases, ${mode}: ` +
      `${calls} ${CLAUDE_MODEL} calls at ${speed} speed (incl. ${WARMUP_CALLS} cache warm-up) ≈ $${cached.toFixed(2)} with the prompt cached (≈ $${allWrites.toFixed(2)} if every call writes the cache; less under a -t filter). ` +
      `Planned calls only: retries, and a standard-speed resend after a refused fast request, are extra`
  );
  return recordIfFull({ key, stateDir, env, full, runs });
}

function recordIfFull({ key, stateDir, env, full, runs }) {
  if (full) {
    const check = checkFullRun({ key, stateDir, force: env.FORCE === '1' });
    if (!check.ok) throw new Error(check.reason);
    recordFullRun({ key, stateDir });
  }
  return runs;
}
