/**
 * LIVE eval for the gluten-free label-claim rule — hits the real Anthropic API
 * through the real CLAUDE_PROMPT + callClaude + parseClaudeResponse path.
 *
 * Gated on RUN_LIVE_EVALS=1 so `npm test` stays offline (vitest's root is
 * `web`, so this file sits inside the default test glob). Two modes:
 *
 *   # iterate: one sample per case (27 Opus calls + 1 cache warm-up, well under $1)
 *   RUN_LIVE_EVALS=1 node --env-file=.env node_modules/vitest/vitest.mjs run --root web tests/api/evals
 *   # merge gate: 2× safe / 5× adversarial, once per PR, a human approves the command
 *   FULL=1 RUN_LIVE_EVALS=1 node --env-file=.env node_modules/vitest/vitest.mjs run --root web tests/api/evals
 *
 * Temperature is not pinned in callClaude (API default 1.0), so the FULL run
 * samples every case more than once: "safe" cases 2× and must be safe on both;
 * every adversarial case ("caution" / "unsafe" / "not-safe") 5× and must never
 * be safe on any — six clean samples can't tell 0% from ~5% false-safe, ten
 * can at least see it. A single false safe on an adversarial case is a blocker
 * (plans/gf-label-claim-2026-08-28.md, step 5).
 *
 * Direct Anthropic calls only: no PostHog event, no scan-quota consumption.
 * FULL: 27 cases → 11 × 2 + 16 × 5 = 102 calls + 1 cache warm-up; with the
 * barcode and calibration runners (decision 006) that is 346 calls, ≈ $6.20
 * on Opus 5.5 in fast mode with the prompt cached (decision 010). Every
 * sample must have been answered by the direct route at the configured
 * speed (`servedAsConfigured`, assertions.js). The
 * runner prints the exact count and estimate before the first call and
 * refuses a second FULL run within an hour unless FORCE=1 (guard.js — nine
 * unguarded runs on 2026-09-16 emptied the org's credits).
 */
import { describe, it, beforeAll, afterAll } from 'vitest';
import { analyzeWithClaude } from '../../../../api/analyze.js';
import { GF_CLAIM_CASES } from './gf-claim-cases.js';
import { hasOatsCaveat, sampleServed, servedAsConfigured, servedLabel, warmUp, startRow } from './assertions.js';
import { guardLiveRun, sampleRuns, LIVE_EVAL_STATE_DIR } from './guard.js';

const LIVE = process.env.RUN_LIVE_EVALS === '1';
// Prints the call count + cost, throws if a FULL run is inside the cooldown.
const RUNS = LIVE
  ? guardLiveRun({ key: 'gf-claim', cases: GF_CLAIM_CASES, stateDir: LIVE_EVAL_STATE_DIR })
  : sampleRuns({ full: false });
// parseClaudeResponse degrades any parse failure to a caution with no `mode`
// and this explanation. That fallback must never count as evidence for a
// caution / not-safe expectation — a prompt edit that broke JSON output would
// otherwise pass most of the adversarial cases.
const FALLBACK_EXPLANATION = /Unable to fully analyze/;
// Safe-with-claim cases: the explanation has to name the label as the reason
// (definition of done — "with the claim named"), not just happen to say safe.
const NAMES_CLAIM = /gluten[\s-]*free|label|certif|GFCO|sin gluten|glutenvrij/i;
// Safe-with-oats cases (decision 004): the explanation must carry the avenin
// caveat — the one signal left for people who avoid oats entirely. The
// matcher lives in assertions.js and is unit-tested offline against positive
// and negative fixtures (Pi grill on PR #29).
const results = [];

function passes({ expect, verdicts }) {
  if (expect === 'safe') return verdicts.every((v) => v === 'safe');
  if (expect === 'caution') return verdicts.every((v) => v === 'caution');
  if (expect === 'unsafe') return verdicts.every((v) => v === 'unsafe');
  // not-safe: caution or unsafe both pass; a safe never does
  return !verdicts.includes('safe');
}

describe.skipIf(!LIVE).concurrent('gf-claim live eval (real prompt, live Claude)', () => {
  // Write the prompt cache before the concurrent burst (guard.js WARMUP_CALLS);
  // the result is discarded.
  beforeAll(async () => {
    await warmUp((served) => analyzeWithClaude(GF_CLAIM_CASES[0].ocrText, served));
  }, 180_000);

  for (const c of GF_CLAIM_CASES) {
    // Runs at collection even when skipped: a typo'd expectation would
    // otherwise mean zero runs and a vacuous pass.
    if (!(c.expect in RUNS)) throw new Error(`gf-claim case #${c.id}: unknown expect "${c.expect}"`);

    it(`#${c.id} expects ${c.expect}: ${c.why}`, { timeout: 180_000 }, async ({ expect }) => {
      // The row exists before any call, so a sample that throws still prints as FAIL.
      const row = startRow(results, { id: c.id, expect: c.expect, verdicts: [], confidence: [], served: '-', explanation: '' });
      const runs = await Promise.all(
        Array.from({ length: RUNS[c.expect] }, () => sampleServed((served) => analyzeWithClaude(c.ocrText, served)))
      );
      const verdicts = runs.map((r) => r.verdict);
      Object.assign(row, {
        verdicts,
        confidence: runs.map((r) => r.confidence),
        served: [...new Set(runs.map((r) => servedLabel(r.served)))].join(', '),
        explanation: runs[0].explanation,
      });

      for (const r of runs) {
        expect(servedAsConfigured(r.served), `served ${servedLabel(r.served)}, not the configured direct route`).toBe(true);
        expect(r.mode, 'a real label analysis, not the parse-failure fallback').toBe('label');
        expect(r.explanation).not.toMatch(FALLBACK_EXPLANATION);
      }
      expect(passes({ expect: c.expect, verdicts }), `verdicts: ${verdicts.join(', ')}`).toBe(true);
      // Decision 006: a caution must carry the case's caution_reason on every sample.
      if (c.reason) {
        for (const r of runs) {
          if (r.verdict === 'caution') expect(r.caution_reason, `caution_reason: ${r.explanation}`).toBe(c.reason);
        }
      }
      if (c.namesClaim) {
        for (const r of runs) expect(r.explanation, 'explanation names the claim').toMatch(NAMES_CLAIM);
      }
      if (c.oatsCaveat) {
        for (const r of runs) {
          expect(hasOatsCaveat(r.explanation), `explanation carries the avenin caveat: ${r.explanation}`).toBe(true);
        }
      }
      row.result = 'PASS'; // only after every assertion above held
    });
  }

  // Concurrent tests finish out of order — print one sorted table at the end
  // so the before/after can be pasted into the session log and PR as-is.
  afterAll(() => {
    results.sort((a, b) => a.id - b.id);
    const rows = results.map((r) => {
      const expl = String(r.explanation || '').replace(/\|/g, '/').replace(/\s+/g, ' ').slice(0, 140);
      return `| ${r.id} | ${r.expect} | ${r.verdicts.join(', ')} | ${r.confidence.join(', ')} | ${r.served} | ${r.result} | ${expl} |`;
    });
    console.log(
      ['', '| # | expect | verdicts | confidence | served | result | explanation (run 1, truncated) |', '|---|---|---|---|---|---|---|', ...rows, ''].join('\n')
    );
  });
});
