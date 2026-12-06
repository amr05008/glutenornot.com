import { describe, it, expect } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sampleRuns,
  countCalls,
  estimateUsd,
  checkFullRun,
  recordFullRun,
  guardLiveRun,
  FULL_RUN_COOLDOWN_MS,
  LIVE_EVAL_STATE_DIR,
} from './guard.js';
import { CLAUDE_MODEL } from '../../../../api/_utils.js';

// Offline, always runs. The live runners consult this module before the
// first API call (2026-09-16: nine unguarded runs at ~$4–5 each emptied the
// org's credits in 50 minutes).
const CASES = [
  { expect: 'safe' }, { expect: 'safe' },
  { expect: 'caution' }, { expect: 'unsafe' }, { expect: 'not-safe' },
];

describe('sampleRuns', () => {
  it('defaults to a single sample per case', () => {
    expect(sampleRuns({ full: false })).toEqual({ safe: 1, caution: 1, unsafe: 1, 'not-safe': 1 });
  });
  it('samples 2× safe and 5× adversarial on a FULL run', () => {
    expect(sampleRuns({ full: true })).toEqual({ safe: 2, caution: 5, unsafe: 5, 'not-safe': 5 });
  });
});

describe('countCalls', () => {
  it('sums the samples over the cases', () => {
    expect(countCalls(CASES, sampleRuns({ full: false }))).toBe(5);
    expect(countCalls(CASES, sampleRuns({ full: true }))).toBe(2 * 2 + 3 * 5);
  });
});

describe('estimateUsd', () => {
  // Decision 010: Opus 5.5, fast mode by default. Shape measured 2026-12-06:
  // a 7,125-token OCR prompt, ~300 tokens of label, ~300 out incl. thinking.
  it('prices a cold fast Opus 5.5 call at the cache-write rate', () => {
    // The prompt carries a breakpoint, so a cold call writes it (PR #56 review):
    // 7100 × $10/M + 300 × $8/M + 300 × $40/M = $0.071 + $0.0024 + $0.012 = $0.0854
    // (the probe's real cold OCR call: $0.087).
    expect(estimateUsd({ calls: 1, cached: false })).toBeCloseTo(0.0854, 4);
  });
  it('is roughly 5× cheaper per call with the static prompt cached', () => {
    // 7100 × $0.40/M + 300 × $8/M + 300 × $40/M = $0.01724 vs $0.0854 cold
    const cold = estimateUsd({ calls: 100, cached: false });
    const cached = estimateUsd({ calls: 100, cached: true });
    expect(cached).toBeCloseTo(1.724, 3);
    expect(cached).toBeLessThan(cold / 4.5);
    expect(cached).toBeGreaterThan(cold / 5.5);
  });
  it('prices standard speed at half of fast', () => {
    // cached: 7100 × $0.20/M + 300 × $4/M + 300 × $20/M = $0.00862
    // cold:   7100 × $5/M + 300 × $4/M + 300 × $20/M = $0.0427
    expect(estimateUsd({ calls: 1, cached: true, speed: 'standard' })).toBeCloseTo(0.00862, 5);
    expect(estimateUsd({ calls: 1, cached: false, speed: 'standard' })).toBeCloseTo(0.0427, 4);
  });
});

describe('FULL-run cooldown', () => {
  function tmpState() {
    // The directory itself does not exist yet: recordFullRun must create it.
    return join(mkdtempSync(join(tmpdir(), 'live-eval-')), 'state');
  }

  it('allows the first FULL run and records it', () => {
    const dir = tmpState();
    expect(checkFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 })).toEqual({ ok: true });
    recordFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 });
    expect(JSON.parse(readFileSync(join(dir, 'gf-claim.json'), 'utf8'))).toEqual({ last: 1000 });
  });

  it('refuses a second FULL run inside the cooldown', () => {
    const dir = tmpState();
    recordFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 });
    const res = checkFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 + FULL_RUN_COOLDOWN_MS - 1 });
    expect(res.ok).toBe(false);
    expect(res.reason).toMatch(/FORCE=1/);
  });

  it('allows a FULL run once the cooldown has passed', () => {
    const dir = tmpState();
    recordFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 });
    expect(checkFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 + FULL_RUN_COOLDOWN_MS }).ok).toBe(true);
  });

  it('tracks each runner in its own file so the two workers in one invocation neither block nor clobber each other', () => {
    const dir = tmpState();
    recordFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 });
    recordFullRun({ key: 'barcode-gf-claim', stateDir: dir, now: 1001 });
    expect(checkFullRun({ key: 'barcode-gf-claim', stateDir: dir, now: 1002 }).ok).toBe(false);
    expect(checkFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 + FULL_RUN_COOLDOWN_MS }).ok).toBe(true);
  });

  it('lets FORCE override the cooldown', () => {
    const dir = tmpState();
    recordFullRun({ key: 'gf-claim', stateDir: dir, now: 1000 });
    expect(checkFullRun({ key: 'gf-claim', stateDir: dir, now: 1001, force: true }).ok).toBe(true);
  });

  it('treats a missing or corrupt state file as no previous run', () => {
    const dir = tmpState();
    mkdirSync(dir);
    writeFileSync(join(dir, 'gf-claim.json'), 'not json');
    expect(checkFullRun({ key: 'gf-claim', stateDir: dir, now: 5 }).ok).toBe(true);
  });

  it('cooldown is one hour', () => {
    expect(FULL_RUN_COOLDOWN_MS).toBe(60 * 60 * 1000);
  });
});

