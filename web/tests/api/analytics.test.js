import { describe, it, expect, afterEach, vi } from 'vitest';

// Controllable posthog-node stand-in for the flush-behavior tests below. The
// real SDK is only dynamically imported once POSTHOG_API_KEY is set, so the
// other suites in this file never touch it.
const posthogControl = vi.hoisted(() => ({
  shutdown: () => Promise.resolve(),
  captured: [],
}));
vi.mock('posthog-node', () => ({
  PostHog: class {
    capture(event) { posthogControl.captured.push(event); }
    shutdown() { return posthogControl.shutdown(); }
  },
}));

import {
  buildScanProperties,
  buildScanFailureProperties,
  buildRecoveryProperties,
  buildReviewPromptProperties,
  anonId,
  normalizeClient,
  normalizeAppVersion,
  trackScan,
  trackScanFailure,
  trackBarcodeRecovery,
  trackReviewPrompt,
  trackEngineAudit,
  buildEngineAuditProperties,
  runAfterResponse,
  ENGINE_AUDIT_EVENT,
  SCAN_EVENT,
  SCAN_FAILED_EVENT,
  BARCODE_RECOVERY_EVENT,
  REVIEW_PROMPT_EVENT,
  RETAKE_REASONS,
  normalizeRetakeAfter,
  FIRST_WEEK_FLOOR,
  normalizeWeekId,
  normalizeFirstWeek,
  readCohort,
} from '../../../api/_analytics.js';

describe('SCAN_EVENT', () => {
  it('is the stable event name "scan"', () => {
    expect(SCAN_EVENT).toBe('scan');
  });
});

describe('buildScanProperties', () => {
  it('includes method and verdict', () => {
    const props = buildScanProperties({ method: 'barcode', verdict: 'safe' });
    expect(props.method).toBe('barcode');
    expect(props.verdict).toBe('safe');
  });

  it('records which route answered the Claude call (decision 008)', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe', claudeVia: 'openrouter' });
    expect(props.claude_via).toBe('openrouter');
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe' })).not.toHaveProperty('claude_via');
  });

  it('records the speed that answered the Claude call (decision 010)', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe', claudeSpeed: 'fast' }).claude_speed).toBe('fast');
    expect(buildScanProperties({ method: 'barcode', verdict: 'safe', claudeSpeed: 'standard' }).claude_speed).toBe('standard');
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe' })).not.toHaveProperty('claude_speed');
  });

  it('drops a claude_speed that is not one of the two speeds', () => {
    // It comes from the API's usage block: anything unexpected is not a fact we record.
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe', claudeSpeed: 'turbo' })).not.toHaveProperty('claude_speed');
  });

  it('includes mode when provided', () => {
    const props = buildScanProperties({ method: 'ocr', mode: 'menu', verdict: 'caution' });
    expect(props.mode).toBe('menu');
  });

  it('includes detected_language and data_source when provided', () => {
    const props = buildScanProperties({
      method: 'barcode',
      verdict: 'unsafe',
      detectedLanguage: 'es',
      dataSource: 'openfoodfacts',
    });
    expect(props.detected_language).toBe('es');
    expect(props.data_source).toBe('openfoodfacts');
  });

  it('omits optional fields that are not provided', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe' });
    expect(props).not.toHaveProperty('detected_language');
    expect(props).not.toHaveProperty('data_source');
    expect(props).not.toHaveProperty('mode');
  });

  it('includes platform when provided', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe', platform: 'web' });
    expect(props.platform).toBe('web');
  });

  it('maps geo fields to PostHog $geoip_* property names', () => {
    const props = buildScanProperties({
      method: 'ocr',
      verdict: 'safe',
      country: 'US',
      region: 'CA',
      city: 'San Francisco',
    });
    expect(props.$geoip_country_code).toBe('US');
    expect(props.$geoip_subdivision_1_code).toBe('CA');
    expect(props.$geoip_city_name).toBe('San Francisco');
  });

  it('omits geo properties when not provided', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe' });
    expect(props).not.toHaveProperty('$geoip_country_code');
    expect(props).not.toHaveProperty('$geoip_subdivision_1_code');
    expect(props).not.toHaveProperty('$geoip_city_name');
  });

  it('omits geo properties that are null', () => {
    const props = buildScanProperties({
      method: 'ocr',
      verdict: 'safe',
      country: 'US',
      region: null,
      city: null,
    });
    expect(props.$geoip_country_code).toBe('US');
    expect(props).not.toHaveProperty('$geoip_subdivision_1_code');
    expect(props).not.toHaveProperty('$geoip_city_name');
  });

  it('omits optional fields that are null or undefined', () => {
    const props = buildScanProperties({
      method: 'ocr',
      verdict: 'safe',
      mode: null,
      detectedLanguage: undefined,
      dataSource: null,
    });
    expect(props).not.toHaveProperty('mode');
    expect(props).not.toHaveProperty('detected_language');
    expect(props).not.toHaveProperty('data_source');
  });
});

