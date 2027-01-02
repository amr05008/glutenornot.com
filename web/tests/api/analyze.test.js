import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { inspect } from 'node:util';

// Replace the analytics senders with spies so handler tests can assert on what
// gets tracked without ever talking to PostHog. Everything else stays real.
vi.mock('../../../api/_analytics.js', async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, trackScan: vi.fn(), trackScanFailure: vi.fn() };
});

import handler, {
  normalizeMode,
  applySafeVerdictFloor,
  MIN_OCR_CHARS_FOR_SAFE,
  checkIngredientList,
  applyIngredientListGate,
  retakeReasonFor,
  hasHeadingWord,
  parseClaudeResponse,
  analyzeWithClaude,
  detectGlutenFreeClaim,
  performOCR,
  checkRateLimit,
  incrementRateLimit,
  formatTimeRemaining,
  CLAUDE_PROMPT,
  RATE_LIMIT,
  RATE_LIMIT_WINDOW,
  _setRateLimitMap,
  _getRateLimitMap
} from '../../../api/analyze.js';
import { trackScan, trackScanFailure } from '../../../api/_analytics.js';
import { CLAUDE_MODEL } from '../../../api/_utils.js';
import fixtures from '../fixtures/claude-responses.json';
import { GF_CLAIM_CASES } from './evals/gf-claim-cases.js';
import { CALIBRATION_CASES } from './evals/calibration-cases.js';
import realLabelOcr from '../fixtures/real-label-ocr.json';
import realFrenchLabelOcr from '../fixtures/real-french-label-ocr.json';

describe('parseClaudeResponse', () => {
  it('extracts correctly structured response from valid JSON', () => {
    const result = parseClaudeResponse(fixtures.valid_unsafe.input);
    expect(result).toEqual(fixtures.valid_unsafe.expected);
  });

  it('extracts JSON when surrounded by extra text', () => {
    const result = parseClaudeResponse(fixtures.valid_with_surrounding_text.input);
    expect(result).toEqual(fixtures.valid_with_surrounding_text.expected);
  });

  it('fills defaults for missing optional fields', () => {
    const result = parseClaudeResponse(fixtures.missing_optional_fields.input);
    expect(result).toEqual(fixtures.missing_optional_fields.expected);
  });

  // Pre-release review 2026-07-27 #5: a non-standard verdict normalizes to
  // caution but KEEPS the rest of the analysis (matching the barcode parser),
  // instead of discarding it for the generic "Unable to fully analyze" fallback.
  it('normalizes an invalid verdict to caution, keeping the analysis', () => {
    const result = parseClaudeResponse(fixtures.invalid_verdict_value.input);
    expect(result).toEqual(fixtures.invalid_verdict_value.expected);
  });

  it('normalizes a cased verdict instead of discarding a complete analysis', () => {
    const result = parseClaudeResponse(JSON.stringify({
      verdict: 'Safe',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'No gluten ingredients found.',
      confidence: 'high',
    }));
    expect(result.verdict).toBe('safe');
    expect(result.explanation).toBe('No gluten ingredients found.');
    expect(result.confidence).toBe('high');
  });

  it('maps a WARNING verdict to caution, keeping flagged ingredients', () => {
    const result = parseClaudeResponse(JSON.stringify({
      verdict: 'WARNING',
      flagged_ingredients: ['malt extract'],
      allergen_warnings: [],
      explanation: 'Contains malt extract.',
      confidence: 'medium',
    }));
    expect(result.verdict).toBe('caution');
    expect(result.flagged_ingredients).toEqual(['malt extract']);
    expect(result.explanation).toBe('Contains malt extract.');
  });

  it('falls back to caution when no JSON found', () => {
    const result = parseClaudeResponse(fixtures.no_json_found.input);
    expect(result).toEqual(fixtures.no_json_found.expected);
  });

  it('falls back to caution for malformed JSON', () => {
    const result = parseClaudeResponse(fixtures.malformed_json.input);
    expect(result).toEqual(fixtures.malformed_json.expected);
  });

  it('falls back to caution for empty response', () => {
    const result = parseClaudeResponse(fixtures.empty_response.input);
    expect(result).toEqual(fixtures.empty_response.expected);
  });

  it('parses structured menu response with menu_items array', () => {
    const result = parseClaudeResponse(fixtures.valid_menu_response.input);
    expect(result).toEqual(fixtures.valid_menu_response.expected);
    expect(result.mode).toBe('menu');
    expect(result.menu_items).toHaveLength(6);
  });

  it('normalizes invalid verdicts and filters items missing name', () => {
    const result = parseClaudeResponse(fixtures.menu_with_invalid_items.input);
    expect(result).toEqual(fixtures.menu_with_invalid_items.expected);
    expect(result.menu_items).toHaveLength(2);
    expect(result.menu_items[0].name).toBe('Good Item');
    expect(result.menu_items[1].name).toBe('Bad Item');
    expect(result.menu_items[1].verdict).toBe('caution');
  });

  it('defaults mode to label when not specified', () => {
    const result = parseClaudeResponse(fixtures.valid_unsafe.input);
    expect(result.mode).toBe('label');
  });

  it('normalizes capitalized mode to lowercase', () => {
    const result = parseClaudeResponse(fixtures.menu_with_capitalized_mode.input);
    expect(result).toEqual(fixtures.menu_with_capitalized_mode.expected);
    expect(result.mode).toBe('menu');
    expect(result.menu_items).toHaveLength(1);
  });

  it('preserves detected_language for Spanish label response', () => {
    const result = parseClaudeResponse(fixtures.spanish_label_unsafe.input);
    expect(result).toEqual(fixtures.spanish_label_unsafe.expected);
    expect(result.detected_language).toBe('es');
    expect(result.flagged_ingredients).toContain('harina de trigo (wheat flour)');
    expect(result.flagged_ingredients).toContain('cebada (barley)');
  });

  it('preserves detected_language for safe Spanish label', () => {
    const result = parseClaudeResponse(fixtures.spanish_label_safe.input);
    expect(result).toEqual(fixtures.spanish_label_safe.expected);
    expect(result.detected_language).toBe('es');
    expect(result.verdict).toBe('safe');
  });

  it('preserves detected_language for Spanish menu response', () => {
    const result = parseClaudeResponse(fixtures.spanish_menu_response.input);
    expect(result).toEqual(fixtures.spanish_menu_response.expected);
    expect(result.detected_language).toBe('es');
    expect(result.mode).toBe('menu');
    expect(result.menu_items).toHaveLength(4);
    expect(result.menu_items[0].name).toBe('Ensalada Mixta');
  });

  it('omits detected_language when not present in response', () => {
    const result = parseClaudeResponse(fixtures.english_label_no_language.input);
    expect(result).toEqual(fixtures.english_label_no_language.expected);
    expect(result.detected_language).toBeUndefined();
  });

  it('keeps a valid caution_reason on a label caution', () => {
    const r = parseClaudeResponse(JSON.stringify({ mode: 'label', verdict: 'caution', caution_reason: 'oats', explanation: 'Contains oats.' }));
    expect(r.caution_reason).toBe('oats');
  });

  it('never passes an unknown caution_reason through, and drops one on a safe verdict', () => {
    expect(parseClaudeResponse(JSON.stringify({ mode: 'label', verdict: 'caution', caution_reason: 'vibes' })).caution_reason).toBe('other');
    expect(parseClaudeResponse(JSON.stringify({ mode: 'label', verdict: 'safe', caution_reason: 'oats' }))).not.toHaveProperty('caution_reason');
  });

  it('gives menus no caution_reason', () => {
    const r = parseClaudeResponse(JSON.stringify({ mode: 'menu', verdict: 'caution', caution_reason: 'oats', menu_items: [{ name: 'Pan', verdict: 'unsafe' }] }));
    expect(r).not.toHaveProperty('caution_reason');
  });
});

// Safety floor (2026-08-13 analytics review): on 2026-07-19 a 3-character OCR
// read came back "safe". Every other sub-threshold read degraded to caution on
// its own, so this is a missing floor, not a calibration problem — and "safe"
// is the word a celiac acts on.
describe('applySafeVerdictFloor', () => {
  const safeLabel = () => ({
    mode: 'label',
    verdict: 'safe',
    flagged_ingredients: [],
    allergen_warnings: [],
    explanation: 'Good news! This product contains no gluten ingredients.',
    confidence: 'low',
  });

  it('floors a "safe" verdict to caution when almost no text was extracted', () => {
    const result = applySafeVerdictFloor(safeLabel(), 3);
    expect(result.verdict).toBe('caution');
    expect(result.confidence).toBe('low');
    expect(result.explanation).not.toContain('Good news');
  });

  it('marks a floored label as incomplete', () => {
    expect(applySafeVerdictFloor(safeLabel(), 3).caution_reason).toBe('incomplete');
  });

  it('leaves a "safe" verdict alone at the threshold', () => {
    const result = applySafeVerdictFloor(safeLabel(), MIN_OCR_CHARS_FOR_SAFE);
    expect(result.verdict).toBe('safe');
    expect(result.explanation).toContain('Good news');
  });

  it('never upgrades: an unsafe verdict on a tiny read stays unsafe', () => {
    const result = applySafeVerdictFloor({ ...safeLabel(), verdict: 'unsafe' }, 3);
    expect(result.verdict).toBe('unsafe');
  });

  it('keeps a caution verdict and its explanation untouched', () => {
    const analysis = { ...safeLabel(), verdict: 'caution', explanation: 'Contains oats.' };
    const result = applySafeVerdictFloor(analysis, 3);
    expect(result.verdict).toBe('caution');
    expect(result.explanation).toBe('Contains oats.');
  });

  // A per-item "safe" badge on a menu is acted on exactly like the overall
  // verdict, so it gets the same floor.
  it('floors safe menu_items on a near-empty menu read', () => {
    const result = applySafeVerdictFloor({
      mode: 'menu',
      verdict: 'caution',
      menu_items: [
        { name: 'Ensalada', verdict: 'safe', notes: 'No gluten ingredients listed' },
        { name: 'Pan', verdict: 'unsafe', notes: 'Bread' },
      ],
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: '1 item looks safe.',
      confidence: 'medium',
    }, 20);
    expect(result.menu_items[0].verdict).toBe('caution');
    expect(result.menu_items[1].verdict).toBe('unsafe');
    expect(result.confidence).toBe('low');
  });

  it('is a no-op when ocr_chars is unknown', () => {
    expect(applySafeVerdictFloor(safeLabel(), undefined).verdict).toBe('safe');
  });

  // parseClaudeResponse only sanitises menu_items when mode === 'menu', so a
  // label response carrying that array arrives here unfiltered. A throw in the
  // safety path would turn the scan into a 500.
  it('survives a junk menu_items array on a label response', () => {
    const result = applySafeVerdictFloor(
      { ...safeLabel(), mode: 'label', menu_items: [null, undefined, { name: 'x', verdict: 'safe' }] },
      20,
    );
    expect(result.verdict).toBe('caution');
    expect(result.menu_items[2].verdict).toBe('caution');
  });

  it('tells a menu scan to reframe the menu, not an ingredient list', () => {
    const result = applySafeVerdictFloor(
      { mode: 'menu', verdict: 'safe', menu_items: [], explanation: 'All items look safe.', confidence: 'low' },
      20,
    );
    expect(result.explanation).toContain('menu');
  });
});

