/**
 * Explanation assertions shared by the live runners. Kept in a plain module
 * so they can be unit-tested offline against positive AND negative fixtures.
 *
 * Pi grill on PR #29, three rounds: every regex that tried to approximate
 * "warns that some people react to oats" was beaten by reassurance or by
 * negation ("suitable for people with gluten sensitivity", "the oats
 * themselves are covered", "do not cause symptoms", "no reaction to oats").
 * So the prompts now prescribe ONE exact caveat sentence and the gate asserts
 * that sentence, not its meaning.
 */

import { claudeSpeed } from '../../../../api/_utils.js';

// Must match the sentence prescribed in api/analyze.js and api/barcode.js
// ("end the explanation with this exact sentence"). Keep the three in sync.
export const OATS_CAVEAT_SENTENCE =
  'Heads-up: a small share of people with celiac disease react to oats themselves.';

// Tolerate only what a JSON round-trip or typography could change: case,
// whitespace runs, curly vs straight punctuation, and a missing final period.
function normalize(text) {
  return String(text)
    .toLowerCase()
    .replace(/[‘’]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[‐-―]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();
}
const NEEDLE = normalize(OATS_CAVEAT_SENTENCE).replace(/\.$/, '');

export function hasOatsCaveat(text) {
  return typeof text === 'string' && normalize(text).includes(NEEDLE);
}

/**
 * Decision 010, PR #56 review: a live sample only counts toward the gate
 * when it was answered the way production is configured to answer, by the
 * direct route at the speed CLAUDE_SPEED selects. callClaude recovers from a
 * refused fast request (standard speed) and from a failed direct call
 * (OpenRouter, at a different effort), so without this check a FULL run made
 * entirely of recovered answers could pass as a test of fast mode.
 *
 * `analyze(served)` is a path's analyzeWithClaude bound to its input; the
 * returned sample carries `served: { via, speed }`.
 */
export async function sampleServed(analyze) {
  const served = {};
  const result = await analyze(served);
  return { ...result, served: { via: served.via ?? null, speed: served.speed ?? null } };
}

export function servedAsConfigured(served, env = process.env) {
  return served?.via === 'anthropic' && served?.speed === claudeSpeed(env);
}

export function servedLabel(served) {
  return `${served?.via ?? '?'}/${served?.speed ?? '?'}`;
}

/**
 * The warm-up call goes through the same check (PR #56 review, round 2): if
 * the configured route can't answer it (fast access lost, a bad direct key
 * hidden by a healthy fallback), no scored sample can pass either, so the
 * suite stops before its paid burst. Every scored sample is still checked.
 */
export async function warmUp(analyze, env = process.env) {
  const sample = await sampleServed(analyze);
  if (!servedAsConfigured(sample.served, env)) {
    throw new Error(`warm-up served ${servedLabel(sample.served)}, not anthropic/${claudeSpeed(env)}: stopping before the paid samples`);
  }
  return sample;
}

/**
 * A row of the printed results table. It starts as FAIL and the runner marks
 * it PASS only after the case's last assertion (PR #56 review, round 2: a
 * verdict-only PASS column printed PASS for a case Vitest had failed on its
 * route check), so the table pasted into a PR agrees with Vitest's exit code.
 */
export function startRow(results, fields) {
  const row = { ...fields, result: 'FAIL' };
  results.push(row);
  return row;
}