describe('buildScanProperties (quality fields)', () => {
  it.each([['free text', 'high, because Secret Crisps lists rice'], ['an object', { name: 'Secret Crisps' }], ['another case', 'HIGH']])(
    'drops a confidence the model wrote as %s, so it can\'t carry a product name',
    (_kind, confidence) => {
      expect(buildScanProperties({ method: 'barcode', verdict: 'safe', confidence })).not.toHaveProperty('confidence');
    }
  );

  it('includes confidence when provided', () => {
    const props = buildScanProperties({ method: 'barcode', verdict: 'caution', confidence: 'low' });
    expect(props.confidence).toBe('low');
  });

  it('records had_ingredient_data, including an explicit false', () => {
    const withData = buildScanProperties({ method: 'barcode', verdict: 'safe', hadIngredientData: true });
    expect(withData.had_ingredient_data).toBe(true);

    const withoutData = buildScanProperties({ method: 'barcode', verdict: 'caution', hadIngredientData: false });
    expect(withoutData.had_ingredient_data).toBe(false);
  });

  it('omits quality fields when not provided', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe' });
    expect(props).not.toHaveProperty('confidence');
    expect(props).not.toHaveProperty('had_ingredient_data');
  });
});

describe('buildScanProperties (gf_label_present — decision 004, barcode twin)', () => {
  it('records gf_label_present, including an explicit false, and omits it when not provided', () => {
    expect(buildScanProperties({ method: 'barcode', verdict: 'safe', gfLabelPresent: true }).gf_label_present).toBe(true);
    expect(buildScanProperties({ method: 'barcode', verdict: 'caution', gfLabelPresent: false }).gf_label_present).toBe(false);
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe' })).not.toHaveProperty('gf_label_present');
  });
});

describe('buildScanProperties (gf_claim_present)', () => {
  it('records gf_claim_present, including an explicit false', () => {
    const withClaim = buildScanProperties({ method: 'ocr', verdict: 'safe', gfClaimPresent: true });
    expect(withClaim.gf_claim_present).toBe(true);

    const withoutClaim = buildScanProperties({ method: 'ocr', verdict: 'caution', gfClaimPresent: false });
    expect(withoutClaim.gf_claim_present).toBe(false);
  });

  it('omits gf_claim_present when not provided (barcode path)', () => {
    const props = buildScanProperties({ method: 'barcode', verdict: 'safe', hadIngredientData: true });
    expect(props).not.toHaveProperty('gf_claim_present');
  });
});

describe('buildScanProperties (list_gate)', () => {
  it('records why the ingredient-list gate withheld "safe"', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'caution', listGate: 'no_heading' }).list_gate).toBe('no_heading');
    expect(buildScanProperties({ method: 'ocr', verdict: 'caution', listGate: 'no_end' }).list_gate).toBe('no_end');
  });

  it('omits list_gate when the gate did not fire', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe', listGate: null })).not.toHaveProperty('list_gate');
    expect(buildScanProperties({ method: 'barcode', verdict: 'safe' })).not.toHaveProperty('list_gate');
  });
});

describe('buildScanProperties (caution_reason)', () => {
  it('records the reason a caution gave', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'caution', cautionReason: 'oats' }).caution_reason).toBe('oats');
  });

  it('omits caution_reason when there is none', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe' })).not.toHaveProperty('caution_reason');
  });
});

describe('normalizeRetakeAfter (decision 009)', () => {
  it('accepts exactly the four retake reasons', () => {
    expect(RETAKE_REASONS).toEqual(['no_heading', 'no_end', 'too_little_text', 'unclear']);
    for (const r of RETAKE_REASONS) expect(normalizeRetakeAfter(r)).toBe(r);
  });
  it('drops anything else: junk, objects, a long string, casing', () => {
    for (const v of ['x', '', 'NO_HEADING', 'a'.repeat(300), {}, [], 1, null, undefined, { reason: 'no_end' }]) {
      expect(normalizeRetakeAfter(v)).toBeNull();
    }
  });
});

describe('buildScanProperties (retake — decision 009)', () => {
  it('records retake_reason, retake_after and list_heading_word when given', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'caution', retakeReason: 'no_heading', retakeAfter: 'no_end', listHeadingWord: false });
    expect(props).toMatchObject({ retake_reason: 'no_heading', retake_after: 'no_end', list_heading_word: false });
  });
  it('omits all three when not provided or null', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe', retakeReason: null, retakeAfter: undefined });
    expect(props).not.toHaveProperty('retake_reason');
    expect(props).not.toHaveProperty('retake_after');
    expect(props).not.toHaveProperty('list_heading_word');
  });
  // One retake per scan (plans/retake-one-max-2026-11-08.md).
  it('records retake_withheld, the reason a second retake was held back', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'caution', retakeReason: null, retakeAfter: 'no_end', retakeWithheld: 'no_end' });
    expect(props).toMatchObject({ retake_after: 'no_end', retake_withheld: 'no_end' });
    expect(props).not.toHaveProperty('retake_reason');
  });
  it('omits retake_withheld when null or absent', () => {
    expect(buildScanProperties({ method: 'ocr', verdict: 'caution', retakeWithheld: null })).not.toHaveProperty('retake_withheld');
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe' })).not.toHaveProperty('retake_withheld');
  });
});