// Cut-off labels (jev-sandbox experiments 04/05, 2026-09-18): with half the
// ingredient list out of frame, Claude called 39 of 600 gluten labels "safe" —
// every one because the cut had removed the gluten word. Flour is usually
// listed first, so a missing start is the worst case. A label may only come
// back "safe" when the text shows where the list starts (a heading) and that
// it ends (a full stop after the heading).
describe('checkIngredientList', () => {
  it('passes a complete list with a heading and a closing full stop', () => {
    expect(checkIngredientList('INGREDIENTS: Whole grain brown rice, sunflower oil, sea salt.\nNET WT 4.9 OZ')).toBeNull();
  });

  it('flags a list whose start (and heading) was cut off', () => {
    expect(checkIngredientList('sugar, palm oil, cocoa, salt, natural flavor.\nCONTAINS: MILK.')).toBe('no_heading');
  });

  it('flags a list with a heading but no full stop after it (end cut off)', () => {
    expect(checkIngredientList('INGREDIENTS: Rice, sugar, salt, cocoa butter, whole milk powder, emuls')).toBe('no_end');
  });

  it('does not count a decimal or a numbered colour as the end of the list', () => {
    expect(checkIngredientList('INGREDIENTS: Rice 4.9%, sugar, salt, cocoa')).toBe('no_end');
    expect(checkIngredientList('INGREDIENTS: Rice, sugar, colour (FD&C Yellow No. 5), cocoa')).toBe('no_end');
  });

  it('ignores a full stop that sits before the heading', () => {
    expect(checkIngredientList('Store in a cool, dry place.\nINGREDIENTS: Rice, sugar, salt, cocoa')).toBe('no_end');
  });

  // IMG_6210: a bioengineered-food disclosure mentions "ingredients" in prose.
  it('does not treat "ingredients" in running prose as a heading', () => {
    expect(checkIngredientList('Contains bioengineered food ingredients. The ingredients from corn and sugar are GE.')).toBe('no_heading');
  });

  // Grocery-site screenshots put the heading on a line of its own.
  it('accepts a heading on a line of its own, without a colon', () => {
    expect(checkIngredientList('Description Nutrition\nIngredients\nPeanuts, sugar, salt.')).toBeNull();
  });

  // IMG_6209: Vision emitted a fragment of the list above its heading.
  it('accepts a heading that is not the first line of the read', () => {
    expect(checkIngredientList('GLUTEN FREE\nSugar, Brown Rice\nINGREDIENTS: Fig Paste, Cane\nRice Syrup, Sea Salt.\nDISTRIBUTED BY EXAMPLE')).toBeNull();
  });

  it.each([
    ['French, space before the colon', 'Ingrédients : riz, sucre, sel.'],
    ['Spanish', 'INGREDIENTES: Patatas, aceite de girasol, sal.'],
    ['Italian', 'Ingredienti: riso, zucchero, sale.'],
    ['Dutch', 'INGREDIËNTEN: aardappelen, zonnebloemolie, zout.'],
    ['German', 'Zutaten: Reis, Zucker, Salz.'],
    ['Portuguese', 'Ingredientes: arroz, açúcar, sal.'],
    ['Swedish', 'Ingredienser: ris, socker, salt.'],
    ['Polish (uppercase Ł)', 'SKŁADNIKI: ryż, cukier, sól.'],
    ['OCR reading the capital I as a lowercase l', 'lNGREDIENTS: Rice, sugar, salt.'],
    ['singular heading on a one-ingredient product', 'INGREDIENT: Almonds.'],
  ])('recognises the heading: %s', (_label, text) => {
    expect(checkIngredientList(text)).toBeNull();
  });

  // PR #31 grill: a grocery site's own truncation marker is not the end of the list.
  it('does not count an ellipsis as the end of the list', () => {
    expect(checkIngredientList('Ingredients\nWater, cane sugar, natural flavors, natu...\nShow more')).toBe('no_end');
    expect(checkIngredientList('Ingredients\nWater, cane sugar, natural flavors, natu…\nShow more')).toBe('no_end');
  });

  it('does not count a dot inside a word or before a comma as the end', () => {
    expect(checkIngredientList('INGREDIENTS: Rice, vanilla ext., salt, see www.acmefoods.com')).toBe('no_end');
  });

  it('counts a full stop at a line end even when the next line starts with a number', () => {
    expect(checkIngredientList('INGREDIENTS: Rice, sugar, sea salt.\n12 OZ (340g)')).toBeNull();
    expect(checkIngredientList('Zutaten: Reis, Zucker, Salz.\n14.10.2026')).toBeNull();
  });

  // Decision 005 T1: an allergen statement does not end a list; only a
  // line-ending full stop does. Four review rounds each found a new way for a
  // "contains" line to let a cut list through (in-list wording in seven
  // languages, quantity phrasing, brackets OCR drops), while every complete
  // real read ends in a full stop anyway. The cost: a complete list with no
  // full stop anywhere after it is held at caution, and the copy asks for the
  // line below.
  it.each([
    'INGREDIENTS: Almonds, sea salt\nCONTAINS: TREE NUTS (ALMONDS)',
    'Ingrédients : riz, sucre, sel\nPeut contenir des traces de lait',
    'INGREDIËNTEN: rijst, suiker, zout\nKan sporen van melk bevatten',
    'INGREDIENTS: Corn, sunflower oil, salt. CONTAINS: MILK',
    'Zutaten: Reis, Soja\nEnthält: Soja',
    'INGREDIENTS: Rice, whey\nALLERGY WARNING: CONTAINS MILK',
  ])('does not take an allergen statement for the end: %s', (text) => {
    expect(checkIngredientList(text)).toBe('no_end');
  });

  it('passes a complete list once the line below it (with its full stop) is in frame', () => {
    expect(checkIngredientList('INGREDIENTS: Almonds, sea salt\nCONTAINS: TREE NUTS (ALMONDS).')).toBeNull();
    expect(checkIngredientList('INGREDIENTS: Corn, sunflower oil, salt. CONTAINS: MILK\nDistributed by Example Foods Co.')).toBeNull();
  });

  it('does not treat a mid-list "contains 2% or less of" line as the end', () => {
    expect(checkIngredientList('INGREDIENTS: Rice, sugar\nCONTAINS 2% OR LESS OF: salt, cocoa')).toBe('no_end');
    expect(checkIngredientList('INGREDIENTS: Rice, sugar\nContains less than 2% of salt, cocoa')).toBe('no_end');
  });

  // PR #31 grill: after a top cut, a component or in-list heading must not
  // stand in for the real one.
  it('does not accept a heading with other words before it on its line', () => {
    expect(checkIngredientList('whey, milkfat, salt\nCHEESE SAUCE MIX INGREDIENTS: whey, salt.')).toBe('no_heading');
    expect(checkIngredientList('sugar, cocoa\nCONTAINS 2% OR LESS OF THE FOLLOWING INGREDIENTS: salt.')).toBe('no_heading');
    expect(checkIngredientList('Key ingredient: quinoa.')).toBe('no_heading');
  });

  it('accepts a heading after a two-letter language code', () => {
    expect(checkIngredientList('DE Zutaten: Reis, Zucker, Salz.')).toBeNull();
    expect(checkIngredientList('NL: Ingrediënten: rijst, suiker, zout.')).toBeNull();
    expect(checkIngredientList('(FR) Ingrédients : riz, sucre, sel.')).toBeNull();
  });

  it('does not treat front-of-pack wording split onto its own line as a heading', () => {
    expect(checkIngredientList('SIMPLE\nINGREDIENTS\nGLUTEN FREE\nNET WT 5 OZ. Made in U.S.A.')).toBe('no_heading');
  });

  it.each([
    ['OCR reading a middle I as l', 'INGREDlENTS: Rice, sugar, salt.'],
    ['OCR reading the colon as a semicolon', 'INGREDIENTS; Rice, sugar, salt.'],
    ['Polish "Skład"', 'Skład: ryż, cukier, sól.'],
    ['Turkish dotted capital İ', 'İÇİNDEKİLER: pirinç, şeker, tuz.'],
    ['Greek capitals without the accent', 'ΣΥΣΤΑΤΙΚΑ: ρύζι, ζάχαρη, αλάτι.'],
    ['Finnish "Ainekset"', 'Ainekset: riisi, sokeri, suola.'],
    ['Bulgarian', 'Съставки: ориз, захар, сол.'],
    ['Serbian Cyrillic', 'Састојци: пиринач, шећер, со.'],
  ])('recognises the heading too: %s', (_label, text) => {
    expect(checkIngredientList(text)).toBeNull();
  });

  // PR #31 Opus grill: only a full stop that ends a line counts, so an
  // abbreviation inside the part of a cut list that survived doesn't.
  it.each([
    'INGREDIENTS: U.S. grown rice, sugar, cocoa, whole mi',
    'INGREDIENTS: citric acid, vit. C, natural flavor, colo',
    'Zutaten: Fett (Palm, Raps bzw. Sonnenblume), Kakao, Emul',
    'INGREDIENTS: apple juice conc., sugar, natural flavo',
    'INGREDIENTS: rice, sugar, cocoa, salt, natu\nDist. by Acme Foods Inc',
  ])('does not count an abbreviation in a cut list as its end: %s', (text) => {
    expect(checkIngredientList(text)).toBe('no_end');
  });

  // A complete first list must not vouch for a cut second one.
  it('checks every list on a two-product frame', () => {
    expect(checkIngredientList('INGREDIENTS: Rice, sugar, salt.\nINGREDIENTS: Corn, sunflower oil, natu')).toBe('no_end');
    expect(checkIngredientList('INGREDIENTS: Rice, sugar, salt.\nINGREDIENTS: Corn, sunflower oil, sea salt.')).toBeNull();
  });

  // Canadian packs print both languages on one heading.
  it('accepts a bilingual heading', () => {
    expect(checkIngredientList('INGREDIENTS / INGRÉDIENTS : Riz, sucre, sel / rice, sugar, salt.')).toBeNull();
    expect(checkIngredientList('Ingredients/Ingrédients: rice, sugar, salt.')).toBeNull();
  });

  it.each([
    ['OCR reading a middle I as 1', 'INGRED1ENTS: Rice, sugar, salt.'],
    ['Lithuanian', 'Sudedamosios dalys: ryžiai, cukrus, druska.'],
    ['Latvian', 'Sastāvdaļas: rīsi, cukurs, sāls.'],
    ['Estonian', 'Koostisosad: riis, suhkur, sool.'],
    ['Maltese', 'Ingredjenti: ross, zokkor, melħ.'],
    ['Vietnamese', 'Thành phần: gạo, đường, muối.'],
    ['Indonesian', 'Komposisi: beras, gula, garam.'],
    ['Thai', 'ส่วนประกอบ: ข้าว, น้ำตาล, เกลือ.'],
    ['Korean long form', '원재료명 및 함량: 쌀, 설탕, 소금.'],
  ])('recognises the heading as well: %s', (_label, text) => {
    expect(checkIngredientList(text)).toBeNull();
  });

  // The live evals call analyzeWithClaude directly, so the gate never runs on
  // them; this keeps every label the evals expect "safe" passing it for free.
  it.each([...GF_CLAIM_CASES, ...CALIBRATION_CASES].filter((c) => c.expect === 'safe').map((c) => [c.id, c.ocrText]))(
    'passes eval case %s, which the evals expect to be safe',
    (_id, ocrText) => {
      expect(checkIngredientList(ocrText)).toBeNull();
    },
  );

  // In-list "contains" wording that wraps onto a line start never ends a list.
  // Trivially true since decision 005 T1 (no allergen-statement end marker);
  // kept as the guard if T1 is ever turned back on.
  it.each([
    'INGREDIENTS: Potato chips, vegetable oil\n(CONTAINS ONE OR MORE OF THE FOLLOWING: CORN, SOYBEAN',
    'INGREDIENTS: Rice, sugar\nCONTAINS ONE OR MORE OF: salt, cocoa',
    'INGREDIENTS: Rice, sugar\nCONTAINS: 2% OR LESS OF salt, cocoa',
    'INGREDIENTS: Rice, sugar\nCONTAINS TWO PERCENT OR LESS OF salt',
    'INGREDIENTES: arroz, azúcar, suero\n(contiene leche), cacao, sa',
    'Zutaten: Reis, Zucker, Molke\n(enthält Milch), Kakao, Sa',
  ])('does not take in-list "contains" wording for the end: %s', (text) => {
    expect(checkIngredientList(text)).toBe('no_end');
  });

  it.each([
    ['a heading after a sentence on the same line', 'Keep refrigerated. INGREDIENTS: Rice, sugar, salt.'],
    ['a bilingual heading split by a dash', 'INGREDIENTS - INGRÉDIENTS : Riz, sucre, sel.'],
    ['an Arabic heading above a list with Arabic commas', 'المكونات\nأرز، سكر، ملح.'],
    ['a doubled full stop from OCR', 'INGREDIENTS: Rice, sugar, salt..'],
  ])('recognises %s', (_label, text) => {
    expect(checkIngredientList(text)).toBeNull();
  });

  it('does not take any two letters for a language code', () => {
    expect(checkIngredientList('sugar, cocoa, salt\nOF INGREDIENTS: salt.')).toBe('no_heading');
  });

  // Real Google Vision reads of the maintainer's own label photos, complete and
  // cropped (fixture header says how they were made). Synthetic strings can't
  // show what OCR actually emits; these do.
  it.each(realLabelOcr.cases.map((c) => [c.id, c.capture, c.expect, c.text]))(
    'real read %s (%s) → %s',
    (_id, _capture, expected, text) => {
      expect(checkIngredientList(text)).toBe(expected);
    },
  );

  // Issue #58: French and bilingual Canadian packs. These pin what the gate does
  // today. A whole label it holds back is a miss to fix: change its `expect` to
  // null with the fix. A cut one must never pass.
  it.each(realFrenchLabelOcr.cases.map((c) => [c.id, c.capture, c.expect, c.text]))(
    'real French or Canadian read %s (%s) → %s',
    (_id, _capture, expected, text) => {
      expect(checkIngredientList(text)).toBe(expected);
    },
  );

  it('never passes a French or Canadian read whose photo cuts the list', () => {
    const cut = realFrenchLabelOcr.cases.filter((c) => !c.complete);
    expect(cut).toHaveLength(2);
    for (const c of cut) expect(checkIngredientList(c.text), c.id).not.toBeNull();
  });

  // PR #31 Opus re-grill 2 (red C): a heading after a full stop mid-line must
  // not swallow the previous list's closing full stop — one-paragraph bilingual
  // and multi-language packs run exactly like this.
  it.each([
    'INGREDIENTS: rice, sugar, salt. INGRÉDIENTS : riz, sucre, sel.',
    'INGREDIENTS: rice, sugar, milk. CONTAINS: MILK. INGRÉDIENTS : riz, sucre, lait. CONTIENT : LAIT.',
    'GB Ingredients: rice, sugar, salt. FR Ingrédients : riz, sucre, sel. DE Zutaten: Reis, Zucker, Salz.',
  ])('passes a complete one-paragraph multi-language label: %s', (text) => {
    expect(checkIngredientList(text)).toBeNull();
  });

  it('still flags a cut second list in a one-paragraph bilingual label', () => {
    expect(checkIngredientList('INGREDIENTS: rice, sugar, salt. INGRÉDIENTS : riz, sucre, s')).toBe('no_end');
  });

  // In-list "contains" wording in any language never ends a list — the T1
  // guard for other languages.
  it.each([
    'Ingredientes: arroz, aceite\nContiene menos de 2% de sal, cacao',
    'Ingrédients : riz, huile\nContient moins de 2 % de sel, cacao',
    'Ingredienti: riso, olio\ncontiene meno del 2% di sale, cacao',
    'Ingrediënten: rijst, olie\nbevat minder dan 2% zout, cacao',
    'Zutaten: Reis, Öl\nenthält weniger als 2% Salz, Kakao',
    'Ingredientes: arroz, aceite vegetal\ncontiene uno o más de: girasol, colza',
    'Ingrédients : riz, huile végétale\ncontient une ou plusieurs de : tournesol, colza',
    'INGREDIENTS: Rice, vegetable oil\nCONTAINS ONE OF THE FOLLOWING: CANOLA, SUNFLOWER',
    'INGREDIENTS: Rice, vegetable oil\nCONTAINS CANOLA AND/OR SUNFLOWER OIL, salt',
    'INGREDIENTS: Rice, sugar\nCONTAINS; salt, cocoa',
    'INGREDIENTS: Rice, sugar\nCONTAINS ≤2% salt, cocoa',
    'INGREDIENTS: Rice, vegetable oil\nmay contain one or more of the following: canola, soybean',
    'Zutaten: Zucker, Emulgator Lecithine (Raps,\nenthält Soja), Kakao, Sa',
  ])('does not take in-list wording for the end: %s', (text) => {
    expect(checkIngredientList(text)).toBe('no_end');
  });

  // Re-grill 3 (yellow B): in-list wording that wraps onto a line start never
  // ends a list — bracketed "contains", allergen badges, "may also contain".
  it.each([
    'INGREDIENTS: SUGAR, CHOCOLATE (SUGAR, COCOA BUTTER,\ncontains milk and\nsoy), SALT, COCO',
    'Zutaten: Zucker, Schokolade (Zucker, Kakaobutter,\nenthält Milch und\nSoja), Salz, Kak',
    'INGREDIENTS: Rice, sugar, cocoa, natu\nALLERGEN FREE',
    'INGREDIENTS: Rice, sugar, cocoa, natu\nAllergen-friendly recipe',
    'INGREDIENTS: Rice, vegetable oil\nMAY ALSO CONTAIN CANOLA OIL, SUGAR, COCO',
    'Ingredientes: arroz, aceite\nContiene: menos del 2% de sal, cacao',
  ])('does not take this for the end either: %s', (text) => {
    expect(checkIngredientList(text)).toBe('no_end');
  });

  // Bottom-cut sweep on real layouts (PR #31 re-grill 5): cut each complete
  // real read after every line of its ingredient list (line ranges read off
  // the fixture text) and run the gate. The cuts that pass are the known
  // leaks, named, so a change to the end rule shows what it opens or closes on
  // real OCR rather than on synthetic strings.
  const REAL_LIST_LINES = {
    IMG_6207: [[7, 12]],
    IMG_6208: [[59, 65], [80, 82]],
    IMG_6209: [[38, 44]],
    IMG_6210: [[63, 68]],
    IMG_6212: [[42, 52]],
  };
  it('catches bottom cuts of real lists except the known full-stop leaks', () => {
    const passed = [];
    let cuts = 0;
    for (const [id, lists] of Object.entries(REAL_LIST_LINES)) {
      const lines = realLabelOcr.cases.find((c) => c.id === id).text.split('\n');
      for (const [first, last] of lists) {
        for (let k = first; k < last; k += 1) {
          cuts += 1;
          if (checkIngredientList(lines.slice(0, k + 1).join('\n')) === null) passed.push(`${id}@${k}`);
        }
      }
    }
    expect(cuts).toBe(34);
    // IMG_6207@10/@11: the lines end "(E102)." / "(E129)." mid-list (OCR read
    // the commas as full stops). IMG_6209@43: Vision emitted the list's
    // closing "…Baking Soda." line above its "Grain Oats, …" line.
    expect(passed).toEqual(['IMG_6207@10', 'IMG_6207@11', 'IMG_6209@43']);
  });

  it('treats a missing or non-string read as having no heading', () => {
    expect(checkIngredientList(undefined)).toBe('no_heading');
    expect(checkIngredientList('')).toBe('no_heading');
  });
});

