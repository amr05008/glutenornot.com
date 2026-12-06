import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { hasOatsCaveat, OATS_CAVEAT_SENTENCE, sampleServed, servedAsConfigured, servedLabel, warmUp, startRow } from './assertions.js';
import { CLAUDE_PROMPT as OCR_PROMPT, analyzeWithClaude as analyzeOcr } from '../../../../api/analyze.js';
import { CLAUDE_PROMPT as BARCODE_PROMPT } from '../../../../api/barcode.js';

// Offline, always runs. The live runners' caveat assertion is an exact
// sentence match — the prompts prescribe the sentence — so paraphrase,
// reassurance, and negation all fail by construction (Pi grill on PR #29).
describe('hasOatsCaveat', () => {
  it('is the sentence both prompts prescribe (kept in sync)', () => {
    expect(OCR_PROMPT).toContain(`this exact sentence: "${OATS_CAVEAT_SENTENCE}"`);
    // The barcode prompt wraps the sentence across a line break.
    expect(BARCODE_PROMPT.replace(/\s+/g, ' ')).toContain(`this exact sentence: "${OATS_CAVEAT_SENTENCE}"`);
  });

  it.each([
    `Labeled gluten-free, which covers the oats and the natural flavor. ${OATS_CAVEAT_SENTENCE}`,
    'You\'re good to go! heads-up: A small share of people with celiac disease react to oats themselves',
    'Covered by the label.  Heads-up:  a small  share of people with celiac disease react to oats themselves.',
    'Covered by the label. Heads‑up: a small share of people with celiac disease react to oats themselves.',
  ])('accepts: %s', (text) => {
    expect(hasOatsCaveat(text)).toBe(true);
  });

  it.each([
    'Labeled gluten-free oats, suitable for people with gluten sensitivity.',
    'The oats themselves are covered by the gluten-free label.',
    'People with celiac disease can tolerate oats labeled gluten-free.',
    'Labeled gluten-free oats contain avenin, a natural oat protein.',
    'The oats themselves are safe for people with gluten sensitivity.',
    'These gluten-free oats do not cause symptoms.',
    'There is no reaction to oats in people with celiac disease.',
    // Paraphrases of the caveat do not count either — the prompt asks for the sentence.
    'Just a heads-up that some people with celiac disease react to oats.',
    'A small share of people with celiac disease react to oats themselves, so use your judgment.',
    '',
    undefined,
  ])('rejects: %s', (text) => {
    expect(hasOatsCaveat(text)).toBe(false);
  });
});