describe('buildScanFailureProperties (retake_after — decision 009)', () => {
  it('records retake_after when given and omits it otherwise', () => {
    expect(buildScanFailureProperties({ method: 'ocr', reason: 'cancelled', retakeAfter: 'unclear' })).toMatchObject({ retake_after: 'unclear' });
    expect(buildScanFailureProperties({ method: 'ocr', reason: 'cancelled' })).not.toHaveProperty('retake_after');
  });
});

describe('return visits (plans/return-visits-2026-12-23.md)', () => {
  const WEEK_ID = '3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b';
  // Wednesday 2027-01-13: its week starts Monday 2027-01-11.
  const NOW = Date.parse('2027-01-13T12:00:00Z');

  it('accepts only a lowercase v4 UUID as the weekly token', () => {
    expect(normalizeWeekId(WEEK_ID)).toBe(WEEK_ID);
    for (const v of [undefined, null, '', 7, {}, WEEK_ID.toUpperCase(), WEEK_ID + 'x', '3f2b8c1e-9a4d-1e6f-8b1a-2c3d4e5f6a7b', 'a'.repeat(300)]) {
      expect(normalizeWeekId(v)).toBeNull();
    }
  });

  it('accepts `before` and a Monday from the floor up to the current week', () => {
    expect(normalizeFirstWeek('before', NOW)).toBe('before');
    expect(normalizeFirstWeek(FIRST_WEEK_FLOOR, NOW)).toBe(FIRST_WEEK_FLOOR);
    expect(normalizeFirstWeek('2027-01-04', NOW)).toBe('2027-01-04');
    expect(normalizeFirstWeek('2027-01-11', NOW)).toBe('2027-01-11');
  });

  it('drops a non-Monday, a future week, a week under the floor, and junk', () => {
    for (const v of ['2027-01-12', '2027-01-18', '2026-12-14', '2027-02-30', '2027-1-11', '2027-01-11T00:00:00Z', 'Before', '', 7, null, undefined, {}]) {
      expect(normalizeFirstWeek(v, NOW)).toBeNull();
    }
  });

  it('allows a day of clock slack at the week boundary, no more', () => {
    const sunday = Date.parse('2027-01-17T12:00:00Z');
    expect(normalizeFirstWeek('2027-01-18', sunday)).toBe('2027-01-18');
    expect(normalizeFirstWeek('2027-01-18', sunday - 24 * 60 * 60 * 1000)).toBeNull();
  });

  it('reads both values off the headers, or neither', () => {
    expect(readCohort({ 'x-week-id': WEEK_ID, 'x-first-week': 'before' }, NOW)).toEqual({ weekId: WEEK_ID, firstWeek: 'before' });
    expect(readCohort({ 'x-week-id': WEEK_ID }, NOW)).toEqual({});
    expect(readCohort({ 'x-first-week': '2027-01-11' }, NOW)).toEqual({});
    expect(readCohort({ 'x-week-id': 'nope', 'x-first-week': '2027-01-11' }, NOW)).toEqual({});
    expect(readCohort({}, NOW)).toEqual({});
    expect(readCohort(undefined, NOW)).toEqual({});
  });

  it('puts week_id and first_week on scan and scan_failed, both or neither', () => {
    const cohort = { weekId: WEEK_ID, firstWeek: '2027-01-11' };
    expect(buildScanProperties({ method: 'ocr', verdict: 'safe', ...cohort })).toMatchObject({ week_id: WEEK_ID, first_week: '2027-01-11' });
    expect(buildScanFailureProperties({ method: 'ocr', reason: 'timeout', ...cohort })).toMatchObject({ week_id: WEEK_ID, first_week: '2027-01-11' });
    for (const partial of [{}, { weekId: WEEK_ID }, { firstWeek: 'before' }]) {
      const props = buildScanProperties({ method: 'ocr', verdict: 'safe', ...partial });
      expect(props).not.toHaveProperty('week_id');
      expect(props).not.toHaveProperty('first_week');
    }
  });

  it('never reaches the recovery, review or audit events', () => {
    const cohort = { weekId: WEEK_ID, firstWeek: 'before' };
    for (const props of [
      buildRecoveryProperties({ flowId: 'f', reason: 'not_found', stage: 'shown', ...cohort }),
      buildReviewPromptProperties({ stage: 'requested', ...cohort }),
      buildEngineAuditProperties({ mode: 'full', jevVerdict: 'safe', claudeVerdict: 'safe', served: 'jev', ...cohort }),
    ]) {
      expect(props).not.toHaveProperty('week_id');
      expect(props).not.toHaveProperty('first_week');
    }
  });
});