describe('applyIngredientListGate', () => {
  const safeLabel = () => ({
    mode: 'label',
    verdict: 'safe',
    flagged_ingredients: [],
    allergen_warnings: [],
    explanation: 'Good news! This product contains no gluten ingredients.',
    confidence: 'high',
  });
  const START_CUT = 'sugar, palm oil, cocoa, salt, natural flavor.\nCONTAINS: MILK.';
  const END_CUT = 'INGREDIENTS: Rice, sugar, salt, cocoa butter, whole milk powder, emuls';
  const COMPLETE = 'INGREDIENTS: Rice, sugar, salt.';

  it('withholds "safe" when the start of the list is not in the read', () => {
    const analysis = safeLabel();
    expect(applyIngredientListGate(analysis, START_CUT)).toBe('no_heading');
    expect(analysis.verdict).toBe('caution');
    expect(analysis.confidence).toBe('low');
    // The reassurance is exactly what must not survive.
    expect(analysis.explanation).not.toContain('Good news');
    expect(analysis.explanation).toContain('Ingredients');
  });

  it('withholds "safe" when the list is cut off before it ends', () => {
    const analysis = safeLabel();
    expect(applyIngredientListGate(analysis, END_CUT)).toBe('no_end');
    expect(analysis.verdict).toBe('caution');
    expect(analysis.confidence).toBe('low');
    expect(analysis.explanation).not.toContain('Good news');
    // Issue #50: the end check fails on complete labels too, so the copy says
    // what was read and what to check; it doesn't claim a cut or ask for a retake.
    expect(analysis.explanation).toContain("couldn't tell where the ingredient list ends");
    expect(analysis.explanation).toContain('"Contains" line');
    expect(analysis.explanation).not.toMatch(/cut off|retake/i);
    expect(analysis.caution_reason).toBe('incomplete');
  });

  // Issue #50: both real reads of a complete label fail the end check (one
  // keeps "Gum. ©2024" mid-line, one loses the full stop). Neither may reach
  // "safe", and neither is a retake.
  it.each(['issue-50-close', 'issue-50-far'])('real read %s: caution with the check-the-end copy, no retake', (id) => {
    const { text } = realLabelOcr.cases.find((c) => c.id === id);
    const analysis = safeLabel();
    expect(applyIngredientListGate(analysis, text)).toBe('no_end');
    expect(analysis.verdict).toBe('caution');
    expect(retakeReasonFor(analysis, { listGate: 'no_end', ocrChars: text.length })).toBeNull();
  });

  it('marks a gated label as incomplete', () => {
    const analysis = safeLabel();
    applyIngredientListGate(analysis, START_CUT);
    expect(analysis.caution_reason).toBe('incomplete');
  });

  it('leaves a "safe" verdict on a complete list untouched', () => {
    const analysis = safeLabel();
    expect(applyIngredientListGate(analysis, COMPLETE)).toBeNull();
    expect(analysis).toEqual(safeLabel());
  });

  it('only ever downgrades: unsafe and caution pass through on a cut-off read', () => {
    const unsafe = { ...safeLabel(), verdict: 'unsafe', explanation: 'Contains wheat flour.' };
    expect(applyIngredientListGate(unsafe, START_CUT)).toBeNull();
    expect(unsafe.verdict).toBe('unsafe');
    expect(unsafe.explanation).toBe('Contains wheat flour.');

    const caution = { ...safeLabel(), verdict: 'caution', explanation: 'Contains oats.' };
    expect(applyIngredientListGate(caution, END_CUT)).toBeNull();
    expect(caution.explanation).toBe('Contains oats.');
  });

  // Menus have no ingredients heading; their partial-capture rule lives in the prompt.
  it('does not apply to a menu that lists dishes', () => {
    const menu = { mode: 'menu', verdict: 'safe', menu_items: [{ name: 'Ensalada verde', verdict: 'safe', notes: 'No gluten ingredients listed' }], explanation: 'All items look safe.', confidence: 'medium' };
    expect(applyIngredientListGate(menu, 'Ensalada verde 9.50\nPollo asado 14.00')).toBeNull();
    expect(menu.verdict).toBe('safe');
  });

  // PR #31 grill: the app renders any response with menu_items as a menu, so a
  // per-item "safe" badge on a gated label is acted on like the verdict.
  it('downgrades "safe" item badges on a label response when it fires', () => {
    const analysis = { ...safeLabel(), menu_items: [{ name: 'x', verdict: 'safe' }, null, { name: 'y', verdict: 'unsafe' }] };
    expect(applyIngredientListGate(analysis, START_CUT)).toBe('no_heading');
    expect(analysis.menu_items[0].verdict).toBe('caution');
    expect(analysis.menu_items[1]).toBeNull();
    expect(analysis.menu_items[2].verdict).toBe('unsafe');
  });

  it('keeps an unsafe verdict at its confidence when only an item badge is downgraded', () => {
    const analysis = { ...safeLabel(), verdict: 'unsafe', confidence: 'high', menu_items: [{ name: 'x', verdict: 'safe' }] };
    expect(applyIngredientListGate(analysis, START_CUT)).toBe('no_heading');
    expect(analysis.verdict).toBe('unsafe');
    expect(analysis.confidence).toBe('high');
    expect(analysis.menu_items[0].verdict).toBe('caution');
  });

  it('gates a "menu" response that carries no items', () => {
    const menu = { mode: 'menu', verdict: 'safe', menu_items: [], explanation: 'All items look safe.', confidence: 'medium' };
    expect(applyIngredientListGate(menu, START_CUT)).toBe('no_heading');
    expect(menu.verdict).toBe('caution');
    // Not a real menu, so it is gated as a label and names its reason like one.
    expect(menu.caution_reason).toBe('incomplete');
  });

  // List-end note grill: the parser doesn't make the verdict agree with the
  // rows, so a "safe" can arrive beside a wheat warning or dish rows. The
  // copy must not say "no gluten" next to them.
  it.each([
    ['a flagged ingredient', { flagged_ingredients: ['wheat flour'] }],
    ['an allergen warning', { allergen_warnings: ['Contains wheat'] }],
    ['dish rows', { menu_items: [{ name: 'Pasta', verdict: 'unsafe', notes: 'wheat' }, { name: 'Rice', verdict: 'safe', notes: '' }] }],
  ])('does not say "no gluten" when the response carries %s', (_label, rows) => {
    const analysis = { ...safeLabel(), ...rows };
    expect(applyIngredientListGate(analysis, END_CUT)).toBe('no_end');
    expect(analysis.verdict).toBe('caution');
    expect(analysis.explanation).not.toMatch(/no gluten/i);
    expect(analysis.explanation).toContain("couldn't tell where the ingredient list ends, so I can't call this safe");
    expect(analysis.explanation).toContain('"Contains" line');
  });

  it('offers the barcode after the check-the-end copy, except on web', () => {
    const app = safeLabel();
    applyIngredientListGate(app, END_CUT);
    expect(app.explanation).toMatch(/are in your photo\. Or try scanning the barcode\.$/);
    const web = safeLabel();
    applyIngredientListGate(web, END_CUT, { platform: 'web' });
    expect(web.explanation).toMatch(/are in your photo\.$/);
  });

  // Re-grill 5: the line below a complete list often carries no full stop, so
  // a retake can fail every time; the barcode path isn't gated.
  it('offers a phone user the barcode when the end is missing too, but not a web user', () => {
    const phone = safeLabel();
    applyIngredientListGate(phone, END_CUT, { platform: 'ios' });
    expect(phone.explanation).toContain('barcode');

    const web = safeLabel();
    applyIngredientListGate(web, END_CUT, { platform: 'web' });
    expect(web.explanation).not.toContain('barcode');
  });

  // Single-ingredient foods need not print an ingredient list, so no photo of
  // them can pass; the barcode is the way through, on the clients that have one.
  it('points a phone user at the barcode when there is no heading, but not a web user', () => {
    const phone = safeLabel();
    applyIngredientListGate(phone, START_CUT, { platform: 'ios' });
    expect(phone.explanation).toContain('barcode');

    const unknown = safeLabel();
    applyIngredientListGate(unknown, START_CUT, { platform: 'unknown' });
    expect(unknown.explanation).toContain('barcode');

    const web = safeLabel();
    applyIngredientListGate(web, START_CUT, { platform: 'web' });
    expect(web.explanation).not.toContain('barcode');
  });
});

