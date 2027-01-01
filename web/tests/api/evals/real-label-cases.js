/**
 * Live eval cases from real packs (issue #58): the Vision reads in
 * tests/fixtures/real-french-label-ocr.json that carry a `verdict`. The other
 * case files are synthetic and tidy; these have the lost accents, dropped
 * colons, shuffled lines and nutrition tables of a real French or bilingual
 * Canadian label. `expect`/`reason` mean what they do in gf-claim-cases.js, and
 * judge Claude's answer only: the ingredient-list gate runs after it and is
 * pinned on the same reads in analyze.test.js.
 */
import { readFileSync } from 'node:fs';

const { cases } = JSON.parse(readFileSync(new URL('../../fixtures/real-french-label-ocr.json', import.meta.url), 'utf8'));

export const REAL_LABEL_CASES = cases
  .filter((c) => c.verdict)
  .map(({ id, verdict, reason, why, text }) => ({ id, expect: verdict, ...(reason && { reason }), why, ocrText: text }));