describe('SCAN_FAILED_EVENT', () => {
  it('is the stable event name "scan_failed"', () => {
    expect(SCAN_FAILED_EVENT).toBe('scan_failed');
  });
});

describe('buildScanProperties capture instrumentation', () => {
  it('maps imageKb and ocrChars to snake_case properties when provided', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'caution', imageKb: 120, ocrChars: 250 });
    expect(props.image_kb).toBe(120);
    expect(props.ocr_chars).toBe(250);
  });

  it('omits image_kb and ocr_chars when not provided (barcode path)', () => {
    const props = buildScanProperties({ method: 'barcode', verdict: 'safe' });
    expect(props).not.toHaveProperty('image_kb');
    expect(props).not.toHaveProperty('ocr_chars');
  });
});

describe('buildScanFailureProperties', () => {
  it('includes method and reason', () => {
    const props = buildScanFailureProperties({ method: 'barcode', reason: 'not_found' });
    expect(props.method).toBe('barcode');
    expect(props.reason).toBe('not_found');
  });

  it('includes platform and maps geo fields to $geoip_* names', () => {
    const props = buildScanFailureProperties({
      method: 'ocr',
      reason: 'ocr_failed',
      platform: 'ios',
      country: 'US',
      region: 'VA',
      city: 'Virginia Beach',
    });
    expect(props.platform).toBe('ios');
    expect(props.$geoip_country_code).toBe('US');
    expect(props.$geoip_subdivision_1_code).toBe('VA');
    expect(props.$geoip_city_name).toBe('Virginia Beach');
  });

  it('omits optional fields that are not provided', () => {
    const props = buildScanFailureProperties({ method: 'barcode', reason: 'rate_limited' });
    expect(props).not.toHaveProperty('platform');
    expect(props).not.toHaveProperty('$geoip_country_code');
    expect(props).not.toHaveProperty('$geoip_subdivision_1_code');
    expect(props).not.toHaveProperty('$geoip_city_name');
  });

  it('maps imageKb and ocrChars to snake_case properties when provided', () => {
    const props = buildScanFailureProperties({ method: 'ocr', reason: 'ocr_failed', imageKb: 42, ocrChars: 0 });
    expect(props.image_kb).toBe(42);
    expect(props.ocr_chars).toBe(0);
  });

  it('omits image_kb and ocr_chars when not provided', () => {
    const props = buildScanFailureProperties({ method: 'barcode', reason: 'not_found' });
    expect(props).not.toHaveProperty('image_kb');
    expect(props).not.toHaveProperty('ocr_chars');
  });

  it('never records the barcode, even if a caller passes one (privacy: no record of what you scanned)', () => {
    // The privacy policy promises no record of what users scanned and no
    // product names in analytics; a UPC resolves to a product name, so it
    // must never reach PostHog.
    const props = buildScanFailureProperties({ method: 'barcode', reason: 'not_found', barcode: '012345678905' });
    expect(props).not.toHaveProperty('barcode');
  });
});

describe('trackScanFailure (unconfigured)', () => {
  const original = process.env.POSTHOG_API_KEY;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTHOG_API_KEY;
    else process.env.POSTHOG_API_KEY = original;
  });

  it('no-ops without throwing when POSTHOG_API_KEY is unset', async () => {
    delete process.env.POSTHOG_API_KEY;
    await expect(
      trackScanFailure({ ip: '203.0.113.7', method: 'barcode', reason: 'not_found' })
    ).resolves.toBeUndefined();
  });
});

describe('normalizeClient', () => {
  it('passes through known clients', () => {
    expect(normalizeClient('ios')).toBe('ios');
    expect(normalizeClient('web')).toBe('web');
  });

  it('is case- and whitespace-insensitive', () => {
    expect(normalizeClient('IOS')).toBe('ios');
    expect(normalizeClient('  Web ')).toBe('web');
  });

  it('falls back to "unknown" for missing or unexpected values', () => {
    expect(normalizeClient(undefined)).toBe('unknown');
    expect(normalizeClient('')).toBe('unknown');
    expect(normalizeClient('android')).toBe('unknown');
  });
});