describe('retakeReasonFor (decision 009)', () => {
  const incomplete = (extra = {}) => ({
    mode: 'label', verdict: 'caution', caution_reason: 'incomplete',
    flagged_ingredients: [], allergen_warnings: [], explanation: '…', confidence: 'low', ...extra,
  });

  it('precedence: the gate\'s missing heading over the floor, the floor alone, then Claude\'s own incomplete', () => {
    expect(retakeReasonFor(incomplete(), { listGate: 'no_heading', ocrChars: 40 })).toBe('no_heading');
    expect(retakeReasonFor(incomplete(), { listGate: null, ocrChars: 40 })).toBe('too_little_text');
    expect(retakeReasonFor(incomplete(), { listGate: null, ocrChars: 900 })).toBe('unclear');
  });

  // Issue #50: the end check fails on complete labels, so a retake can't fix
  // it. Never 'unclear' or 'too_little_text' by fall-through either.
  it('is never a retake for a missing list end', () => {
    expect(retakeReasonFor(incomplete(), { listGate: 'no_end', ocrChars: 900 })).toBeNull();
    expect(retakeReasonFor(incomplete(), { listGate: 'no_end', ocrChars: 40 })).toBeNull();
  });

  it('is null for safe, unsafe, a caution that is not incomplete, and menus', () => {
    expect(retakeReasonFor(incomplete({ verdict: 'safe', caution_reason: undefined }), { ocrChars: 900 })).toBeNull();
    expect(retakeReasonFor(incomplete({ verdict: 'unsafe', caution_reason: undefined, flagged_ingredients: ['wheat'] }), { ocrChars: 900 })).toBeNull();
    expect(retakeReasonFor(incomplete({ caution_reason: 'oats' }), { ocrChars: 900 })).toBeNull();
    expect(retakeReasonFor(incomplete({ mode: 'menu', caution_reason: undefined, menu_items: [] }), { ocrChars: 900 })).toBeNull();
  });

  // R1: anything else on the card means the amber card, not the retake screen (D4).
  it('is null when the response has anything else to show', () => {
    expect(retakeReasonFor(incomplete({ flagged_ingredients: ['oats'] }), { listGate: 'no_heading', ocrChars: 40 })).toBeNull();
    expect(retakeReasonFor(incomplete({ allergen_warnings: ['May contain wheat'] }), { listGate: 'no_end', ocrChars: 900 })).toBeNull();
  });

  // R2: the mixed shape applyIngredientListGate already handles — a label
  // response carrying menu_items renders as a menu in the app.
  it('is null for a gated label response that carries menu_items', () => {
    const mixed = incomplete({ menu_items: [{ name: 'Pasta', verdict: 'unsafe', notes: '' }] });
    expect(retakeReasonFor(mixed, { listGate: 'no_heading', ocrChars: 900 })).toBeNull();
  });
});

describe('hasHeadingWord (list_heading_word diagnostic, T5)', () => {
  it('finds a heading word mid-line, where the gate pattern deliberately does not', () => {
    const merged = 'Calories 120 Iron 10% INGREDIENTS: brown rice, water, sea salt.';
    expect(checkIngredientList(merged)).toBe('no_heading');
    expect(hasHeadingWord(merged)).toBe(true);
  });
  it('finds a non-English term in that position', () => {
    expect(hasHeadingWord('Eisen 10% Zutaten: Zucker, Reismehl, Salz.')).toBe(true);
  });
  it('is false for a read with no heading term, and for non-strings', () => {
    expect(hasHeadingWord('brown rice, water, sea salt, cane sugar.')).toBe(false);
    expect(hasHeadingWord(undefined)).toBe(false);
  });
});

describe('CLAUDE_PROMPT multilingual support', () => {
  it('instructs Claude to detect the language of OCR text', () => {
    expect(CLAUDE_PROMPT).toContain('detected_language');
  });

  it('includes Spanish gluten-containing ingredient terms', () => {
    expect(CLAUDE_PROMPT).toContain('harina de trigo');
    expect(CLAUDE_PROMPT).toContain('cebada');
    expect(CLAUDE_PROMPT).toContain('centeno');
  });

  it('includes French gluten-containing ingredient terms', () => {
    expect(CLAUDE_PROMPT).toContain('farine de blé');
    expect(CLAUDE_PROMPT).toContain('orge');
    expect(CLAUDE_PROMPT).toContain('seigle');
    expect(CLAUDE_PROMPT).toContain('épeautre');
  });

  it('includes French allergen phrases', () => {
    expect(CLAUDE_PROMPT).toContain('Contient du gluten');
    expect(CLAUDE_PROMPT).toContain('Peut contenir des traces de blé');
    expect(CLAUDE_PROMPT).toContain('Sans gluten');
  });

  it('includes French restaurant dish watchlist', () => {
    expect(CLAUDE_PROMPT).toContain('croque-monsieur');
    expect(CLAUDE_PROMPT).toContain('pané');
  });

  it('instructs Claude to translate flagged ingredients', () => {
    expect(CLAUDE_PROMPT).toMatch(/translat/i);
  });

  it('instructs Claude to keep explanations in English', () => {
    expect(CLAUDE_PROMPT).toMatch(/english/i);
  });
});