describe('guardLiveRun (what the runners call at collection)', () => {
  function tmpState() {
    // The directory itself does not exist yet: recordFullRun must create it.
    return join(mkdtempSync(join(tmpdir(), 'live-eval-')), 'state');
  }

  it('returns single-sample runs by default and prints the count and estimate', () => {
    const lines = [];
    const runs = guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: tmpState(), env: {}, log: (l) => lines.push(l) });
    expect(runs).toEqual(sampleRuns({ full: false }));
    expect(lines).toHaveLength(1);
    // 5 sampled + 1 cache warm-up; cached = 5 × $0.01724 + 1 × $0.0854, all writes = 6 × $0.0854
    expect(lines[0]).toMatch(new RegExp(`6 ${CLAUDE_MODEL} calls at fast speed \\(incl\\. 1 cache warm-up\\)`));
    expect(lines[0]).toMatch(/\$0\.17 with the prompt cached \(≈ \$0\.51 if every call writes the cache; less under a -t filter\)/);
    expect(lines[0]).toMatch(/single sample/);
    // PR #56 review, Sol: the estimate says what it doesn't cover.
    expect(lines[0]).toMatch(/Planned calls only: retries, and a standard-speed resend after a refused fast request, are extra/);
  });

  // PR #56 review, Sol: an OpenRouter answer can't count toward the gate, so a
  // Claude live run never pays for one.
  it('clears OPENROUTER_API_KEY for a Claude runner, and says so', () => {
    const lines = [];
    const env = { OPENROUTER_API_KEY: 'or-evals-key' };
    guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: tmpState(), env, log: (l) => lines.push(l) });
    expect(env).not.toHaveProperty('OPENROUTER_API_KEY');
    expect(lines[0]).toMatch(/OPENROUTER_API_KEY cleared for this run/);
    expect(lines[0]).not.toContain('or-evals-key');
  });

  it('leaves OPENROUTER_API_KEY alone for the Jev runner, which never calls Claude', () => {
    const env = { OPENROUTER_API_KEY: 'or-evals-key' };
    guardLiveRun({ key: 'jev-fast-path', engine: 'jev', cases: CASES, stateDir: tmpState(), env, log: () => {} });
    expect(env.OPENROUTER_API_KEY).toBe('or-evals-key');
  });

  it('prices the run at the speed CLAUDE_SPEED selects, as callClaude will send it', () => {
    const lines = [];
    guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: tmpState(), env: { CLAUDE_SPEED: 'standard' }, log: (l) => lines.push(l) });
    // cached = 5 × $0.00862 + 1 × $0.0427, all writes = 6 × $0.0427
    expect(lines[0]).toMatch(/at standard speed/);
    expect(lines[0]).toMatch(/\$0\.09 with the prompt cached \(≈ \$0\.26 if every call writes the cache/);
  });

  it('prices a Jev runner as Jev calls: no Opus, no warm-up (decision 007)', () => {
    const lines = [];
    const runs = guardLiveRun({ key: 'jev-fast-path', engine: 'jev', cases: CASES, stateDir: tmpState(), env: {}, log: (l) => lines.push(l) });
    expect(runs).toEqual(sampleRuns({ full: false }));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/up to 5 Jev calls ≈ \$0\.0003 \(TypeSafe; gated cases make none; no Anthropic spend\)/);
    expect(lines[0]).not.toMatch(/Opus/);
  });

  it('holds a Jev runner to the same one-FULL-run-an-hour cooldown', () => {
    const dir = tmpState();
    guardLiveRun({ key: 'jev-fast-path', engine: 'jev', cases: CASES, stateDir: dir, env: { FULL: '1' }, log: () => {} });
    expect(() =>
      guardLiveRun({ key: 'jev-fast-path', engine: 'jev', cases: CASES, stateDir: dir, env: { FULL: '1' }, log: () => {} })
    ).toThrow(/FORCE=1/);
  });

  it('records a FULL run and refuses the next one inside the cooldown', () => {
    const dir = tmpState();
    const runs = guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: dir, env: { FULL: '1' }, log: () => {} });
    expect(runs).toEqual(sampleRuns({ full: true }));
    expect(() =>
      guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: dir, env: { FULL: '1' }, log: () => {} })
    ).toThrow(/FORCE=1/);
    expect(() =>
      guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: dir, env: { FULL: '1', FORCE: '1' }, log: () => {} })
    ).not.toThrow();
  });

  it('refuses to run under vitest watch mode, even without FULL', () => {
    expect(() =>
      guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: tmpState(), env: { VITEST_MODE: 'WATCH' }, log: () => {} })
    ).toThrow(/watch mode/);
    expect(() =>
      guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: tmpState(), env: { VITEST_MODE: 'RUN' }, log: () => {} })
    ).not.toThrow();
  });

  it('keeps cooldown state in the git common dir so every worktree shares it', () => {
    expect(LIVE_EVAL_STATE_DIR.endsWith(join('.git', 'live-eval-state'))).toBe(true);
    expect(LIVE_EVAL_STATE_DIR).not.toMatch(/[/\\]worktrees[/\\]/);
  });

  it('never touches the state file on a default (non-FULL) run', () => {
    const dir = tmpState();
    guardLiveRun({ key: 'gf-claim', cases: CASES, stateDir: dir, env: {}, log: () => {} });
    expect(() => readFileSync(join(dir, 'gf-claim.json'))).toThrow();
  });
});