// Release attribution (2026-08-13 analytics review): every event carries
// $lib_version = posthog-node, so without app_version a release cannot be
// measured — 1.4.1's capture work was unattributable for exactly this reason.
describe('normalizeAppVersion', () => {
  it('accepts a semver-shaped version', () => {
    expect(normalizeAppVersion('1.4.2')).toBe('1.4.2');
    expect(normalizeAppVersion('1.4')).toBe('1.4');
    expect(normalizeAppVersion('  1.4.2 ')).toBe('1.4.2');
  });

  // RC builds must stay taggable: a version-based rule is the only durable way
  // to exclude internal testing without hardcoding a hashed identity.
  it('accepts a bounded pre-release suffix', () => {
    expect(normalizeAppVersion('1.5.0-rc.1')).toBe('1.5.0-rc.1');
    expect(normalizeAppVersion('1.5.0-beta')).toBe('1.5.0-beta');
  });

  it('returns null when absent, so the property is omitted for older clients', () => {
    expect(normalizeAppVersion(undefined)).toBeNull();
    expect(normalizeAppVersion('')).toBeNull();
    expect(normalizeAppVersion(42)).toBeNull();
  });

  // The header is untrusted and lands in a PostHog property: arbitrary values
  // would let anyone blow up its cardinality and ruin version breakdowns.
  it('rejects anything that is not a short dotted-numeric version', () => {
    expect(normalizeAppVersion('9999.1')).toBeNull();
    expect(normalizeAppVersion('1')).toBeNull();
    expect(normalizeAppVersion('1.2.3.4')).toBeNull();
    expect(normalizeAppVersion('<script>')).toBeNull();
    expect(normalizeAppVersion('1.4.2-' + 'x'.repeat(50))).toBeNull();
    expect(normalizeAppVersion('1.4.2'.repeat(50))).toBeNull();
  });

  it('logs a rejected version instead of dropping it silently', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    normalizeAppVersion('not-a-version');
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('stays quiet when no version was sent at all', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    normalizeAppVersion(undefined);
    normalizeAppVersion('   ');
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('buildScanProperties (release attribution)', () => {
  it('includes app_version and model when provided', () => {
    const props = buildScanProperties({
      method: 'ocr', verdict: 'safe', appVersion: '1.4.2', model: 'some-model-id',
    });
    expect(props.app_version).toBe('1.4.2');
    expect(props.model).toBe('some-model-id');
  });

  it('omits both when absent, so old clients stay distinguishable', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe' });
    expect('app_version' in props).toBe(false);
    expect('model' in props).toBe(false);
  });

  it('carries app_version onto failures too', () => {
    const props = buildScanFailureProperties({ method: 'ocr', reason: 'ocr_failed', appVersion: '1.4.2' });
    expect(props.app_version).toBe('1.4.2');
  });
});

describe('anonId', () => {
  it('returns the same id for the same IP (stable)', () => {
    expect(anonId('203.0.113.7')).toBe(anonId('203.0.113.7'));
  });

  it('returns different ids for different IPs', () => {
    expect(anonId('203.0.113.7')).not.toBe(anonId('203.0.113.8'));
  });

  it('never returns the raw IP (privacy)', () => {
    expect(anonId('203.0.113.7')).not.toContain('203.0.113.7');
  });

  it('falls back to "anonymous" for a missing IP', () => {
    expect(anonId('')).toBe('anonymous');
    expect(anonId(null)).toBe('anonymous');
    expect(anonId(undefined)).toBe('anonymous');
  });
});

// Pre-release review 2026-07-27 #4: every scan response was serially blocked on
// a PostHog flush (up to the 2s shutdown cap when PostHog is degraded). On
// Vercel the flush must be handed to the request context's waitUntil so it
// completes after the response; without a context (local/dev) it is awaited as
// before so the event is still delivered.
describe('captureEvent flush scheduling', () => {
  const CTX_SYMBOL = Symbol.for('@vercel/request-context');
  const originalKey = process.env.POSTHOG_API_KEY;

  afterEach(() => {
    delete globalThis[CTX_SYMBOL];
    if (originalKey === undefined) delete process.env.POSTHOG_API_KEY;
    else process.env.POSTHOG_API_KEY = originalKey;
    posthogControl.shutdown = () => Promise.resolve();
    posthogControl.captured = [];
  });

  it('hands the flush to waitUntil instead of blocking the response', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test';
    const waitUntil = vi.fn();
    globalThis[CTX_SYMBOL] = { get: () => ({ waitUntil }) };

    await trackScan({ ip: '203.0.113.7', method: 'ocr', verdict: 'safe' });

    expect(posthogControl.captured).toHaveLength(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('resolves without waiting for the flush when a request context exists', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test';
    // A flush that never settles: with waitUntil the scan response must not
    // depend on it.
    posthogControl.shutdown = () => new Promise(() => {});
    const waitUntil = vi.fn();
    globalThis[CTX_SYMBOL] = { get: () => ({ waitUntil }) };

    await expect(
      trackScan({ ip: '203.0.113.7', method: 'ocr', verdict: 'safe' })
    ).resolves.toBeUndefined();
  }, 1000);

  it('awaits the flush when no request context is available (local/dev)', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test';
    let flushed = false;
    posthogControl.shutdown = async () => { flushed = true; };

    await trackScan({ ip: '203.0.113.7', method: 'ocr', verdict: 'safe' });

    expect(flushed).toBe(true);
  });
});

describe('trackScan (unconfigured)', () => {
  const original = process.env.POSTHOG_API_KEY;
  afterEach(() => {
    if (original === undefined) delete process.env.POSTHOG_API_KEY;
    else process.env.POSTHOG_API_KEY = original;
  });

  it('no-ops without throwing when POSTHOG_API_KEY is unset', async () => {
    delete process.env.POSTHOG_API_KEY;
    await expect(
      trackScan({ ip: '203.0.113.7', method: 'ocr', verdict: 'safe' })
    ).resolves.toBeUndefined();
  });
});

describe('timing properties (plans/weak-signal-upload-2026-08-28.md)', () => {
  // Nothing recorded where a scan's time went before this: on weak signal the
  // upload dominates, but the server leg (Vision + Opus) was only ever an
  // estimate — decision 002 accepted Opus latency pending scan-duration data.
  it('maps ocrMs / claudeMs / totalMs to snake_case scan properties', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe', ocrMs: 1210, claudeMs: 8400, totalMs: 9800 });
    expect(props).toMatchObject({ ocr_ms: 1210, claude_ms: 8400, total_ms: 9800 });
  });

  it('omits timing on a scan that has none (barcode path)', () => {
    const props = buildScanProperties({ method: 'barcode', verdict: 'safe' });
    expect(props).not.toHaveProperty('ocr_ms');
    expect(props).not.toHaveProperty('claude_ms');
    expect(props).not.toHaveProperty('total_ms');
  });

  it('records how long a cancelled attempt waited, and the OCR leg on server-side failures', () => {
    expect(buildScanFailureProperties({ method: 'ocr', reason: 'cancelled', elapsedMs: 31450 })).toMatchObject({
      elapsed_ms: 31450,
    });
    expect(buildScanFailureProperties({ method: 'ocr', reason: 'claude_error', ocrMs: 1300 })).toMatchObject({
      ocr_ms: 1300,
    });
  });

  it('omits elapsed_ms and ocr_ms from failures when unknown', () => {
    const props = buildScanFailureProperties({ method: 'barcode', reason: 'not_found' });
    expect(props).not.toHaveProperty('elapsed_ms');
    expect(props).not.toHaveProperty('ocr_ms');
  });
});

describe('barcode_recovery event (plans/barcode-recovery-2026-09-05.md §7)', () => {
  it('BARCODE_RECOVERY_EVENT is the stable event name "barcode_recovery"', () => {
    expect(BARCODE_RECOVERY_EVENT).toBe('barcode_recovery');
  });

  it('buildRecoveryProperties carries flow_id, reason, stage and the optional bounded fields', () => {
    const props = buildRecoveryProperties({
      flowId: '9f1c2c9e-3f0a-4d1b-8e6a-2b7f0c5d9e11',
      reason: 'missing_context',
      stage: 'result_displayed',
      resultMode: 'label',
      verdict: 'caution',
      confidence: 'low',
      platform: 'ios',
      appVersion: '1.5.0',
      country: 'US',
      region: 'MA',
      city: 'Boston',
    });
    expect(props).toEqual({
      flow_id: '9f1c2c9e-3f0a-4d1b-8e6a-2b7f0c5d9e11',
      reason: 'missing_context',
      stage: 'result_displayed',
      result_mode: 'label',
      verdict: 'caution',
      confidence: 'low',
      platform: 'ios',
      app_version: '1.5.0',
      $geoip_country_code: 'US',
      $geoip_subdivision_1_code: 'MA',
      $geoip_city_name: 'Boston',
    });
  });

  it('buildRecoveryProperties omits absent optionals and has no method — it is not a scan', () => {
    const props = buildRecoveryProperties({ flowId: 'f', reason: 'not_found', stage: 'shown', source: 'camera' });
    expect(props).toEqual({ flow_id: 'f', reason: 'not_found', stage: 'shown', source: 'camera' });
    expect(props).not.toHaveProperty('method');
  });

  describe('trackBarcodeRecovery', () => {
    const originalKey = process.env.POSTHOG_API_KEY;
    afterEach(() => {
      if (originalKey === undefined) delete process.env.POSTHOG_API_KEY;
      else process.env.POSTHOG_API_KEY = originalKey;
      posthogControl.captured = [];
    });

    it('no-ops without throwing when POSTHOG_API_KEY is unset', async () => {
      delete process.env.POSTHOG_API_KEY;
      await expect(trackBarcodeRecovery({ ip: '1.2.3.4', flowId: 'f', reason: 'not_found', stage: 'shown' })).resolves.toBeUndefined();
      expect(posthogControl.captured).toHaveLength(0);
    });

    it('captures a barcode_recovery event under the hashed IP, never the raw IP', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test';
      await trackBarcodeRecovery({ ip: '203.0.113.9', flowId: 'f', reason: 'not_found', stage: 'exited' });
      expect(posthogControl.captured).toHaveLength(1);
      const [ev] = posthogControl.captured;
      expect(ev.event).toBe('barcode_recovery');
      expect(ev.distinctId).toBe(anonId('203.0.113.9'));
      expect(ev.properties).toEqual({ flow_id: 'f', reason: 'not_found', stage: 'exited' });
      expect(JSON.stringify(ev)).not.toContain('203.0.113.9');
    });
  });
});

describe('review_prompt event (plans/review-prompt-visibility-2026-09-15.md)', () => {
  it('REVIEW_PROMPT_EVENT is the stable event name "review_prompt"', () => {
    expect(REVIEW_PROMPT_EVENT).toBe('review_prompt');
  });

  it('buildReviewPromptProperties carries stage plus platform, app version and geo', () => {
    const props = buildReviewPromptProperties({
      stage: 'requested',
      platform: 'ios',
      appVersion: '1.5.1',
      country: 'US',
      region: 'NY',
      city: 'Brooklyn',
    });
    expect(props).toEqual({
      stage: 'requested',
      platform: 'ios',
      app_version: '1.5.1',
      $geoip_country_code: 'US',
      $geoip_subdivision_1_code: 'NY',
      $geoip_city_name: 'Brooklyn',
    });
  });

  it('buildReviewPromptProperties omits absent optionals and has no method or verdict — it is not a scan', () => {
    const props = buildReviewPromptProperties({ stage: 'store_opened' });
    expect(props).toEqual({ stage: 'store_opened' });
    expect(props).not.toHaveProperty('method');
    expect(props).not.toHaveProperty('verdict');
  });

  describe('trackReviewPrompt', () => {
    const originalKey = process.env.POSTHOG_API_KEY;
    afterEach(() => {
      if (originalKey === undefined) delete process.env.POSTHOG_API_KEY;
      else process.env.POSTHOG_API_KEY = originalKey;
      posthogControl.captured = [];
    });

    it('no-ops without throwing when POSTHOG_API_KEY is unset', async () => {
      delete process.env.POSTHOG_API_KEY;
      await expect(trackReviewPrompt({ ip: '1.2.3.4', stage: 'requested' })).resolves.toBeUndefined();
      expect(posthogControl.captured).toHaveLength(0);
    });

    it('captures a review_prompt event under the hashed IP, never the raw IP', async () => {
      process.env.POSTHOG_API_KEY = 'phc_test';
      await trackReviewPrompt({ ip: '203.0.113.9', stage: 'store_opened' });
      expect(posthogControl.captured).toHaveLength(1);
      const [ev] = posthogControl.captured;
      expect(ev.event).toBe('review_prompt');
      expect(ev.distinctId).toBe(anonId('203.0.113.9'));
      expect(ev.properties).toEqual({ stage: 'store_opened' });
      expect(JSON.stringify(ev)).not.toContain('203.0.113.9');
    });
  });
});

describe('buildScanProperties (Jev fast path — decision 007)', () => {
  it('maps the engine, the fast path outcome and the barcode timings', () => {
    const props = buildScanProperties({
      method: 'barcode',
      verdict: 'unsafe',
      engine: 'jev',
      jevOutcome: 'settled_unsafe',
      jevVia: 'unsafe',
      jevMs: 182,
      lookupMs: 310,
      claudeMs: 2900,
      totalMs: 505,
    });
    expect(props).toMatchObject({
      engine: 'jev',
      jev_outcome: 'settled_unsafe',
      jev_via: 'unsafe',
      jev_ms: 182,
      lookup_ms: 310,
      claude_ms: 2900,
      total_ms: 505,
    });
  });

  it('omits them all when absent (JEV_MODE=off omits the jev_* fields; OCR has no engine)', () => {
    const props = buildScanProperties({ method: 'ocr', verdict: 'safe' });
    for (const k of ['engine', 'jev_outcome', 'jev_via', 'jev_ms', 'lookup_ms']) expect(props).not.toHaveProperty(k);
  });
});

describe('engine_audit (decision 007)', () => {
  it('is the stable event name "engine_audit"', () => {
    expect(ENGINE_AUDIT_EVENT).toBe('engine_audit');
  });

  it('maps every field to snake_case, keeping an explicit false', () => {
    const props = buildEngineAuditProperties({
      mode: 'full',
      jevVerdict: 'safe',
      claudeVerdict: 'caution',
      claudeCautionReason: 'may_contain',
      served: 'jev',
      agree: false,
      platform: 'ios',
      appVersion: '1.5.0',
      country: 'US',
      region: 'NY',
      city: 'Brooklyn',
    });
    expect(props).toEqual({
      mode: 'full',
      jev_verdict: 'safe',
      claude_verdict: 'caution',
      claude_caution_reason: 'may_contain',
      served: 'jev',
      agree: false,
      platform: 'ios',
      app_version: '1.5.0',
      $geoip_country_code: 'US',
      $geoip_subdivision_1_code: 'NY',
      $geoip_city_name: 'Brooklyn',
    });
  });

  it('omits agree and the caution reason when absent (a failed Claude audit has no agreement)', () => {
    const props = buildEngineAuditProperties({ mode: 'unsafe', jevVerdict: 'unsafe', claudeVerdict: 'error', served: 'jev' });
    expect(props).toEqual({ mode: 'unsafe', jev_verdict: 'unsafe', claude_verdict: 'error', served: 'jev' });
  });

  it('never records a product, barcode or explanation, even if a caller passes one', () => {
    const props = buildEngineAuditProperties({
      mode: 'full', jevVerdict: 'safe', claudeVerdict: 'safe', served: 'jev', agree: true,
      barcode: '0012345678905', product_name: 'Crackers', explanation: 'Lists wheat',
    });
    expect(JSON.stringify(props)).not.toMatch(/0012345678905|Crackers|wheat/);
  });
});

describe('trackEngineAudit and runAfterResponse (off the response path)', () => {
  const CTX_SYMBOL = Symbol.for('@vercel/request-context');
  const originalKey = process.env.POSTHOG_API_KEY;

  afterEach(() => {
    delete globalThis[CTX_SYMBOL];
    if (originalKey === undefined) delete process.env.POSTHOG_API_KEY;
    else process.env.POSTHOG_API_KEY = originalKey;
    posthogControl.shutdown = () => Promise.resolve();
    posthogControl.captured = [];
  });

  it('trackEngineAudit awaits its own flush even inside a request context (it already runs in waitUntil)', async () => {
    process.env.POSTHOG_API_KEY = 'phc_test';
    let flushed = false;
    posthogControl.shutdown = async () => { flushed = true; };
    const waitUntil = vi.fn();
    globalThis[CTX_SYMBOL] = { get: () => ({ waitUntil }) };

    await trackEngineAudit({ ip: '203.0.113.7', mode: 'shadow', jevVerdict: 'safe', claudeVerdict: 'safe', served: 'claude', agree: true });

    expect(flushed).toBe(true);
    expect(waitUntil).not.toHaveBeenCalled();
    expect(posthogControl.captured[0]).toMatchObject({ event: 'engine_audit', properties: { served: 'claude' } });
  });

  it('runAfterResponse hands the work to waitUntil when a request context exists', async () => {
    const waitUntil = vi.fn();
    globalThis[CTX_SYMBOL] = { get: () => ({ waitUntil }) };
    runAfterResponse(Promise.resolve('done'));
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await expect(waitUntil.mock.calls[0][0]).resolves.toBe('done');
  });

  it('runAfterResponse warns when it runs on Vercel without a request context (the work may be cut off)', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const savedVercel = process.env.VERCEL;
    try {
      process.env.VERCEL = '1';
      runAfterResponse(Promise.resolve());
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/no request context/));
      warn.mockClear();
      delete process.env.VERCEL;
      runAfterResponse(Promise.resolve());
      expect(warn).not.toHaveBeenCalled();
    } finally {
      if (savedVercel === undefined) delete process.env.VERCEL;
      else process.env.VERCEL = savedVercel;
      warn.mockRestore();
    }
  });

  it('runAfterResponse swallows a failure (logged), with or without a context', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const waitUntil = vi.fn();
    globalThis[CTX_SYMBOL] = { get: () => ({ waitUntil }) };
    runAfterResponse(Promise.reject(new Error('boom')));
    await expect(waitUntil.mock.calls[0][0]).resolves.toBeUndefined();

    delete globalThis[CTX_SYMBOL];
    runAfterResponse(Promise.reject(new Error('boom again')));
    await new Promise((r) => setTimeout(r, 0));
    expect(error).toHaveBeenCalledTimes(2);
    error.mockRestore();
  });
});

describe('primary_empty (USDA fall-through)', () => {
  it('records a known outcome and nothing else', () => {
    const props = (primaryEmpty) => buildScanProperties({ method: 'barcode', verdict: 'safe', primaryEmpty });
    for (const outcome of ['rescued', 'blocked', 'no_match', 'withheld', 'incomplete', 'unsupported', 'no_key']) {
      expect(props(outcome)).toMatchObject({ primary_empty: outcome });
    }
    expect(props(true)).not.toHaveProperty('primary_empty');
    expect(props('012345678905')).not.toHaveProperty('primary_empty');
    expect(props(undefined)).not.toHaveProperty('primary_empty');
  });
});