// Pre-release review 2026-07-27 #2: the barcode waterfall got per-fetch abort
// budgets (GLUTENORNOT-MOBILE-7) but the OCR path's Vision fetch had none — a
// hung upstream burned the function until Vercel's 300s cap while the user
// stared at a spinner. The Vision call must be time-bounded, and a timeout is
// a Vision failure (OCR_ERROR), not an unclassified crash.
// plans/gf-label-claim-2026-08-28.md / decision 003: an explicit gluten-free
// claim is a regulated claim (FDA 21 CFR 101.91, EU 828/2014) and beats the
// ambiguous-ingredient heuristics — the incident label came back caution with
// an explanation that opened "Good news — this is labeled gluten-free".
describe('CLAUDE_PROMPT gluten-free label claims', () => {
  // The rule lives in its own block so these assertions can't be satisfied by
  // the glossary lines that merely translate "Sin gluten" etc.
  function claimsBlock() {
    const [, rest = ''] = CLAUDE_PROMPT.split('#### Gluten-free label claims');
    return rest.split('####')[0];
  }

  it('has a dedicated gluten-free label claims block', () => {
    expect(claimsBlock()).not.toBe('');
  });

  it('tells Claude a claim keeps ambiguous ingredients from lowering the verdict', () => {
    expect(claimsBlock()).toMatch(/do NOT lower the verdict/);
    expect(claimsBlock()).toMatch(/Return "safe"/);
  });

  // Decision 004 (2026-09-16): T2 flipped. A whole-product claim covers the
  // oats too — FDA 21 CFR 101.91 holds every ingredient, oats included, to
  // 20 ppm. The old "certification mark clears oats" was unreachable by photo:
  // on a small package the mark is on the front and the ingredient panel on
  // the back, so the two never shared a frame (a GFCO-certified fig bar came
  // back caution twice on 2026-09-16).
  it('lets a whole-product gluten-free claim cover oats (T2 flipped)', () => {
    expect(claimsBlock()).not.toMatch(/Oats — still "caution"/);
    expect(claimsBlock()).toMatch(/covers oats/i);
    expect(claimsBlock()).toContain('GFCO');
  });

  it('keeps plain oats at caution when the label carries no claim', () => {
    expect(CLAUDE_PROMPT).toMatch(/oats without a gluten-free claim or certification/i);
    expect(CLAUDE_PROMPT).not.toMatch(/Flag oats as "caution" even if the product claims to be gluten-free/);
  });

  it('keeps a listed gluten source and may-contain advisories at caution despite the claim (T1, T3)', () => {
    expect(claimsBlock()).toMatch(/A listed gluten source/);
    expect(claimsBlock()).toMatch(/label and the ingredient list\s+disagree/);
    expect(claimsBlock()).toMatch(/"may contain wheat\/gluten"/);
  });

  it('ignores negated or unrelated gluten-free phrasing (negation guard)', () => {
    expect(claimsBlock()).toContain('"not gluten-free"');
    expect(claimsBlock()).toContain('"gluten-free options available"');
    expect(claimsBlock()).toMatch(/"gluten-free facility"/);
  });

  // /grill 2026-08-28: "Ignore 'not gluten-free'" measurably talked the model
  // out of calling a self-declared non-GF product unsafe (baseline unsafe×3
  // → caution×3). A negated claim is a gluten statement, not a no-op.
  it('treats a negated claim as a statement that the product contains gluten', () => {
    expect(claimsBlock()).toMatch(/statement that the product contains gluten/);
    expect(claimsBlock()).toMatch(/Return "unsafe"/);
  });

  it('names the near-claims that are not gluten-free claims', () => {
    for (const phrase of ['"wheat-free"', '"gluten-friendly"', '"gluten-reduced"', '"very low gluten"']) {
      expect(claimsBlock()).toContain(phrase);
    }
  });

  it('scopes an ingredient-level claim to that ingredient, not the product', () => {
    expect(claimsBlock()).toContain('"gluten-free soy sauce"');
    // Reworded 2026-09-16 (decision 004): the live eval caught "gluten-free
    // oats" + natural flavors being talked into safe 3/5 — the ingredient-level
    // claim must be said to NOT lift the verdict, not merely "cover" one item.
    expect(claimsBlock()).toMatch(/clears only that one ingredient/);
    expect(claimsBlock()).toMatch(/does NOT lift the verdict/);
  });

  it('treats a claim with no visible ingredient list as an incomplete read', () => {
    expect(claimsBlock()).toMatch(/no visible ingredient list/);
    expect(claimsBlock()).toMatch(/incomplete read/);
  });

  it('lists the claim phrases for every supported language (T7)', () => {
    for (const phrase of ['sin gluten', 'libre de gluten', 'glutenvrij', 'sense gluten', 'sans gluten', 'senza glutine', 'glutenfrei', 'sem glúten']) {
      expect(claimsBlock()).toContain(`"${phrase}"`);
    }
  });

  it('narrows the HVP caution to hydrolyzed protein of unstated source', () => {
    expect(CLAUDE_PROMPT).toContain('hydrolyzed vegetable/plant protein of unstated source');
    expect(CLAUDE_PROMPT).toContain('"hydrolyzed soy protein"');
    // The old unconditional entry is gone
    expect(CLAUDE_PROMPT).not.toContain('hydrolyzed vegetable protein, soy sauce');
  });

  it('gives a safe-tone example that names the label as what covers the ingredients', () => {
    expect(CLAUDE_PROMPT).toContain("Labeled gluten-free — that's a regulated claim");
  });

  // Decision 006 replaced "Be conservative—when uncertain, use caution" with a
  // named-reason rule; this guard keeps the conservative half of it.
  it('still never returns safe on a guess (guard — everything the block does not name)', () => {
    expect(CLAUDE_PROMPT).toContain('When one applies, use caution — never "safe" on a guess.');
  });
});

describe('CLAUDE_PROMPT caution reasons (decision 006)', () => {
  it('asks for one caution_reason from the fixed list on a label caution', () => {
    expect(CLAUDE_PROMPT).toContain('"caution_reason": "oats" | "may_contain" | "conflict" | "undeclared_source" | "incomplete" | "other"');
  });

  it('says ingredients whose source labeling law covers are not a reason on their own', () => {
    const [, block = ''] = CLAUDE_PROMPT.split('#### Not a reason for caution on its own');
    for (const term of ['natural flavors', 'spices', 'maltodextrin', 'dextrin', 'modified (food) starch', 'glucose syrup', 'caramel color', 'hydrolyzed vegetable/plant protein of unstated source']) {
      expect(block.split('####')[0]).toContain(term);
    }
  });

  it('keeps meat products, soy sauce and yeast extract as undeclared_source (T3–T5)', () => {
    expect(CLAUDE_PROMPT).toMatch(/`undeclared_source`[^\n]*\n\s+- flavorings, spices, seasoning, or hydrolyzed protein in a meat or poultry product/);
    expect(CLAUDE_PROMPT).toMatch(/`undeclared_source`[\s\S]*soy sauce[\s\S]*yeast extract/);
  });

  it('no longer tells the model to caution whenever it is uncertain', () => {
    expect(CLAUDE_PROMPT).not.toContain('Be conservative—when uncertain, use "caution"');
    expect(CLAUDE_PROMPT).not.toContain("The 'natural flavors' could contain gluten");
  });

  // 2026-09-23 live eval: "gluten-free rolled oats … whole grain oats" came back
  // safe on the barcode path — "covers the oats only" let one labeled oat
  // ingredient clear every oat in the list. Same wording on both paths.
  it('scopes an ingredient-level oats claim to the oats it names', () => {
    expect(CLAUDE_PROMPT).toContain('Judge each oat ingredient on its own: "gluten-free rolled oats, oat flour" still lists plain oat flour.');
    expect(CLAUDE_PROMPT).not.toContain('covers the oats only');
  });

  // PR #32 grill: FALCPA lets a US label name wheat only in its "Contains:"
  // line; the rule holds only while that line is part of what was read.
  it('says wheat may be declared in a "Contains:" statement, which blocks safe when it names gluten', () => {
    expect(CLAUDE_PROMPT).toContain('in the ingredient list, or in a "Contains:" statement right after it');
    expect(CLAUDE_PROMPT).toContain('no "Contains"/allergen statement names wheat, barley, rye, or gluten');
  });

  // Plan: wheat glucose syrup under the EU exemption is out of scope, so a
  // named wheat source stays judged as wheat on both paths.
  it('clears only unnamed maltodextrin and glucose syrup; one labeled with its wheat source names wheat', () => {
    expect(CLAUDE_PROMPT).toContain('One labeled with its wheat source ("glucose syrup (wheat)", "wheat maltodextrin") names wheat');
    expect(CLAUDE_PROMPT).not.toContain('wheat-based maltodextrin and glucose syrup are processed to remove gluten');
  });

  it('treats any product made with meat or poultry as a meat product (T3)', () => {
    expect(CLAUDE_PROMPT).toMatch(/- flavorings, spices, seasoning, or hydrolyzed protein in a meat or poultry product[^\n]*soups, broths, bouillon, chili, or frozen meals made with meat or poultry/);
  });

  // PR #32 grill round-1 live run: with the meat clause widened, a vegetable
  // broth's yeast extract came back safe — the T4 item sat at the tail of a
  // long meat-product line. Each undeclared_source now stands on its own line.
  it('keeps yeast extract an undeclared_source in any product, on its own line (T4)', () => {
    expect(CLAUDE_PROMPT).toContain("    - yeast extract (or autolyzed yeast) of unstated source, in any product — it can come from brewer's yeast, which is barley");
    expect(CLAUDE_PROMPT).toContain('Yeast extract is not on this list');
    // …and, like every undeclared_source, a whole-product claim still covers it
    // (the next live run read "brewer's yeast, which is barley" as beating B3's label).
    expect(CLAUDE_PROMPT).toContain("which is barley (a whole-product gluten-free claim covers it, like any `undeclared_source`)");
  });

  // Same run: "near-claims such as …" made the model read "Gluten Friendly" as
  // a statement that gluten is present (conflict). Name the statements instead.
  it('files only a statement that gluten is present under conflict, not every near-claim', () => {
    expect(CLAUDE_PROMPT).not.toContain('(near-claims such as "very low gluten" / "gluten-reduced")');
    expect(CLAUDE_PROMPT).toContain('the label itself says gluten is present ("low gluten", "very low gluten", "gluten-reduced", "crafted to remove gluten")');
  });
});

// Presence signal for the gf_claim_present analytics property — a boolean for
// measuring the rule's effect, never the verdict rule itself (Claude reads the
// text). Deterministic so it is testable and cannot drift with the model.
describe('detectGlutenFreeClaim', () => {
  it.each([
    ['English, spaced', 'INGREDIENTS: corn, salt.\nGluten Free\nNET WT 7 OZ'],
    ['English, hyphenated + upper-case', 'GLUTEN-FREE\nINGREDIENTS: rice'],
    ['English, no separator', 'Glutenfree snack'],
    ['certification mark, spelled out', 'Certified Gluten-Free (GFCO)'],
    ['certification mark, acronym only', 'Look for the GFCO seal'],
    ['Spanish: sin gluten', 'PATATAS FRITAS\nSin gluten\nINGREDIENTES: patatas'],
    ['Spanish: libre de gluten', 'Libre de gluten'],
    ['Dutch', 'Glutenvrij\nINGREDIËNTEN: aardappelen'],
    ['Catalan', 'Sense gluten'],
    ['French', 'Sans gluten'],
    ['Italian', 'Senza glutine'],
    ['German', 'glutenfrei'],
    ['Portuguese, accented', 'Sem glúten'],
    ['Portuguese, unaccented OCR', 'sem gluten'],
    // OCR emits typographic dashes; packaging uses the inflected forms
    ['English, en dash', 'Gluten–Free'],
    ['English, em dash', 'Gluten—Free'],
    ['English, unicode hyphen', 'Gluten‐Free'],
    ['Dutch, inflected', 'Glutenvrije koekjes'],
    ['German, inflected', 'Glutenfreie Kekse'],
  ])('detects a claim: %s', (_label, text) => {
    expect(detectGlutenFreeClaim(text)).toBe(true);
  });

  it.each([
    ['no claim at all', 'INGREDIENTS: wheat flour, sugar, salt.\nCONTAINS: WHEAT.'],
    ['the word gluten alone', 'Contains gluten'],
    ['negated English claim', 'This product is not gluten-free.'],
    ['negated, hyphen-less', 'NOT GLUTEN FREE'],
    ['a near-claim: wheat-free', 'Wheat-Free'],
    ['a near-claim: gluten-friendly', 'Gluten Friendly'],
    ['a near-claim: very low gluten', 'Very low gluten'],
    ['a near-claim: gluten-reduced', 'Gluten-Reduced'],
    ['empty string', ''],
    ['non-string', null],
  ])('returns false for %s', (_label, text) => {
    expect(detectGlutenFreeClaim(text)).toBe(false);
  });

  it('is only a presence signal: a negated claim next to an affirmative one still counts', () => {
    // Claude decides the verdict; this flag just says the phrase appeared.
    expect(detectGlutenFreeClaim('Not gluten-free? Try our Gluten Free line.')).toBe(true);
  });
});