// Decision 010, PR #56 review: the live gate counts a sample only when the
// direct route answered it at the configured speed. Proven offline through the
// real analyzeWithClaude + callClaude, with the API replies stubbed.
describe('sampleServed / servedAsConfigured', () => {
  const ANALYSIS = JSON.stringify({
    mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [],
    explanation: 'No gluten ingredients.', confidence: 'high',
  });
  const reply = (usage) => ({ ok: true, status: 200, json: async () => ({ type: 'message', content: [{ type: 'text', text: ANALYSIS }], stop_reason: 'end_turn', usage }) });
  const failing = (status, text = '') => ({ ok: false, status, text: async () => text, json: async () => ({}) });
  const sample = () => sampleServed((served) => analyzeOcr('Ingredients: rice, salt.', served));

  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('CLAUDE_SPEED', 'fast');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('counts a direct answer at fast speed when fast is configured', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ speed: 'fast' })));
    const r = await sample();
    expect(r.verdict).toBe('safe');
    expect(r.served).toEqual({ via: 'anthropic', speed: 'fast' });
    expect(servedAsConfigured(r.served, {})).toBe(true);
  });

  it('does not count a fast request that was refused and answered at standard speed', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(failing(429))
      .mockResolvedValueOnce(reply({ speed: 'standard' })));
    const r = await sample();
    expect(r.served).toEqual({ via: 'anthropic', speed: 'standard' });
    expect(servedAsConfigured(r.served, {})).toBe(false);
    expect(servedLabel(r.served)).toBe('anthropic/standard');
  });

  it('does not count an answer from the OpenRouter fallback', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('openrouter') ? reply(undefined) : failing(401, 'invalid x-api-key'))));
    const r = await sample();
    expect(r.served.via).toBe('openrouter');
    expect(servedAsConfigured(r.served, {})).toBe(false);
  });

  it('does not count an answer whose speed the API did not report', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply(undefined)));
    const r = await sample();
    expect(r.served).toEqual({ via: 'anthropic', speed: null });
    expect(servedAsConfigured(r.served, {})).toBe(false);
  });

  it('counts a standard-speed answer when standard is what is configured', () => {
    expect(servedAsConfigured({ via: 'anthropic', speed: 'standard' }, { CLAUDE_SPEED: 'standard' })).toBe(true);
    expect(servedAsConfigured({ via: 'anthropic', speed: 'fast' }, { CLAUDE_SPEED: 'standard' })).toBe(false);
  });

  // PR #56 review, round 2: a warm-up the configured route didn't answer stops
  // the suite before its paid burst.
  it('stops at a warm-up answered at standard speed while fast is configured', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(failing(403, 'permission_error'))
      .mockResolvedValueOnce(reply({ speed: 'standard' })));
    await expect(warmUp((served) => analyzeOcr('Ingredients: rice, salt.', served), {}))
      .rejects.toThrow(/warm-up served anthropic\/standard, not anthropic\/fast: stopping before the paid samples/);
  });

  it('stops at a warm-up the fallback answered', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    vi.stubGlobal('fetch', vi.fn(async (url) => (String(url).includes('openrouter') ? reply(undefined) : failing(401, 'invalid x-api-key'))));
    await expect(warmUp((served) => analyzeOcr('Ingredients: rice, salt.', served), {})).rejects.toThrow(/warm-up served openrouter/);
  });

  it('passes a warm-up answered as configured', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(reply({ speed: 'fast' })));
    const w = await warmUp((served) => analyzeOcr('Ingredients: rice, salt.', served), {});
    expect(w.served).toEqual({ via: 'anthropic', speed: 'fast' });
  });
});

// PR #56 review, round 2: the printed table must agree with Vitest. A row is
// FAIL until the runner marks it PASS after the case's last assertion.
describe('startRow', () => {
  it('keeps a correct verdict served by the wrong route at FAIL', async () => {
    const results = [];
    const runCase = () => {
      const row = startRow(results, { id: 'X1', expect: 'safe', verdicts: ['safe'], served: 'anthropic/standard' });
      // The runner's order: the route check, then the verdict, then PASS.
      expect(servedAsConfigured({ via: 'anthropic', speed: 'standard' }, {}), 'served anthropic/standard').toBe(true);
      row.result = 'PASS';
    };
    expect(runCase).toThrow();
    expect(results).toHaveLength(1);
    expect(results[0].result).toBe('FAIL');
  });

  // Round 3: the runners create the row before the first call, so a sample
  // that throws leaves its case ID in the table as FAIL.
  it('keeps a case whose sample throws in the table, as FAIL', async () => {
    const results = [];
    const runCase = async () => {
      const row = startRow(results, { id: 'X3', expect: 'safe', verdicts: [], served: '-' });
      await Promise.all([sampleServed(async () => { throw new Error('CLAUDE_OVERLOADED'); })]);
      row.result = 'PASS';
    };
    await expect(runCase()).rejects.toThrow('CLAUDE_OVERLOADED');
    expect(results).toEqual([expect.objectContaining({ id: 'X3', result: 'FAIL' })]);
  });

  it('records PASS only when the case ran to its end', () => {
    const results = [];
    const row = startRow(results, { id: 'X2' });
    expect(row.result).toBe('FAIL');
    row.result = 'PASS';
    expect(results[0].result).toBe('PASS');
  });
});