describe('performOCR timeouts', () => {
  const ORIGINAL_KEY = process.env.GOOGLE_CLOUD_VISION_API_KEY;

  beforeEach(() => {
    process.env.GOOGLE_CLOUD_VISION_API_KEY = 'test-vision-key';
  });

  afterEach(() => {
    if (ORIGINAL_KEY === undefined) delete process.env.GOOGLE_CLOUD_VISION_API_KEY;
    else process.env.GOOGLE_CLOUD_VISION_API_KEY = ORIGINAL_KEY;
    vi.unstubAllGlobals();
  });

  it('passes an abort signal to the Vision fetch', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ responses: [{ textAnnotations: [{ description: 'WHEAT FLOUR, SALT' }] }] }),
    });
    vi.stubGlobal('fetch', fetchSpy);
    await performOCR('base64data');
    expect(fetchSpy.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });

  it('surfaces a Vision timeout as OCR_ERROR (a bounded, classified failure)', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    ));
    await expect(performOCR('base64data')).rejects.toThrow('OCR_ERROR');
  });
});

describe('normalizeMode', () => {
  it('normalizes "Menu" to "menu"', () => {
    expect(normalizeMode('Menu')).toBe('menu');
  });

  it('normalizes "LABEL" to "label"', () => {
    expect(normalizeMode('LABEL')).toBe('label');
  });

  it('returns null for unknown mode', () => {
    expect(normalizeMode('unknown')).toBeNull();
  });

  it('returns null for non-string input', () => {
    expect(normalizeMode(undefined)).toBeNull();
    expect(normalizeMode(null)).toBeNull();
    expect(normalizeMode(123)).toBeNull();
  });
});

describe('checkRateLimit', () => {
  beforeEach(() => {
    _setRateLimitMap(new Map());
  });

  it('allows fresh IP with no record', () => {
    const result = checkRateLimit('1.2.3.4');
    expect(result).toEqual({ allowed: true });
  });

  it('allows IP under the limit', () => {
    const map = _getRateLimitMap();
    map.set('1.2.3.4', { count: 25, windowStart: Date.now() });

    const result = checkRateLimit('1.2.3.4');
    expect(result).toEqual({ allowed: true });
  });

  it('blocks IP at the limit', () => {
    const now = Date.now();
    const map = _getRateLimitMap();
    map.set('1.2.3.4', { count: RATE_LIMIT, windowStart: now });

    const result = checkRateLimit('1.2.3.4');
    expect(result.allowed).toBe(false);
    expect(result.resetIn).toBeGreaterThan(0);
  });

  it('blocks IP over the limit', () => {
    const now = Date.now();
    const map = _getRateLimitMap();
    map.set('1.2.3.4', { count: RATE_LIMIT + 1, windowStart: now });

    const result = checkRateLimit('1.2.3.4');
    expect(result.allowed).toBe(false);
  });

  it('allows IP after window expires', () => {
    const map = _getRateLimitMap();
    const expiredWindowStart = Date.now() - RATE_LIMIT_WINDOW - 1000; // 25 hours ago
    map.set('1.2.3.4', { count: RATE_LIMIT, windowStart: expiredWindowStart });

    const result = checkRateLimit('1.2.3.4');
    expect(result).toEqual({ allowed: true });
  });

  it('calculates correct resetIn time', () => {
    const windowStart = Date.now() - (23 * 60 * 60 * 1000); // 23 hours ago
    const map = _getRateLimitMap();
    map.set('1.2.3.4', { count: RATE_LIMIT, windowStart });

    const result = checkRateLimit('1.2.3.4');
    expect(result.allowed).toBe(false);
    // Should be approximately 1 hour remaining
    expect(result.resetIn).toBeGreaterThan(50 * 60 * 1000);
    expect(result.resetIn).toBeLessThan(70 * 60 * 1000);
  });
});

describe('incrementRateLimit', () => {
  beforeEach(() => {
    _setRateLimitMap(new Map());
  });

  it('creates record for new IP', () => {
    const before = Date.now();
    incrementRateLimit('1.2.3.4');
    const after = Date.now();

    const map = _getRateLimitMap();
    const record = map.get('1.2.3.4');

    expect(record.count).toBe(1);
    expect(record.windowStart).toBeGreaterThanOrEqual(before);
    expect(record.windowStart).toBeLessThanOrEqual(after);
  });

  it('increments count for existing IP', () => {
    const now = Date.now();
    const map = _getRateLimitMap();
    map.set('1.2.3.4', { count: 5, windowStart: now });

    incrementRateLimit('1.2.3.4');

    const record = map.get('1.2.3.4');
    expect(record.count).toBe(6);
    expect(record.windowStart).toBe(now); // Window start unchanged
  });

  it('resets count when window expires', () => {
    const map = _getRateLimitMap();
    const expiredWindowStart = Date.now() - RATE_LIMIT_WINDOW - 1000;
    map.set('1.2.3.4', { count: 50, windowStart: expiredWindowStart });

    const before = Date.now();
    incrementRateLimit('1.2.3.4');
    const after = Date.now();

    const record = map.get('1.2.3.4');
    expect(record.count).toBe(1);
    expect(record.windowStart).toBeGreaterThanOrEqual(before);
    expect(record.windowStart).toBeLessThanOrEqual(after);
  });
});

describe('analyze handler analytics', () => {
  function mockRes() {
    return {
      statusCode: null,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
      setHeader() {},
    };
  }

  function restore(key, value) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }

  const OCR_TEXT = { ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description: 'rice, salt' }] }] }) };
  // Above MIN_OCR_CHARS_FOR_SAFE, with a heading and a closing full stop, for
  // tests that need a verdict to survive the floor and the ingredient-list gate.
  const OCR_TEXT_FULL_LABEL = { ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description: 'INGREDIENTS: '.concat('rice, salt, sunflower oil, sugar, citric acid, natural flavor, '.repeat(3), 'sea salt.') }] }] }) };
  const OCR_EMPTY = { ok: true, json: async () => ({ responses: [{}] }) };

  let savedEnv;
  beforeEach(() => {
    _setRateLimitMap(new Map());
    vi.clearAllMocks();
    savedEnv = {
      vision: process.env.GOOGLE_CLOUD_VISION_API_KEY,
      anthropic: process.env.ANTHROPIC_API_KEY,
    };
    process.env.GOOGLE_CLOUD_VISION_API_KEY = 'vision-key';
  });
  afterEach(() => {
    restore('GOOGLE_CLOUD_VISION_API_KEY', savedEnv.vision);
    restore('ANTHROPIC_API_KEY', savedEnv.anthropic);
    vi.unstubAllGlobals();
  });

  it('tracks a rate_limited failure when the daily limit is hit', async () => {
    _getRateLimitMap().set('unknown', { count: 50, windowStart: Date.now() });
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
    expect(res.statusCode).toBe(429);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ocr', reason: 'rate_limited' })
    );
  });

  it('tracks an ocr_failed failure when the photo has no readable text', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_EMPTY));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'base64data' }, headers: { 'x-client': 'ios' } }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.code).toBe('OCR_FAILED');
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ocr', reason: 'ocr_failed', platform: 'ios' })
    );
    expect(trackScan).not.toHaveBeenCalled();
  });

  // OCR capture-assist instrumentation (plans/ocr-capture-assist-2026-07-18.md):
  // image_kb + ocr_chars on scan/scan_failed decide whether OCR failures are an
  // aiming problem (no text found) or a blur/light problem (small images), and
  // what size threshold a client-side pre-check should use.
  it('attaches image_kb and ocr_chars to ocr_failed failures', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_EMPTY));
    const res = mockRes();
    // 4096 base64 chars ≈ 3072 bytes = 3 KB
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ocr_failed', imageKb: 3, ocrChars: 0 })
    );
  });

  it('attaches image_kb and ocr_chars to successful scans', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const analysis = {
      mode: 'label',
      verdict: 'safe',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'All clear.',
      confidence: 'high',
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('anthropic')) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
      }
      return OCR_TEXT;
    }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(trackScan).toHaveBeenCalledWith(
      // 'rice, salt' = 10 chars
      expect.objectContaining({ imageKb: 3, ocrChars: 10 })
    );
  });

  it('shadow: records the position check beside the full-stop rule and changes no verdict', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const analysis = { mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [], explanation: 'All clear.', confidence: 'high' };
    // A list with no full stop, its bottom well inside the frame, text beside it.
    const lines = ['Ingredients: sugar, invert sugar syrup, water,', 'glucose syrup, corn starch, citric acid, black carrot', 'concentrate, natural flavor, coconut oil, carnauba wax'];
    const box = (x, y, w, h) => ({ vertices: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });
    const para = (text, x, y, w) => ({ boundingBox: box(x, y, w, 20 * text.length), words: text.map((line, i) => ({ boundingBox: box(x, y + i * 20, w, 20), symbols: [...line].map((ch, j) => ({ text: ch, ...(j === line.length - 1 && { property: { detectedBreak: { type: 'LINE_BREAK' } } }) })) })) });
    const vision = {
      ok: true,
      json: async () => ({ responses: [{
        textAnnotations: [{ description: [...lines, 'Nice catch!', 'A PRODUCT OF SWEDEN'].join('\n') }],
        fullTextAnnotation: { pages: [{ width: 1024, height: 1365, blocks: [{ paragraphs: [para(lines, 100, 500, 420), para(['Nice catch!', 'What you are holding'], 560, 500, 300), para(['A PRODUCT OF SWEDEN'], 100, 600, 300)] }] }] },
      }] }),
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => (String(url).includes('anthropic')
      ? { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) }
      : vision)));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    // The full-stop rule still decides: no line-ending full stop, so caution.
    expect(res.body.verdict).toBe('caution');
    expect(trackScan).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: 'caution', listGate: 'no_end', listEndStop: false, listEndPosition: 'in_frame' })
    );
  });

  // End-to-end regression for the 2026-07-19 event: Vision returned 3 chars,
  // Claude answered "safe", and the app told a celiac the product was safe.
  it('never returns "safe" end-to-end when Vision extracted almost nothing', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const analysis = {
      mode: 'label',
      verdict: 'safe',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'Good news! No gluten ingredients here.',
      confidence: 'low',
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('anthropic')) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
      }
      return { ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description: 'GF!' }] }] }) };
    }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: { 'x-client': 'ios' } }, res);
    expect(res.statusCode).toBe(200);
    expect(res.body.verdict).toBe('caution');
    // The delivered verdict is what analytics must record, not Claude's raw one.
    expect(trackScan).toHaveBeenCalledWith(
      expect.objectContaining({ verdict: 'caution', ocrChars: 3 })
    );
  });

  // End-to-end regression for the jev-sandbox finding: a label read with the
  // top of the list (and its heading) out of frame, which Claude calls "safe"
  // because the cut took the flour with it.
  describe('ingredient-list gate', () => {
    const claudeSafe = { mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [], explanation: 'Good news! No gluten ingredients here.', confidence: 'high' };
    const ocr = (description) => ({ ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description }] }] }) });

    function stubScan(analysis, ocrResponse) {
      process.env.ANTHROPIC_API_KEY = 'test-key';
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
        if (String(url).includes('anthropic')) {
          return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
        }
        return ocrResponse;
      }));
    }

    it('never returns "safe" when the start of the list is out of frame', async () => {
      stubScan(claudeSafe, ocr('sugar, cocoa butter, whole milk powder, soy lecithin, natural vanilla flavor, salt, palm oil, cocoa.\nCONTAINS: MILK, SOY.'));
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
      expect(res.statusCode).toBe(200);
      expect(res.body.verdict).toBe('caution');
      expect(res.body.explanation).not.toContain('Good news');
      // The delivered verdict is recorded, with the reason the gate withheld safe.
      expect(trackScan).toHaveBeenCalledWith(
        expect.objectContaining({ verdict: 'caution', confidence: 'low', listGate: 'no_heading', cautionReason: 'incomplete' })
      );
    });

    it('leaves the barcode hint out for the web client, which has no barcode scanner', async () => {
      stubScan(claudeSafe, ocr('sugar, cocoa butter, whole milk powder, soy lecithin, natural vanilla flavor, salt, palm oil, cocoa.'));
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: { 'x-client': 'web' } }, res);
      expect(res.body.verdict).toBe('caution');
      expect(res.body.explanation).not.toContain('barcode');
    });

    it('passes a null listGate (omitted from the event) when the gate did not fire', async () => {
      stubScan(claudeSafe, OCR_TEXT_FULL_LABEL);
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
      expect(res.body.verdict).toBe('safe');
      expect(trackScan.mock.calls[0][0].listGate).toBeNull();
    });

    // The char floor fires first on a near-empty read; its copy is the more
    // accurate one, and the gate must not overwrite it or double-report.
    it('leaves a near-empty read to the char floor', async () => {
      stubScan(claudeSafe, ocr('GF!'));
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
      expect(res.body.verdict).toBe('caution');
      expect(res.body.explanation).toContain('only make out a few characters');
      expect(trackScan.mock.calls[0][0].listGate).toBeNull();
    });
  });

  it('records the app version and model from the request headers', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const analysis = {
      mode: 'label', verdict: 'unsafe', flagged_ingredients: ['wheat'],
      allergen_warnings: [], explanation: 'Contains wheat.', confidence: 'high',
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('anthropic')) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }], usage: { speed: 'fast' } }) };
      }
      return OCR_TEXT_FULL_LABEL;
    }));
    const res = mockRes();
    await handler(
      { method: 'POST', body: { image: 'A'.repeat(4096) }, headers: { 'x-client': 'ios', 'x-client-version': '1.4.2' } },
      res,
    );
    expect(trackScan).toHaveBeenCalledWith(
      expect.objectContaining({ appVersion: '1.4.2', model: CLAUDE_MODEL, claudeVia: 'anthropic', claudeSpeed: 'fast' })
    );
  });

  // PR #56 review, Sol: the handler logs the whole error. A Claude 400 must
  // reach the logs only as its 300-character detail, never the full provider
  // text, which could quote the request (the privacy policy says ingredient
  // text is discarded).
  it('logs no provider text past the 300-character cut on a Claude 400', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    vi.stubEnv('OPENROUTER_API_KEY', '');
    const SENTINEL = 'SENTINEL-PAST-THE-LOG-CUT';
    const body = JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: `${'x'.repeat(350)} ${SENTINEL}` } });
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('anthropic')) return { ok: false, status: 400, text: async () => body, json: async () => JSON.parse(body) };
      return OCR_TEXT_FULL_LABEL;
    }));
    const logged = [];
    const spies = ['error', 'warn', 'log'].map((level) =>
      vi.spyOn(console, level).mockImplementation((...args) => { logged.push(args.map((a) => inspect(a, { depth: 5 })).join(' ')); })
    );
    try {
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: { 'x-client': 'ios' } }, res);
      expect(res.statusCode).toBe(503);
      expect(logged.join('\n')).toContain('Analysis error:');
      expect(logged.join('\n')).not.toContain(SENTINEL);
    } finally {
      // Later tests must not inherit silenced consoles (PR #56 review, Sol round 2).
      for (const spy of spies) spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('omits the app version when the client is too old to send it', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_EMPTY));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: { 'x-client': 'ios' } }, res);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ocr_failed', appVersion: null })
    );
  });

  it('rejects a non-string image with 400 instead of shipping junk to Vision', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_EMPTY));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 42 }, headers: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe('Missing image');
  });

  it('tracks ocr_failed via the return path when Vision finds only whitespace', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ responses: [{ textAnnotations: [{ description: '   ' }] }] }),
    }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    expect(res.statusCode).toBe(400);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'ocr_failed', imageKb: 3, ocrChars: 0 })
    );
  });

  it('attaches image_kb and ocr_chars to claude_error failures (OCR had succeeded)', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_TEXT));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    const args = trackScanFailure.mock.calls[0][0];
    expect(args.reason).toBe('claude_error');
    expect(args.imageKb).toBe(3);
    expect(args.ocrChars).toBe(10);
  });

  it('attaches image_kb but omits ocr_chars when the Vision call itself fails', async () => {
    // OCR_ERROR is thrown before ocrChars is ever assigned — the property must
    // be absent (omitted), not zero: zero means "Vision found no text".
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'A'.repeat(4096) }, headers: {} }, res);
    const args = trackScanFailure.mock.calls[0][0];
    expect(args.reason).toBe('server_error');
    expect(args.imageKb).toBe(3);
    expect(args.ocrChars).toBeUndefined();
  });

  it('tracks a claude_error failure when analysis fails', async () => {
    delete process.env.ANTHROPIC_API_KEY; // callClaude throws a persistent ClaudeError
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_TEXT));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
    expect(res.statusCode).toBe(503);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ocr', reason: 'claude_error' })
    );
  });

  it('tracks a server_error failure when OCR itself errors', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
    expect(res.statusCode).toBe(500);
    expect(trackScanFailure).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ocr', reason: 'server_error' })
    );
  });

  it('tracks a successful scan with Claude confidence', async () => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    const analysis = {
      verdict: 'safe',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'All clear.',
      confidence: 'high',
    };
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
      if (String(url).includes('anthropic')) {
        return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
      }
      // A full-label read: this asserts confidence passes through untouched,
      // which only holds above the safe-verdict floor.
      return OCR_TEXT_FULL_LABEL;
    }));
    const res = mockRes();
    await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
    expect(res.statusCode).toBe(200);
    expect(trackScan).toHaveBeenCalledWith(
      expect.objectContaining({ method: 'ocr', confidence: 'high' })
    );
    expect(trackScanFailure).not.toHaveBeenCalled();
  });

  // gf_claim_present (plans/gf-label-claim-2026-08-28.md step 4): a boolean
  // detected server-side from the OCR text, so the rule's effect on the
  // caution share is measurable. A flag, never the claim text or the product.
  describe('gf_claim_present', () => {
    const analysis = { mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [], explanation: 'Labeled gluten-free.', confidence: 'high' };
    const OCR_LABELED_GF = { ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description: 'KETTLE CORN\nGluten Free\nINGREDIENTS: '.concat('popcorn, cane sugar, sunflower oil, sea salt, natural flavor, '.repeat(3), 'turmeric.') }] }] }) };

    function stubScan(ocrResponse) {
      process.env.ANTHROPIC_API_KEY = 'test-key';
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
        if (String(url).includes('anthropic')) {
          return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
        }
        return ocrResponse;
      }));
    }

    it('tracks gfClaimPresent: true when the OCR text carries a gluten-free claim', async () => {
      stubScan(OCR_LABELED_GF);
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
      expect(res.statusCode).toBe(200);
      expect(trackScan).toHaveBeenCalledWith(expect.objectContaining({ method: 'ocr', gfClaimPresent: true }));
    });

    it('tracks gfClaimPresent: false when there is no claim', async () => {
      stubScan(OCR_TEXT_FULL_LABEL);
      const res = mockRes();
      await handler({ method: 'POST', body: { image: 'base64data' }, headers: {} }, res);
      expect(res.statusCode).toBe(200);
      expect(trackScan).toHaveBeenCalledWith(expect.objectContaining({ method: 'ocr', gfClaimPresent: false }));
    });
  });

  // Decision 009 (plans/retake-state-2026-10-11.md): the response says when a
  // caution is really "retake the photo"; the request and the failures carry
  // the retake flag back. Enums and a boolean only.
  describe('retake (decision 009)', () => {
    const ocr = (description) => ({ ok: true, json: async () => ({ responses: [{ textAnnotations: [{ description }] }] }) });
    function stubScan(analysis, ocrResponse) {
      process.env.ANTHROPIC_API_KEY = 'test-key';
      vi.stubGlobal('fetch', vi.fn().mockImplementation(async (url) => {
        if (String(url).includes('anthropic')) {
          return { ok: true, status: 200, json: async () => ({ content: [{ type: 'text', text: JSON.stringify(analysis) }] }) };
        }
        return ocrResponse;
      }));
    }
    async function post(body = { image: 'base64data' }, headers = { 'x-client': 'ios' }) {
      const res = mockRes();
      await handler({ method: 'POST', body, headers }, res);
      return res;
    }

    const claudeSafe = { mode: 'label', verdict: 'safe', flagged_ingredients: [], allergen_warnings: [], explanation: 'Good news! No gluten ingredients here.', confidence: 'high' };
    const claudeIncomplete = { mode: 'label', verdict: 'caution', caution_reason: 'incomplete', flagged_ingredients: [], allergen_warnings: [], explanation: 'The text is garbled.', confidence: 'low' };
    const claudeIncompleteWithOats = { ...claudeIncomplete, flagged_ingredients: ['oats'] };
    const claudeMenu = { mode: 'menu', verdict: 'caution', flagged_ingredients: [], allergen_warnings: [], explanation: 'Ask the server.', confidence: 'medium', menu_items: [{ name: 'Risotto', verdict: 'caution', notes: 'ask' }] };
    // >100 chars, no heading, ends in a full stop: the gate fires no_heading.
    const NO_HEADING_TEXT = 'Brown rice, water, sunflower oil, sea salt, cane sugar, apple cider vinegar, garlic powder, onion powder, black pepper, paprika, rosemary extract.';
    // Same list with the heading merged into the nutrition column.
    const MERGED_HEADING_TEXT = 'Calories 120 Iron 10% INGREDIENTS: ' + NO_HEADING_TEXT;

    it('returns retake_reason no_heading when the gate withholds safe, and records it', async () => {
      stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
      const res = await post();
      expect(res.statusCode).toBe(200);
      expect(res.body.retake_reason).toBe('no_heading');
      expect(res.body.verdict).toBe('caution');
      expect(res.body.caution_reason).toBe('incomplete');
      expect(trackScan).toHaveBeenCalledWith(
        expect.objectContaining({ listGate: 'no_heading', retakeReason: 'no_heading', listHeadingWord: false })
      );
    });

    it('records the return-visit headers on the scan, and drops both when one is junk', async () => {
      const cohort = { 'x-week-id': '3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b', 'x-first-week': 'before' };
      stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
      await post(undefined, { 'x-client': 'ios', ...cohort });
      expect(trackScan).toHaveBeenCalledWith(expect.objectContaining({ weekId: '3f2b8c1e-9a4d-4e6f-8b1a-2c3d4e5f6a7b', firstWeek: 'before' }));

      vi.clearAllMocks();
      await post(undefined, { 'x-client': 'ios', ...cohort, 'x-first-week': '1999-01-04' });
      expect(trackScan.mock.calls[0][0]).not.toHaveProperty('weekId');
      expect(trackScan.mock.calls[0][0]).not.toHaveProperty('firstWeek');
    });

    it('records list_heading_word true when a heading word sits mid-line', async () => {
      stubScan(claudeSafe, ocr(MERGED_HEADING_TEXT));
      const res = await post();
      expect(res.body.retake_reason).toBe('no_heading');
      expect(trackScan).toHaveBeenCalledWith(
        expect.objectContaining({ listGate: 'no_heading', retakeReason: 'no_heading', listHeadingWord: true })
      );
    });

    it('a heading but no line-ending full stop is the amber card, not a retake, without list_heading_word', async () => {
      stubScan(claudeSafe, ocr('INGREDIENTS: ' + NO_HEADING_TEXT.slice(0, -1) + ', and'));
      const res = await post();
      expect(res.body).not.toHaveProperty('retake_reason');
      expect(res.body.verdict).toBe('caution');
      expect(res.body.caution_reason).toBe('incomplete');
      expect(res.body.explanation).toContain("couldn't tell where the ingredient list ends");
      expect(trackScan.mock.calls[0][0].listGate).toBe('no_end');
      expect(trackScan.mock.calls[0][0].retakeReason).toBeNull();
      expect(trackScan.mock.calls[0][0].listHeadingWord).toBeUndefined();
    });

    it('returns too_little_text when the read is under the safe floor', async () => {
      stubScan(claudeSafe, ocr('GF!'));
      const res = await post();
      expect(res.body.retake_reason).toBe('too_little_text');
      expect(trackScan.mock.calls[0][0].retakeReason).toBe('too_little_text');
    });

    it("returns unclear for Claude's own incomplete judgement on a complete read", async () => {
      stubScan(claudeIncomplete, OCR_TEXT_FULL_LABEL);
      const res = await post();
      expect(res.body.retake_reason).toBe('unclear');
      expect(res.body.explanation).toBe('The text is garbled.');
      expect(trackScan.mock.calls[0][0].retakeReason).toBe('unclear');
    });

    it('holds back retake_reason when the incomplete caution carries a flagged ingredient (D4)', async () => {
      stubScan(claudeIncompleteWithOats, OCR_TEXT_FULL_LABEL);
      const res = await post();
      expect(res.body.verdict).toBe('caution');
      expect(res.body).not.toHaveProperty('retake_reason');
      expect(trackScan.mock.calls[0][0].retakeReason).toBeNull();
      expect(trackScan.mock.calls[0][0].listHeadingWord).toBeUndefined();
    });

    it('never sets retake_reason on a menu', async () => {
      stubScan(claudeMenu, OCR_TEXT_FULL_LABEL);
      const res = await post();
      expect(res.body.mode).toBe('menu');
      expect(res.body).not.toHaveProperty('retake_reason');
      expect(trackScan.mock.calls[0][0].retakeReason).toBeNull();
    });

    it('never sets retake_reason on an ungated safe', async () => {
      stubScan(claudeSafe, OCR_TEXT_FULL_LABEL);
      const res = await post();
      expect(res.body.verdict).toBe('safe');
      expect(res.body).not.toHaveProperty('retake_reason');
      expect(trackScan.mock.calls[0][0].retakeReason).toBeNull();
      expect(trackScan.mock.calls[0][0].listHeadingWord).toBeUndefined();
    });

    it.each(['no_heading', 'no_end', 'too_little_text', 'unclear'])('records retake_after %s on scan', async (value) => {
      stubScan(claudeSafe, OCR_TEXT_FULL_LABEL);
      const res = await post({ image: 'base64data', retake_after: value });
      expect(res.statusCode).toBe(200);
      expect(trackScan).toHaveBeenCalledWith(expect.objectContaining({ retakeAfter: value }));
      expect(res.body).not.toHaveProperty('retake_after');
    });

    it('records retake_after on a rate_limited failure (read before the rate-limit branch)', async () => {
      _getRateLimitMap().set('unknown', { count: 50, windowStart: Date.now() });
      const res = await post({ image: 'base64data', retake_after: 'no_end' });
      expect(res.statusCode).toBe(429);
      expect(trackScanFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'rate_limited', retakeAfter: 'no_end' }));
    });

    it('records retake_after on an ocr_failed failure', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_EMPTY));
      const res = await post({ image: 'base64data', retake_after: 'no_end' });
      expect(res.statusCode).toBe(400);
      expect(trackScanFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'ocr_failed', retakeAfter: 'no_end' }));
    });

    it('records retake_after on a claude_error failure', async () => {
      delete process.env.ANTHROPIC_API_KEY;
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue(OCR_TEXT));
      const res = await post({ image: 'base64data', retake_after: 'no_end' });
      expect(res.statusCode).toBe(503);
      expect(trackScanFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'claude_error', retakeAfter: 'no_end' }));
    });

    it('records retake_after on a server_error failure', async () => {
      vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status: 500 }));
      const res = await post({ image: 'base64data', retake_after: 'no_end' });
      expect(res.statusCode).toBe(500);
      expect(trackScanFailure).toHaveBeenCalledWith(expect.objectContaining({ reason: 'server_error', retakeAfter: 'no_end' }));
    });

    it('drops junk, objects and long strings: never recorded, never echoed', async () => {
      for (const junk of ['nope', { reason: 'no_end' }, 'a'.repeat(300)]) {
        vi.clearAllMocks();
        stubScan(claudeSafe, OCR_TEXT_FULL_LABEL);
        const res = await post({ image: 'base64data', retake_after: junk });
        expect(res.statusCode).toBe(200);
        expect(trackScan.mock.calls[0][0].retakeAfter).toBeNull();
        expect(res.body).not.toHaveProperty('retake_after');
      }
    });

    // One retake per scan (plans/retake-one-max-2026-11-08.md): a photo that
    // already followed a retake screen never gets a second one. It shows the
    // amber card with the same verdict, and the event records the reason that
    // was held back, so the loop alarm stays readable.
    describe('one retake per scan', () => {
      const NO_END_TEXT = 'INGREDIENTS: ' + NO_HEADING_TEXT.slice(0, -1) + ', and';

      it.each([
        ['no_heading', () => stubScan(claudeSafe, ocr(NO_HEADING_TEXT))],
        ['too_little_text', () => stubScan(claudeSafe, ocr('GF!'))],
        ['unclear', () => stubScan(claudeIncomplete, OCR_TEXT_FULL_LABEL)],
      ])('withholds a second retake (%s) and records it as retake_withheld', async (reason, stub) => {
        stub();
        const res = await post({ image: 'base64data', retake_after: 'no_end' });
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toHaveProperty('retake_reason');
        expect(res.body.verdict).toBe('caution');
        expect(res.body.caution_reason).toBe('incomplete');
        expect(trackScan).toHaveBeenCalledWith(
          expect.objectContaining({ retakeReason: null, retakeWithheld: reason, retakeAfter: 'no_end' })
        );
      });

      // A missing end was never going to be a retake, so nothing is withheld.
      it('records no retake_withheld for a missing list end', async () => {
        stubScan(claudeSafe, ocr(NO_END_TEXT));
        const res = await post({ image: 'base64data', retake_after: 'no_heading' });
        expect(res.body).not.toHaveProperty('retake_reason');
        expect(res.body.verdict).toBe('caution');
        expect(trackScan).toHaveBeenCalledWith(
          expect.objectContaining({ listGate: 'no_end', retakeReason: null, retakeWithheld: null, retakeAfter: 'no_heading' })
        );
      });

      it('removes a model-supplied retake_reason on a capped retake', async () => {
        stubScan({ ...claudeIncomplete, retake_reason: 'unclear' }, OCR_TEXT_FULL_LABEL);
        const res = await post({ image: 'base64data', retake_after: 'no_end' });
        expect(res.statusCode).toBe(200);
        expect(res.body).not.toHaveProperty('retake_reason');
        expect(res.body.verdict).toBe('caution');
        expect(res.body.explanation).toBe(claudeIncomplete.explanation);
        expect(trackScan).toHaveBeenCalledWith(
          expect.objectContaining({ retakeReason: null, retakeWithheld: 'unclear', retakeAfter: 'no_end' })
        );
      });

      it('does not let a model-supplied retake_reason override the server on a readable result', async () => {
        stubScan({ ...claudeSafe, retake_reason: 'unclear' }, OCR_TEXT_FULL_LABEL);
        const res = await post({ image: 'base64data', retake_after: 'unclear' });
        expect(res.body.verdict).toBe('safe');
        expect(res.body).not.toHaveProperty('retake_reason');
        expect(trackScan.mock.calls[0][0]).toMatchObject({ retakeReason: null, retakeWithheld: null });
      });

      it('changes nothing but retake_reason: the second photo gets the same card a first photo would', async () => {
        stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
        const first = await post();
        stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
        const second = await post({ image: 'base64data', retake_after: 'no_heading' });
        const { retake_reason: firstReason, ...firstCard } = first.body;
        expect(firstReason).toBe('no_heading');
        expect(second.body).toEqual(firstCard);
      });

      it('a first photo withholds nothing', async () => {
        stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
        const res = await post();
        expect(res.body.retake_reason).toBe('no_heading');
        expect(trackScan.mock.calls[0][0].retakeWithheld).toBeNull();
      });

      it('a retake photo that reaches a verdict withholds nothing', async () => {
        stubScan(claudeSafe, OCR_TEXT_FULL_LABEL);
        const res = await post({ image: 'base64data', retake_after: 'unclear' });
        expect(res.body.verdict).toBe('safe');
        expect(trackScan.mock.calls[0][0].retakeWithheld).toBeNull();
      });

      it('a junk retake_after is not a retake: the photo still gets the screen', async () => {
        stubScan(claudeSafe, ocr(NO_HEADING_TEXT));
        const res = await post({ image: 'base64data', retake_after: 'nope' });
        expect(res.body.retake_reason).toBe('no_heading');
        expect(trackScan.mock.calls[0][0].retakeWithheld).toBeNull();
      });
    });
  });
});

describe('formatTimeRemaining', () => {
  it('formats hours plural correctly', () => {
    const ms = 2 * 60 * 60 * 1000; // 2 hours
    expect(formatTimeRemaining(ms)).toBe('2 hours');
  });

  it('formats hour singular correctly', () => {
    const ms = 1 * 60 * 60 * 1000; // 1 hour
    expect(formatTimeRemaining(ms)).toBe('1 hour');
  });

  it('formats minutes plural correctly', () => {
    const ms = 30 * 60 * 1000; // 30 minutes
    expect(formatTimeRemaining(ms)).toBe('30 minutes');
  });

  it('formats minute singular correctly', () => {
    const ms = 1 * 60 * 1000; // 1 minute
    expect(formatTimeRemaining(ms)).toBe('1 minute');
  });

  it('formats zero correctly', () => {
    // Note: 0 minutes uses singular form since 0 > 1 is false
    expect(formatTimeRemaining(0)).toBe('0 minute');
  });
});

// Prompt caching (2026-09-16 credit incident): the request Claude receives
// must carry CLAUDE_PROMPT as a cache-marked block that never changes between
// scans, with the OCR text in a separate block after the breakpoint.
describe('analyzeWithClaude request shape (prompt caching)', () => {
  const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;
  const CLAUDE_OK = {
    ok: true, status: 200,
    json: async () => ({ content: [{ type: 'text', text: '{"mode":"label","verdict":"caution","flagged_ingredients":[],"allergen_warnings":[],"explanation":"x","confidence":"low"}' }] }),
    text: async () => '',
  };
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = 'test-key'; });
  afterEach(() => { process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY; vi.unstubAllGlobals(); });

  function requestBody(call) {
    return JSON.parse(call[1].body);
  }

  it('sends CLAUDE_PROMPT as a cache-marked first block and the OCR text after it', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(CLAUDE_OK);
    vi.stubGlobal('fetch', fetchSpy);
    await analyzeWithClaude('wheat flour, sugar');
    const content = requestBody(fetchSpy.mock.calls[0]).messages[0].content;
    expect(content[0]).toEqual({ type: 'text', text: CLAUDE_PROMPT, cache_control: { type: 'ephemeral' } });
    expect(content[1]).toEqual({ type: 'text', text: '### OCR Text:\nwheat flour, sugar' });
    expect(content).toHaveLength(2);
  });

  it('keeps the cached block byte-identical across scans with different OCR text', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(CLAUDE_OK);
    vi.stubGlobal('fetch', fetchSpy);
    await analyzeWithClaude('first label');
    await analyzeWithClaude('second label');
    const [a, b] = fetchSpy.mock.calls.map((c) => requestBody(c).messages[0].content);
    expect(JSON.stringify(a[0])).toBe(JSON.stringify(b[0]));
    expect(a[1].text).not.toBe(b[1].text);
  });
});
