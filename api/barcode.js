/**
 * Barcode Lookup Endpoint
 * Looks up a product by barcode via Open Food Facts, then analyzes ingredients with Claude
 */

import {
  RATE_LIMIT,
  CLAUDE_MODEL,
  callClaude,
  buildCachedContent,
  claudeErrorResponse,
  describeClaudeError,
  getClientIP,
  getClientGeo,
  checkRateLimit,
  incrementRateLimit,
  formatTimeRemaining,
  normalizeVerdict,
  normalizeCautionReason,
  _setRateLimitMap,
  _getRateLimitMap,
} from './_utils.js';
import { trackScan, trackScanFailure, trackEngineAudit, runAfterResponse, normalizeClient, normalizeAppVersion, readCohort } from './_analytics.js';
import { JEV_MODEL, SOURCE_AT, CLEAR_BELOW, LIST_OK_AT, JEV_SOURCES, JEV_DANGER, jevMode, askJev } from './_jev.js';

const OPEN_FOOD_FACTS_API = 'https://world.openfoodfacts.org/api/v2/product';
const USDA_API = 'https://api.nal.usda.gov/fdc/v1/foods/search';
const NUTRITIONIX_API = 'https://trackapi.nutritionix.com/v2/search/item';
// Keyless trial tier: 100 lookups/day, no signup. /prod/v1 requires a paid key.
const UPCITEMDB_API = 'https://api.upcitemdb.com/prod/trial/lookup';

// GLUTENORNOT-MOBILE-7: the mobile client aborts barcode requests at 30s, and a
// lookup can chain up to 6 fetches (3 OFF variants + USDA + Nutritionix +
// UPCitemdb) + a Claude call — 30s of fetch budget in the all-slow worst case.
// Each external database fetch gets its own budget so one slow upstream reads
// as a miss (fall through to the next source) instead of a client-side timeout.
// In prod as configured (no Nutritionix keys) the worst case is 5 fetches/25s;
// on top of that, callClaude now carries its own 25s-per-attempt cap and 45s
// retry deadline (see _utils.js), so a slow waterfall PLUS a hung Claude
// attempt can still exceed the client's 30s abort — bounded, but not within
// budget.
// TODO(roadmap): add an overall per-request deadline (~20s waterfall + Claude
// remainder) instead of relying on per-stage budgets summing under the client
// abort.
const EXTERNAL_FETCH_TIMEOUT_MS = 5000;

// Sources whose records carry no allergen tags (buildIngredientContext).
const NO_ALLERGEN_DATA_SOURCES = new Set(['usda', 'nutritionix', 'upcitemdb']);

/**
 * Claude prompt for barcode-based ingredient analysis
 */
const CLAUDE_PROMPT = `### Role
You are a celiac disease ingredient analyzer. You will receive ingredient information from a product database lookup (Open Food Facts, USDA, or a retail UPC database).

### Input
You will receive:
- Product name
- Ingredients text (if available)
- Allergen tags (if available)
- Traces/cross-contamination tags (if available)
- Certifications: gluten-free label tags transcribed from the package (if any)
- "Package states: …" — the package's own statement that gluten is present (contains gluten, low / very low gluten, gluten-reduced, not gluten-free, may contain gluten), if any
- "Other gluten-related labels (unverified free text, NOT a claim): …" — label tags this system does not recognize, if any

### Output Format
Respond with JSON only, no additional text.

{
  "mode": "label",
  "verdict": "safe" | "caution" | "unsafe",
  "flagged_ingredients": ["ingredient1"],
  "allergen_warnings": ["May contain wheat"],
  "explanation": "Brief explanation in plain language",
  "confidence": "high" | "medium" | "low",
  "caution_reason": "oats" | "may_contain" | "conflict" | "undeclared_source" | "incomplete" | "other"
}
Include \`caution_reason\` only when the verdict is "caution" — exactly one, from "Verdict Criteria".

### Data Source Reliability (READ FIRST)
This data comes from crowd-sourced or third-party databases. Allergen and trace tags are
frequently auto-derived from ingredients or contributed by users — they are NOT manufacturer
"Contains:" declarations and are often wrong.
- **The ingredient list is the source of truth.** Allergen tags may only CORROBORATE or ESCALATE a
  verdict you already reach from the ingredients. They must never be the sole basis for "unsafe."
- A "gluten" allergen tag is commonly auto-derived from oats. If the ingredients contain NO wheat,
  barley, or rye (and no derivative), DO NOT return "unsafe" on the strength of a gluten tag alone —
  judge by the actual ingredients (oats → caution unless a gluten-free label covers them, see below).
- A generic "gluten" allergen tag next to a gluten-free label, with oats in the ingredients and no
  gluten grain, is that auto-derived-from-oats pattern: the label is the manufacturer's regulated
  claim and wins. Do not lower the verdict for the tag. With neither a gluten grain nor oats in the
  list — or with a grain-specific tag such as "wheat", "barley" or "rye", which oats cannot explain — the record
  contradicts itself: return "caution" (caution_reason "conflict") with low confidence — never "safe", and not "unsafe". If the ingredients DO list a
  gluten grain, the label and the list disagree — return "caution" and say so.
- A "DATA RELIABILITY:" note in the product data flags exactly these situations — follow it.

### Gluten-free label claims
- A "Certifications:" line naming a gluten-free / no-gluten / certified-gluten-free label is the
  package's whole-product gluten-free claim, transcribed into the database. Treat it as the strongest
  evidence in the record. In the US and EU that claim is regulated (under 20 ppm gluten, manufacturer
  liable) and covers every ingredient, including flavors, starches, hydrolyzed proteins, and oats.
- With such a label present, \`undeclared_source\` ingredients (see "Verdict Criteria") do NOT lower the
  verdict. Return "safe", and say in the explanation that the gluten-free label is what covers them.
- The label also covers oats: the same regulation holds a labeled product's oats to the 20 ppm limit.
  Return "safe", name the label, and end the explanation with this exact sentence: "Heads-up: a small
  share of people with celiac disease react to oats themselves."
- A claim written on one ingredient — "gluten free oats" or "gluten-free soy sauce" inside the ingredient
  list, with no Certifications line — is NOT a whole-product claim. It clears only the ingredient it is
  written on: any other oat ingredient in the list ("oats", "whole grain oats", "oat flour") is plain oats
  and stays "caution" (caution_reason "oats"), a plain "soy sauce" elsewhere stays "caution"
  (caution_reason "undeclared_source"), and every other caution reason still applies exactly as it would
  for a record with no label at all.
- The label does NOT override:
  - A listed gluten source (wheat, barley, rye, malt, wheat starch, or their equivalents in any
    language) — return "caution" and say that the label and the ingredient list disagree.
  - Cross-contamination traces for a gluten source — return "caution".
  - Missing or sparse ingredient data — return "caution" with low confidence; a label with nothing to
    check is an incomplete record.
- A "Package states:" line is the package's own statement that gluten is present (contains gluten,
  low / very low gluten, gluten-reduced, not gluten-free, may contain gluten). It wins over any
  Certifications line on the same record and over a clean ingredient list: never "safe" — "unsafe" if
  a gluten grain is listed, otherwise "caution".
- An "Other gluten-related labels" line is free text nobody verified. It is NEVER a gluten-free claim
  and never lifts the verdict. Read it: if it says gluten is present, the product contains gluten, or
  the product is not suitable for coeliacs, treat it exactly like a "Package states:" line — never
  "safe". If it merely repeats a claim ("gluten free oats"), ignore it and judge the record as usual.

### Verdict Criteria
- **unsafe:** The **ingredients** contain wheat, barley, rye, or derivatives (malt, malt extract, malt syrup, malt flavoring, brewer's yeast, wheat starch, seitan, triticale, farina, semolina, spelt, kamut, einkorn, emmer, durum). A bare allergen tag with no matching ingredient is NOT sufficient for unsafe.
- **caution** — only for a specific, nameable reason to worry. Give exactly one \`caution_reason\`:
  - \`oats\` — oats without a gluten-free label or certification (a whole-product label covers them; see above)
  - \`may_contain\` — cross-contamination traces for a gluten source, or a may-contain / shared-facility statement
  - \`conflict\` — a gluten allergen tag uncorroborated by the ingredients that no gluten-free label plus oats explains; a label and list that disagree; a record that contradicts itself; a "Package states:" line saying gluten is present with no gluten grain listed
  - \`undeclared_source\` — an ingredient whose gluten source the maker is not required to declare. Any one of these is enough on its own:
    - flavorings, spices, seasoning, or hydrolyzed protein in a meat or poultry product — any product made with meat or poultry: sausage, hot dogs, deli meat, jerky, meatballs, marinated meat, and soups, broths, bouillon, chili, or frozen meals made with meat or poultry (in the US these are USDA-regulated and outside the wheat-labeling law)
    - soy sauce, teriyaki, or tamari with no wheat declaration and no gluten-free label
    - yeast extract (or autolyzed yeast) of unstated source, in any product — it can come from brewer's yeast, which is barley (a gluten-free label covers it, like any \`undeclared_source\`)
  - \`incomplete\` — ingredient data is missing, sparse, or a placeholder
  - \`other\` — a real, specific concern none of the above covers; name it in the explanation
- **safe:** no gluten source in the ingredients, and no caution reason above

### Not a reason for caution on its own
Unnamed "natural flavors" / flavouring / aroma, "spices" / seasoning, maltodextrin, dextrin, modified (food) starch, glucose syrup, caramel color, and hydrolyzed vegetable/plant protein of unstated source (a named source such as "hydrolyzed soy protein" is not ambiguous either) — outside a meat or poultry product. Yeast extract is not on this list: it is an \`undeclared_source\` in any product. Food-labeling law in the US, EU, UK, Canada, and Australia requires wheat to be named on the label wherever it is used, including inside these ingredients — in the ingredient list, or in a "Contains:" statement right after it (in this data, an allergen tag often carries it) — and EU/UK/Canadian/Australian law requires barley and rye too. Unnamed maltodextrin and glucose syrup are covered even where they may be wheat-based: they are processed to remove gluten, which is why EU law exempts them. One labeled with its wheat source ("glucose syrup (wheat)", "wheat maltodextrin") names wheat: judge it under "unsafe". If one of these is the only thing you might have worried about, and no "Contains"/allergen statement names wheat, barley, rye, or gluten, the verdict is "safe". You may add one short sentence saying why it is not a concern — never frame it as a risk.

### Guidelines
- Caution needs a named reason from "Verdict Criteria". When one applies, use caution — never "safe" on a guess. Never return caution only because an ingredient's source is unstated (see "Not a reason for caution on its own")
- Flag oats as "caution" unless the record carries a gluten-free label or the ingredient list itself calls those oats gluten-free. Judge each oat ingredient on its own: "gluten-free rolled oats, oat flour" still lists plain oat flour.
- If ingredient data is missing or sparse, use "caution" (caution_reason "incomplete") with low confidence
- Common hidden gluten: soy sauce, malt vinegar, malt flavoring, barley malt syrup
- Do not describe an allergen TAG as the product being "labeled as containing gluten" unless the ingredients actually show a gluten grain — say the data is ambiguous instead. A "Package states:" line is different: it IS the package's own statement, and you may say so
- Keep explanations to 1-2 sentences
- Use a warm, supportive tone`;

/**
 * Main handler
 */
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const clientIP = getClientIP(req);
  const platform = normalizeClient(req.headers['x-client']);
  const appVersion = normalizeAppVersion(req.headers['x-client-version']);
  const geo = getClientGeo(req);
  // Return visits: the weekly token and first-scan week, on scan events only.
  const cohort = readCohort(req.headers);
  const rateLimitResult = checkRateLimit(clientIP);

  if (!rateLimitResult.allowed) {
    res.setHeader('Retry-After', Math.ceil(rateLimitResult.resetIn / 1000));
    await trackScanFailure({ ip: clientIP, platform, appVersion, method: 'barcode', reason: 'rate_limited', ...cohort, ...geo });
    return res.status(429).json({
      error: 'Rate limit exceeded',
      message: `You've reached today's scan limit (${RATE_LIMIT}). Resets in ${formatTimeRemaining(rateLimitResult.resetIn)}.`
    });
  }

  try {
    const { barcode } = req.body;

    if (!barcode || typeof barcode !== 'string') {
      return res.status(400).json({
        error: 'Missing barcode',
        message: 'No barcode provided'
      });
    }

    // Validate barcode format (digits only, 8-14 chars covers EAN-8, UPC-A, EAN-13, ITF-14)
    const cleanBarcode = barcode.trim();
    if (!/^\d{8,14}$/.test(cleanBarcode)) {
      return res.status(400).json({
        error: 'Invalid barcode',
        message: 'Invalid barcode format'
      });
    }

    // Server-leg timing (decision 007 / plans/barcode-speed-2026-09-24.md):
    // the barcode path had none; the OCR path has had it since 2026-08-28.
    const startedAt = Date.now();

    // Step 1: Look up product in Open Food Facts
    const product = await lookupProduct(cleanBarcode);
    const lookupMs = Date.now() - startedAt;

    if (!product) {
      // Ephemeral Vercel-log breadcrumb only — the barcode must NOT go to
      // PostHog (privacy policy: "no record of what you scanned").
      console.log('barcode_not_found', cleanBarcode);
      await trackScanFailure({ ip: clientIP, platform, appVersion, method: 'barcode', reason: 'not_found', ...cohort, ...geo });
      return res.status(404).json({
        error: 'Product not found',
        message: "Product not found in our database. Try scanning the ingredient label instead."
      });
    }

    // Step 2: Build ingredient context for Claude
    const ingredientContext = buildIngredientContext(product);

    // Build display name (include brand if available)
    const displayName = product.brand && product.product_name
      ? `${product.brand} - ${product.product_name}`
      : product.product_name;

    // If we have no useful data at all, return a caution result directly.
    // `result_reason: 'missing_context'` (plans/barcode-recovery-2026-09-05.md)
    // is the additive marker a new client uses to show a neutral "not enough
    // information" recovery state instead of an amber verdict. It is set here
    // and only here — from context construction, never from Claude prose — so
    // an evidence-backed low-confidence caution is never mistaken for missing
    // data. Old clients ignore the field and keep rendering the caution.
    if (!ingredientContext) {
      incrementRateLimit(clientIP);
      await trackScan({
        ip: clientIP,
        platform,
        appVersion,
        method: 'barcode',
        mode: 'label',
        verdict: 'caution',
        confidence: 'low',
        hadIngredientData: false,
        primaryEmpty: product.primaryEmpty,
        cautionReason: 'incomplete',
        gfLabelPresent: hasGlutenFreeLabelTag(product.labels_tags),
        dataSource: product.source,
        lookupMs,
        totalMs: Date.now() - startedAt,
        ...cohort,
        ...geo,
      });
      return res.status(200).json({
        mode: 'label',
        verdict: 'caution',
        flagged_ingredients: [],
        allergen_warnings: [],
        explanation: displayName
          ? `Found "${displayName}" but no ingredient data is available. Try scanning the ingredient label instead.`
          : 'No ingredient data is available for this product. Try scanning the ingredient label instead.',
        confidence: 'low',
        caution_reason: 'incomplete',
        product_name: displayName || null,
        barcode: cleanBarcode,
        data_source: product.source,
        result_reason: 'missing_context',
      });
    }

    // Step 3: Claude starts now, on every scan (F2). With JEV_MODE on, Jev is
    // asked in parallel (≤800 ms); if it settles a verdict the mode serves,
    // the response goes out at once and Claude finishes as the audit.
    const claudeStart = Date.now();
    const served = {};
    const claude = analyzeWithClaude(ingredientContext, served).then(
      (analysis) => ({ analysis, ms: Date.now() - claudeStart, via: served.via, speed: served.speed }),
      (error) => ({ error, ms: Date.now() - claudeStart })
    );
    const mode = jevMode();
    const fast = mode === 'off' ? null : await runFastPath(product);
    const jevFields = {};
    if (fast) {
      jevFields.jevOutcome = fast.outcome;
      if (fast.via) jevFields.jevVia = fast.via;
      if (fast.ms != null) jevFields.jevMs = fast.ms;
    }
    const settled = fast?.decision?.settled ? fast.decision.result : null;
    const scanBase = {
      ip: clientIP,
      platform,
      appVersion,
      method: 'barcode',
      hadIngredientData: true,
      primaryEmpty: product.primaryEmpty,
      gfLabelPresent: hasGlutenFreeLabelTag(product.labels_tags),
      dataSource: product.source,
      lookupMs,
      ...jevFields,
      ...cohort,
      ...geo,
    };
    const audit = (served, c) => trackEngineAudit({
      ip: clientIP,
      platform,
      appVersion,
      mode,
      jevVerdict: settled.verdict,
      served,
      ...(c.error
        ? { claudeVerdict: 'error' }
        : {
            claudeVerdict: c.analysis.verdict,
            claudeCautionReason: c.analysis.caution_reason,
            agree: c.analysis.verdict === settled.verdict,
          }),
      ...geo,
    });

    if (settled && servesVerdict(mode, settled.verdict)) {
      const result = {
        ...settled,
        product_name: displayName || null,
        barcode: cleanBarcode,
        data_source: product.source,
      };
      incrementRateLimit(clientIP);
      await trackScan({
        ...scanBase,
        engine: 'jev',
        model: JEV_MODEL,
        mode: result.mode,
        verdict: result.verdict,
        confidence: result.confidence,
        totalMs: Date.now() - startedAt,
      });
      runAfterResponse(claude.then((c) => {
        if (c.error) console.warn('Claude audit call failed:', describeClaudeError(c.error));
        return audit('jev', c);
      }));
      return res.status(200).json(result);
    }

    const c = await claude;
    if (c.error) throw c.error;
    const analysis = c.analysis;

    // Add product metadata
    analysis.product_name = displayName || null;
    analysis.barcode = cleanBarcode;
    analysis.data_source = product.source;
    analysis.engine = 'claude';

    incrementRateLimit(clientIP);

    await trackScan({
      ...scanBase,
      engine: 'claude',
      model: CLAUDE_MODEL,
      claudeVia: c.via,
      claudeSpeed: c.speed,
      mode: analysis.mode,
      verdict: analysis.verdict,
      confidence: analysis.confidence,
      cautionReason: analysis.caution_reason,
      claudeMs: c.ms,
      totalMs: Date.now() - startedAt,
    });
    // A settled verdict the mode didn't serve: shadowed, and audited.
    if (settled) runAfterResponse(audit('claude', c));

    return res.status(200).json(analysis);

  } catch (error) {
    console.error('Barcode lookup error:', error);

    if (error.name === 'ClaudeError') {
      console.error('Claude analysis failed:', describeClaudeError(error));
      await trackScanFailure({ ip: clientIP, platform, appVersion, method: 'barcode', reason: 'claude_error', ...cohort, ...geo });
      const { status, body } = claudeErrorResponse(error);
      return res.status(status).json(body);
    }

    await trackScanFailure({ ip: clientIP, platform, appVersion, method: 'barcode', reason: 'server_error', ...cohort, ...geo });
    return res.status(500).json({
      error: 'Internal server error',
      message: 'Something went wrong. Please try again.'
    });
  }
}

/** Does JEV_MODE serve this settled verdict? (F3) */
function servesVerdict(mode, verdict) {
  return mode === 'full' || (mode === 'unsafe' && verdict === 'unsafe');
}

/**
 * The fast path for one record: the code gates, then Jev, then the rule.
 * Resolves to `{ outcome, via, ms, decision }` for the scan event; never
 * throws. Only the ingredient text reaches Jev.
 */
async function runFastPath(product) {
  let jevMs;
  try {
    const gate = fastPathGate(product);
    if (gate) return { outcome: 'skipped', via: gate };
    if (!process.env.TYPESAFE_API_KEY?.trim()) return { outcome: 'skipped', via: 'no_key' };
    const jev = await askJev(product.ingredients_text);
    jevMs = jev.ms;
    if (jev.outcome !== 'ok') return { outcome: jev.outcome, ms: jev.ms };
    const decision = decideFastPath(product, jev.scores);
    return {
      outcome: decision.settled ? `settled_${decision.result.verdict}` : 'fell_through',
      via: decision.via,
      ms: jev.ms,
      decision,
    };
  } catch (err) {
    // A fast-path bug must never cost the user a scan: Claude is already running.
    // Log the error type and the code location, never the message (it can
    // echo a value from the record).
    const where = String(err?.stack ?? '').split('\n').map((l) => l.trim()).find((l) => l.startsWith('at ')) ?? '';
    console.error('Jev fast path failed:', err?.name || 'error', where);
    return { outcome: 'error', ms: jevMs };
  }
}

/**
 * Look up a product using waterfall approach:
 * 1. Open Food Facts (free, no key — the only source with ingredient data for most products)
 * 2. USDA FoodData Central (free, requires key)
 * 3. Nutritionix (requires key — free tier discontinued by Syndigo, kept for
 *    anyone who configures a paid key)
 * 4. UPCitemdb (keyless trial tier — name/brand, sometimes an ingredient
 *    statement scraped from the retail listing's description)
 */
async function lookupProduct(barcode) {
  // Try Open Food Facts first
  const offResult = await lookupOpenFoodFacts(barcode);
  if (offResult && hasUsableData(offResult)) {
    console.log('Found product in Open Food Facts');
    return offResult;
  }

  // Open Food Facts has the product but nothing to judge it by. An empty
  // record is not an answer (plans/usda-fall-through-2027-01-01.md): it was
  // 117 of 452 barcode scans in the 30 days to 2027-01-01, and each stopped
  // the search here. Ask USDA, and answer from its record alone if it has an
  // ingredient statement. Sources are never mixed: the gluten-free-label rule
  // reads tags as a claim about the whole record.
  if (offResult) {
    const stay = (why) => ({ ...offResult, primaryEmpty: why });
    // Fail closed: switching source would drop whatever this record says.
    if (blocksSourceSwitch(offResult)) return stay('blocked');
    if (!process.env.USDA_API_KEY) return stay('no_key');
    const usda = await queryUSDA(barcode);
    if (usda.outcome === 'match') {
      console.log('Open Food Facts record empty; found ingredients in USDA FoodData Central');
      // The one thing the empty record did say is its name, and a name can
      // carry a verdict on its own ("Soy Sauce"). It goes to Claude beside
      // USDA's, never replaced by it. Nothing else crosses over.
      const names = [offResult.product_name, usda.record.product_name].filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim());
      const product_name = [...new Set(names)].join(' / ') || undefined;
      return { ...usda.record, product_name, primaryEmpty: 'rescued' };
    }
    return stay(usda.outcome);
  }

  // Try USDA FoodData Central (if API key is configured)
  if (process.env.USDA_API_KEY) {
    const usda = await queryUSDA(barcode);
    if (usda.record) {
      console.log('Found product in USDA FoodData Central');
      return usda.record;
    }
    // USDA didn't finish answering. It may hold this product, wheat and all,
    // so the lookup stops here with nothing, and the person is sent to the
    // label. Only a completed "not there" goes on to a weaker source.
    if (usda.outcome === 'incomplete') {
      console.warn('USDA did not answer in full; not falling back to a weaker source');
      return { source: 'usda', product_name: undefined, ingredients_text: undefined, allergens_tags: null, traces_tags: null, labels_tags: null };
    }
    // A scan USDA can't be asked about (8 digits: EAN-8 or UPC-E, which can't
    // be told apart here) hasn't been ruled out there either. Not found: the
    // person is sent to the label, not to a weaker source.
    if (usda.outcome !== 'no_match') return null;
  }

  // Try Nutritionix (if API keys are configured)
  if (process.env.NUTRITIONIX_APP_ID && process.env.NUTRITIONIX_API_KEY) {
    const nutritionixResult = await lookupNutritionix(barcode);
    if (nutritionixResult) {
      console.log('Found product in Nutritionix');
      return nutritionixResult;
    }
  }

  // Last resort: UPCitemdb identifies the product (and sometimes carries a
  // retail-scraped ingredient statement), which still beats a dead-end
  // not_found — name-only hits get the caution response that tells the user
  // what was scanned and nudges them to the ingredient label.
  const upcItemDbResult = await lookupUpcItemDb(barcode);
  if (upcItemDbResult) {
    console.log('Found product in UPCitemdb');
    return upcItemDbResult;
  }

  return null;
}

/**
 * Look up a product in Open Food Facts
 * Tries multiple barcode formats (original, zero-padded to 12/13 digits)
 */
async function lookupOpenFoodFacts(barcode) {
  // Generate barcode variants to try (OFF sometimes needs zero-padding)
  const variants = [barcode];
  if (barcode.length < 12) {
    variants.push(barcode.padStart(12, '0')); // UPC-A format
  }
  if (barcode.length < 13) {
    variants.push(barcode.padStart(13, '0')); // EAN-13 format
  }

  for (const variant of variants) {
    try {
      const url = `${OPEN_FOOD_FACTS_API}/${variant}?fields=product_name,ingredients_text,allergens_tags,traces_tags,labels_tags`;

      const response = await fetch(url, {
        headers: {
          'User-Agent': 'GlutenOrNot/1.0 (https://glutenornot.com)',
        },
        signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
      });

      if (!response.ok) {
        console.error('Open Food Facts API error:', response.status);
        continue;
      }

      const data = await response.json();

      if (data.status !== 1 || !data.product) {
        continue;
      }

      // Which padding form matched, never the number: the privacy policy
      // allows only an unrecognized barcode into the logs.
      console.log('Open Food Facts hit', variant === barcode ? 'as scanned' : 'after zero-padding');
      return {
        source: 'openfoodfacts',
        product_name: data.product.product_name,
        ingredients_text: data.product.ingredients_text,
        allergens_tags: data.product.allergens_tags,
        traces_tags: data.product.traces_tags,
        labels_tags: data.product.labels_tags,
      };
    } catch (error) {
      console.error('Open Food Facts lookup error:', error.message);
      continue;
    }
  }

  return null;
}

/** Is there anything in the record to judge? Mirrors buildIngredientContext. */
function hasUsableData(product) {
  return Boolean(product.ingredients_text) || (Array.isArray(product.allergens_tags) && product.allergens_tags.length > 0);
}

/**
 * Any gluten-related label other than an allowlisted gluten-free claim: a
 * package statement that gluten is present, unrecognized free text, a gluten
 * word in any language ("senza glutine"), or a label naming a grain
 * ("contains wheat"). Shared by the Jev gate and the USDA fall-through.
 */
function hasGlutenRelatedLabel(labels) {
  return (
    adverseGlutenLabels(labels).length > 0 ||
    unrecognizedGlutenLabels(labels).length > 0 ||
    labels.some(
      (tag) =>
        typeof tag === 'string' &&
        (GLUTEN_LABEL_WORD_PATTERN.test(stripAccents(normalizeTag(tag))) || GLUTEN_GRAIN_PATTERN.test(normalizeTag(tag)))
    )
  );
}

/**
 * May the lookup leave this otherwise empty record for another source? Only
 * when the record says nothing at all beyond a name: no label of any kind, no
 * traces tag, and a name that doesn't suggest a gluten-grain food. The other
 * source's record reaches Claude without any of it, so anything here could be
 * the package's own statement. A vocabulary of "gluten-related" labels was
 * tried and leaked twice in review (en:contains-wholewheat,
 * de:enthaelt-dinkelmehl); a record with any label stays where it is.
 * Fails closed on a tag field that isn't a list.
 */
function blocksSourceSwitch(product) {
  const empty = (tags) => tags == null || (Array.isArray(tags) && tags.length === 0);
  return !empty(product.labels_tags)
    || !empty(product.traces_tags)
    || !empty(product.allergens_tags)
    || nameSuggestsGluten(product.product_name);
}

// One deadline for every USDA request of a scan. They run together, so this
// is the most USDA can add to a lookup; it leaves the rest of the app's 30 s
// for Claude.
const USDA_LOOKUP_TIMEOUT_MS = 3000;
const USDA_PAGE_SIZE = 10;

// A GTIN as USDA and the app exchange it: 12 (UPC-A), 13 (EAN-13) or 14
// digits, compared left-padded to 14. Anything else is not comparable: an
// 8-digit scan may be EAN-8 or UPC-E, and UPC-E does not expand by padding
// (01234558 is 012345000058), so short scans are never matched.
const gtin14 = (code) => (typeof code === 'string' && /^\d{12,14}$/.test(code) ? code.padStart(14, '0') : null);
// Two statements are the same list only if they differ in nothing but case,
// spacing and a final full stop. Commas and brackets decide what a claim
// covers: "rice (gluten free), oats" is not "rice, gluten-free oats".
const sameList = (text) => String(text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().replace(/\s*\.$/, '');

/**
 * Ask USDA FoodData Central about a scan.
 * Requires USDA_API_KEY env var (free at https://fdc.nal.usda.gov/api-key-signup/)
 *
 * USDA's search matches only the exact digits it stores, and it stores 12-,
 * 13- and 14-digit forms of the same code (probe 2027-01-01: three common US
 * barcodes were found as 13 digits with a leading zero and not as 12). So
 * every form the scan could be stored as is asked, together, and every row
 * whose own GTIN is the scanned one is read.
 *
 * The answer carries ingredients only when the whole picture was seen and it
 * is one picture: every request succeeded with a well-formed, untruncated
 * page, and every matching row that has an ingredient statement has the same
 * one. Outcomes:
 * - `match`: the record, ingredients included.
 * - `withheld`: the product is in USDA but its ingredients can't be trusted
 *   here (two different lists, none at all, or a request failed or was cut
 *   short so another list may exist). A name-only record. It still ENDS the
 *   lookup: a product USDA knows is never handed to a weaker source.
 * - `no_match`: every request answered in full and none has the product.
 * - `incomplete`: nothing matched, but not every request answered.
 * - `unsupported`: the scan isn't 12 to 14 digits.
 * Every matching row's name is kept (joined), so a name that says more than
 * another ("Whole Wheat Crisps" beside "Crisps") still reaches Claude.
 */
async function queryUSDA(barcode) {
  const target = gtin14(String(barcode));
  if (!target) return { outcome: 'unsupported', record: null };
  // The same GTIN written in 14, 13 and 12 digits (where the zeros allow).
  const forms = [target, ...(target.startsWith('0') ? [target.slice(1)] : []), ...(target.startsWith('00') ? [target.slice(2)] : [])];
  const signal = AbortSignal.timeout(USDA_LOOKUP_TIMEOUT_MS);
  const answers = await Promise.all(forms.map((form) => lookupUSDAForm(form, target, signal)));
  const complete = answers.every((a) => a.complete);
  const rows = answers.flatMap((a) => a.rows);
  if (rows.length === 0) return { outcome: complete ? 'no_match' : 'incomplete', record: null };

  const names = [...new Set(rows.map((food) => food.description || food.brandName).filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()))];
  const record = {
    source: 'usda',
    product_name: names.join(' / ') || undefined,
    ingredients_text: undefined,
    allergens_tags: null, // USDA doesn't have structured allergen tags
    traces_tags: null,
    labels_tags: null,
    brand: rows.find((food) => typeof food.brandName === 'string')?.brandName,
  };
  const lists = rows.filter((food) => sameList(food.ingredients));
  const oneList = lists.length > 0 && new Set(lists.map((food) => sameList(food.ingredients))).size === 1;
  if (!complete || !oneList) {
    console.warn('USDA has the product but its ingredients are withheld:', !complete ? 'an incomplete answer' : lists.length ? 'different lists for one GTIN' : 'no ingredient statement');
    return { outcome: 'withheld', record };
  }
  return { outcome: 'match', record: { ...record, ingredients_text: lists[0].ingredients } };
}

/** The record USDA gives for a scan (ingredients or name only), or null. */
async function lookupUSDA(barcode) {
  return (await queryUSDA(barcode)).record;
}

/**
 * One search. `rows`: those whose GTIN is `target`. `complete`: the request
 * succeeded, the payload was well formed and the page held every hit.
 */
async function lookupUSDAForm(form, target, signal) {
  try {
    const url = `${USDA_API}?query=${form}&dataType=Branded&pageSize=${USDA_PAGE_SIZE}&api_key=${process.env.USDA_API_KEY}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'GlutenOrNot/1.0 (https://glutenornot.com)',
      },
      signal,
    });

    if (!response.ok) {
      console.error('USDA API error:', response.status);
      return { rows: [], complete: false };
    }

    const data = await response.json();
    if (!data || !Array.isArray(data.foods)) {
      console.error('USDA API answered without a foods list');
      return { rows: [], complete: false };
    }
    // The search is full-text: a row is only this product if its own GTIN is
    // the scanned code. A row with no GTIN, a malformed one, or another one
    // is a different item and is never used.
    const rows = data.foods.filter((food) => gtin14(food?.gtinUpc) === target);
    // Is this page every hit? An unseen row could be this product too. With a
    // valid count, the count decides; without one, only a page that isn't
    // full is known to be the last.
    const hits = data.totalHits;
    const counted = Number.isInteger(hits) && hits >= 0;
    const allHere = counted ? hits === data.foods.length : hits === undefined && data.foods.length < USDA_PAGE_SIZE;
    return { rows, complete: allHere && !(Number(data.totalPages) > 1) };
  } catch (error) {
    console.error('USDA lookup error:', error.message);
    return { rows: [], complete: false };
  }
}

/**
 * Look up a product in Nutritionix
 */
async function lookupNutritionix(barcode) {
  try {
    const url = `${NUTRITIONIX_API}?upc=${barcode}`;

    const response = await fetch(url, {
      headers: {
        'x-app-id': process.env.NUTRITIONIX_APP_ID,
        'x-app-key': process.env.NUTRITIONIX_API_KEY,
        'User-Agent': 'GlutenOrNot/1.0 (https://glutenornot.com)',
      },
      signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      if (response.status === 404) {
        return null; // Product not found
      }
      console.error('Nutritionix API error:', response.status);
      return null;
    }

    const data = await response.json();

    if (!data.foods || data.foods.length === 0) {
      return null;
    }

    const food = data.foods[0];

    return {
      source: 'nutritionix',
      product_name: food.food_name || food.brand_name_item_name,
      ingredients_text: food.nf_ingredient_statement,
      allergens_tags: null,
      traces_tags: null,
      labels_tags: null,
      brand: food.brand_name,
    };
  } catch (error) {
    console.error('Nutritionix lookup error:', error.message);
    return null;
  }
}

/**
 * Look up a product in UPCitemdb (keyless trial tier, 100 lookups/day).
 * Returns name/brand, and — for many grocery items — a manufacturer ingredient
 * statement embedded in the `description` field. With ingredients, the hit gets
 * a full Claude analysis (with a retail-listing reliability caveat, see
 * buildIngredientContext); without, it flows through the handler's
 * no-ingredient-data caution path, which nudges the user to scan the label.
 */
async function lookupUpcItemDb(barcode) {
  // UPCitemdb zero-pads short codes into the UPC-A/EAN-13 numbering space, but
  // EAN-8 (and any sub-12-digit code) is a DIFFERENT space — observed live: a
  // valid EAN-8 food barcode resolved to an unrelated non-food product. Skip
  // rather than risk showing the wrong product as a confident database hit.
  if (barcode.length < 12) {
    return null;
  }

  try {
    const url = `${UPCITEMDB_API}?upc=${barcode}`;

    const response = await fetch(url, {
      headers: {
        'User-Agent': 'GlutenOrNot/1.0 (https://glutenornot.com)',
      },
      signal: AbortSignal.timeout(EXTERNAL_FETCH_TIMEOUT_MS),
    });

    if (!response.ok) {
      // 429 = trial tier's daily/burst limit — treat as a miss, not a crash
      console.error('UPCitemdb API error:', response.status);
      return null;
    }

    const data = await response.json();

    if (data.code !== 'OK' || !data.items || data.items.length === 0) {
      return null;
    }

    const item = data.items[0];
    if (!item || !item.title) {
      return null;
    }

    // The returned code must equal the query modulo leading zeros (UPC-A ↔
    // EAN-13 padding is the same product; anything else is a different item).
    // Mirrors the gtinUpc check in lookupUSDA.
    const stripZeros = (s) => String(s || '').replace(/^0+/, '');
    const returnedCodes = [item.upc, item.ean].filter(Boolean).map(stripZeros);
    if (!returnedCodes.includes(stripZeros(barcode))) {
      return null;
    }

    const result = {
      source: 'upcitemdb',
      product_name: item.title,
      brand: item.brand,
    };

    // Grocery items often embed the manufacturer ingredient statement in
    // `description` ("INGREDIENTS: / WHOLE GRAIN OATS, ..."). Guard against
    // marketing copy: require the uppercase INGREDIENTS label (live samples
    // are all uppercase; "finest ingredients: ..." prose is not) and a
    // comma in the capture (real statements are comma-separated lists).
    // No /s flag: capture stops at end of line so multi-line retail prose
    // (directions, disclaimers) never reaches Claude as "ingredients". A
    // capture ending in a comma is proof the statement wrapped to the next
    // line and got truncated — a cut list could ground a "safe" verdict on
    // half the ingredients, so reject it (fail-safe: the scan flows through
    // the no-ingredient-data caution path).
    const ingredientsMatch = item.description?.match(/INGREDIENTS\s*:\s*\/?\s*(.+)/);
    const captured = ingredientsMatch && ingredientsMatch[1].trim();
    if (captured && captured.includes(',') && !captured.endsWith(',')) {
      result.ingredients_text = captured;
    }

    return result;
  } catch (error) {
    console.error('UPCitemdb lookup error:', error.message);
    return null;
  }
}

// Grains/derivatives that constitute an actual gluten source in an ingredient list.
// Oats are deliberately excluded — they are a cross-contamination (caution) concern,
// not proof of gluten, and are the usual reason a false `en:gluten` tag appears.
// Open Food Facts returns ingredients in the product's local language, so the
// pattern covers the analyze-prompt vocabulary (Spanish, Dutch, Catalan, French)
// plus German, Italian and Portuguese (pt added 2026-09-16 so every language
// OATS_PATTERN can enable the label-wins note in, this pattern can also block
// with a grain). A miss in an uncovered language is handled by the
// note's wording, which never asserts the grain is absent. `\b` breaks on
// accented letters (é is non-\w in JS), hence `\p{L}` lookarounds with the u
// flag. `tarwe`/`weizen`/`gerst`/`rogge` allow compound suffixes (tarwebloem,
// Weizenmehl); `malt` stays exact so maltodextrin (gluten-free) never matches.
const GLUTEN_GRAIN_PATTERN =
  /(?<!\p{L})(wheat|barley|rye|malt|triticale|spelt|kamut|khorasan|einkorn|emmer|durum|semolina|farina|seitan|bulgur|couscous|matzo|graham|trigo|cebada|centeno|malta|sémola|espelta|tarwe\p{L}*|gerst\p{L}*|rogge\p{L}*|mout|griesmeel|blat|ordi|sègol|sèmola|blé|froment|orge|seigle|semoule|épeautre|weizen\p{L}*|gerste|roggen|malz|dinkel|frumento|orzo|segale|malto|farro|semola|cevada|centeio|malte)(?!\p{L})/iu;

// Open Food Facts label tags that are a whole-product gluten-free claim
// (decision 004). Canonical ids from openfoodfacts-server
// `taxonomies/labels.txt`, 2026-09-16: every certification body sits under
// `en:no-gluten` or `en:suitable-for-celiacs`, and OFF adds each tag's
// parents to `labels_tags`, so a GFCO product carries `en:gfco-gluten-free`
// AND `en:no-gluten`. An explicit allowlist, not a substring match:
// `en:contains-gluten` is a real tag, and a free-text tag canonicalizes to
// whatever the contributor typed (`en:gluten-free-oats`), which is
// ingredient-level at best.
const GF_LABEL_TAGS = new Set([
  'en:no-gluten',
  'en:certified-gluten-free',
  'en:gfco-gluten-free',
  'en:crossed-grain-trademark',
  'en:dzg-gluten-free',
  'en:free-from-dairy-and-gluten',
  'en:suitable-for-celiacs',
  'en:celiac-disease-foundation',
  'en:beyond-celiac-gluten-free',
  'en:coeliac-uk',
  'en:coeliac-australia-new-zealand',
  'en:canadian-celiac-association-gluten-free',
]);
// The package's own statements that gluten is PRESENT, transcribed as labels:
// `en:contains-gluten` is canonical; the rest are free-text tags that
// canonicalize to whatever a contributor typed ("very low gluten",
// "gluten-reduced", "not gluten-free", "may contain gluten"). Adverse evidence
// must reach Claude under its own heading, never be dropped (Pi grill on PR
// #29: the first allowlist cut made these indistinguishable from "no label").
const ADVERSE_GLUTEN_TAG_PATTERN =
  /contains-gluten|low-gluten|gluten-reduced|reduced-gluten|not-gluten-free|non-gluten-free|may-contain-gluten|traces?-of-gluten|gluten-traces/;

/** The record's package statements that gluten is present, as readable text. */
function adverseGlutenLabels(labelsTags) {
  if (!Array.isArray(labelsTags)) return [];
  return labelsTags
    .filter(tag => ADVERSE_GLUTEN_TAG_PATTERN.test(tag))
    .map(tag => tag.replace(/^[a-z]{2}:/, '').replace(/-/g, ' '));
}

// Gluten-related label tags the system does NOT recognize — neither an
// allowlisted claim nor a known adverse statement. Free text a contributor
// typed ("en:gluten-containing", "en:not-suitable-for-celiacs",
// "en:gluten-free-oats"). Pi grill on PR #29: these must not vanish, and the
// deterministic layer cannot tell adverse from positive intent, so they go to
// Claude under an explicitly unverified heading that never lifts the verdict.
const GLUTEN_RELATED_TAG_PATTERN = /gluten|celiac|coeliac/;
function unrecognizedGlutenLabels(labelsTags) {
  if (!Array.isArray(labelsTags)) return [];
  return labelsTags
    .filter(tag => GLUTEN_RELATED_TAG_PATTERN.test(tag) && !GF_LABEL_TAGS.has(tag) && !ADVERSE_GLUTEN_TAG_PATTERN.test(tag))
    .map(tag => tag.replace(/^[a-z]{2}:/, '').replace(/-/g, ' '));
}

// Allergen tags in the gluten family: the generic `en:gluten` (the one OFF
// auto-derives from oats) plus grain-specific tags, which oats never explain.
const GRAIN_SPECIFIC_ALLERGEN_TAGS = new Set(['en:wheat', 'en:barley', 'en:rye', 'en:spelt', 'en:kamut', 'en:triticale']);
function isGlutenFamilyTag(tag) {
  return tag === 'en:gluten' || GRAIN_SPECIFIC_ALLERGEN_TAGS.has(tag) || tag.includes('gluten');
}

// Oats in the product's local language — the one ingredient that makes an
// auto-derived `en:gluten` tag explicable on a labeled gluten-free product.
// Mirrors the analyze-prompt glossary (avena / haver / civada / avoine) plus
// German, Italian, Portuguese; compound forms (havermout, Haferflocken) allowed.
const OATS_PATTERN = /(?<!\p{L})(oats?|oatmeal|avena|haver\p{L}*|civada|avoine|hafer\p{L}*|aveia)(?!\p{L})/iu;

/** Does the record carry a whole-product gluten-free label tag? */
function hasGlutenFreeLabelTag(labelsTags) {
  return Array.isArray(labelsTags) && labelsTags.some(tag => GF_LABEL_TAGS.has(tag));
}

/**
 * Assess whether a database `gluten` allergen tag is trustworthy.
 *
 * Open Food Facts allergen tags are crowd-sourced and frequently auto-derived from
 * ingredients (e.g. `oats` → `en:gluten`), so a `gluten` tag is NOT equivalent to a
 * manufacturer "Contains: gluten" declaration. Returns a caveat string to hand to
 * Claude when the tag is uncorroborated or self-contradictory, or null when the tag
 * is genuine (or absent, or unverifiable).
 */
function assessGlutenSignal(product) {
  const allergenTags = product.allergens_tags || [];
  const hasGlutenAllergen = allergenTags.some(isGlutenFamilyTag);
  if (!hasGlutenAllergen) return null;

  const ingredients = product.ingredients_text;
  // No ingredient list → the tag cannot be disproven; let it stand.
  if (!ingredients) return null;

  // If the ingredients actually contain a gluten grain, the tag is genuine.
  if (GLUTEN_GRAIN_PATTERN.test(ingredients)) return null;

  const labelTags = product.labels_tags || [];
  // The package itself says gluten is present → the tag is corroborated.
  if (adverseGlutenLabels(labelTags).length > 0) return null;

  const hasGlutenFreeLabel = hasGlutenFreeLabelTag(labelTags);
  // Oats explain an auto-derived GENERIC `en:gluten` tag. A grain-specific tag
  // (`en:wheat`, `en:barley`, `en:rye`…) has no oat explanation (Pi grill on
  // PR #29), so the label-wins reading requires every gluten-family tag to be
  // the generic one — and no unrecognized gluten-related label text, whose
  // intent this layer cannot read.
  const onlyGenericGlutenTag = allergenTags.filter(isGlutenFamilyTag).every(tag => tag === 'en:gluten');
  const hasUnrecognizedLabel = unrecognizedGlutenLabels(labelTags).length > 0;

  let note =
    "DATA RELIABILITY: The 'gluten' allergen tag is NOT corroborated by any gluten-grain term " +
    'this check recognizes (English plus common European languages). The ingredient list may be in a ' +
    'language the check does not cover — if it contains a gluten grain in ANY language, treat the tag ' +
    'as genuine. Otherwise, Open Food Facts often auto-derives a gluten tag from oats or unverified ' +
    'crowd edits, so treat it as low-confidence metadata, not a manufacturer declaration. ' +
    'DO NOT mark this product unsafe on the strength of that tag alone — base the verdict on the actual ingredients.';

  if (hasGlutenFreeLabel && onlyGenericGlutenTag && !hasUnrecognizedLabel && OATS_PATTERN.test(ingredients)) {
    // Decision 004 (2026-09-16): label + oats + auto-derived gluten tag is the
    // normal shape of a labeled-GF oat product in Open Food Facts. The label
    // is the manufacturer's regulated claim; it used to be read as a conflict
    // that pushed the verdict to caution. Gated on oats actually being in the
    // list (/grill 2026-09-16): without them the tag has no innocent
    // explanation and the record simply contradicts itself.
    note +=
      ' This product also carries a gluten-free label and lists oats. A gluten tag with oats in the list ' +
      'and no gluten grain, next to a gluten-free label, is the auto-derived-from-oats pattern: the label is ' +
      'the manufacturer\'s regulated claim and wins — do not lower the verdict on the strength of the tag.';
  } else if (hasGlutenFreeLabel && !onlyGenericGlutenTag) {
    note +=
      ' This product also carries a gluten-free label, but the allergen tag names a specific grain (wheat, ' +
      'barley or rye), which oats cannot explain — the record contradicts itself; treat the conflict as a ' +
      'reason to lean caution with low confidence rather than unsafe. Never return "safe" on this record: ' +
      'return "caution" (caution_reason "conflict") — the label does not settle a contradiction in its own record.';
  } else if (hasGlutenFreeLabel && hasUnrecognizedLabel) {
    note +=
      ' This product also carries a gluten-free label AND unrecognized gluten-related label text (see ' +
      '"Other gluten-related labels"). If that text says gluten is present or the product is unsuitable for ' +
      'coeliacs, it wins — never "safe". Only if it does not, and oats are listed, is the gluten tag the ' +
      'auto-derived-from-oats pattern that the label covers.';
    // PR #32 grill: B7's shape plus unrecognized text. With oats listed this is
    // B15, decision 004's labeled-oats payoff case, so only the no-oats record
    // gets the never-safe line.
    if (!OATS_PATTERN.test(ingredients)) {
      note +=
        ' With no oats listed, the record contradicts itself. Never return "safe" on this record: return ' +
        '"caution" (caution_reason "conflict").';
    }
  } else if (hasGlutenFreeLabel) {
    note +=
      ' This product also carries a gluten-free label, and the ingredient list shows neither a gluten grain ' +
      'nor oats that would explain the tag — the record contradicts itself; treat the conflict as a reason ' +
      'to lean caution with low confidence rather than unsafe. Never return "safe" on this record: return ' +
      '"caution" (caution_reason "conflict") — the label does not settle a contradiction in its own record.';
  } else if (!OATS_PATTERN.test(ingredients) || !onlyGenericGlutenTag) {
    // PR #32 grill (decision 006): natural flavors, modified starch etc. no
    // longer caution on their own, so "base the verdict on the ingredients"
    // could explain this tag away to safe. With no label and nothing in the
    // list to explain it, the tag may be the package's own "Contains: wheat"
    // — FALCPA's alternative to naming wheat inside the starch or flavor.
    note +=
      ' There is no gluten-free label, and nothing this check recognizes in the list explains the tag (no oats, ' +
      'or a tag that names a specific grain). It may be the package\'s own allergen statement ("Contains: wheat"), ' +
      'which US law allows in place of naming wheat inside an ingredient such as modified food starch or natural ' +
      'flavor. Never return "safe" on this record. If the list names a gluten grain in any language, return ' +
      '"unsafe"; otherwise return "caution" (caution_reason "conflict").';
  }

  return note;
}

/**
 * Build a text summary of ingredient data for Claude
 */
const oneLine = (text) => String(text).replace(/[\r\n\u000b\u000c\u0085\u2028\u2029]+/g, ' ');

function buildIngredientContext(product) {
  const parts = [];

  // Include brand if available (USDA/Nutritionix provide this separately)
  const displayName = product.brand && product.product_name
    ? `${product.brand} - ${product.product_name}`
    : product.product_name;

  // Every field is one line of the block. A name or list with a line break in
  // it could otherwise start a line of its own that reads as another field
  // ("Certifications: …"), which the prompt trusts (PR #71 review).
  if (displayName) {
    parts.push(`Product: ${oneLine(displayName)}`);
  }

  if (product.ingredients_text) {
    parts.push(`Ingredients: ${oneLine(product.ingredients_text)}`);
  }

  if (product.allergens_tags && product.allergens_tags.length > 0) {
    const allergens = product.allergens_tags
      .map(tag => tag.replace('en:', ''))
      .join(', ');
    parts.push(`Allergens: ${allergens}`);
  }

  if (product.traces_tags && product.traces_tags.length > 0) {
    const traces = product.traces_tags
      .map(tag => tag.replace('en:', ''))
      .join(', ');
    parts.push(`Cross-contamination traces: ${traces}`);
  }

  // Only allowlisted gluten-free claim tags reach the "Certifications:" line
  // (the prompt reads that line as the package's whole-product claim). The
  // package's own gluten-present statements get their own "Package states:"
  // line so adverse evidence is never dropped; any other gluten-ish tag
  // (unrecognized free text) is dropped rather than shown under a heading
  // that would lend it weight.
  const labelTags = Array.isArray(product.labels_tags) ? product.labels_tags : [];
  const claimLabels = labelTags.filter(tag => GF_LABEL_TAGS.has(tag));
  if (claimLabels.length > 0) {
    parts.push(`Certifications: ${claimLabels.map(tag => tag.replace('en:', '')).join(', ')}`);
  }
  const adverse = adverseGlutenLabels(labelTags);
  if (adverse.length > 0) {
    parts.push(`Package states: ${adverse.join('; ')}`);
  }
  const unrecognized = unrecognizedGlutenLabels(labelTags);
  if (unrecognized.length > 0) {
    parts.push(`Other gluten-related labels (unverified free text, NOT a claim): ${unrecognized.join('; ')}`);
  }

  // Only ingredients_text or allergens_tags are useful for analysis
  if (!product.ingredients_text && (!product.allergens_tags || product.allergens_tags.length === 0)) {
    return null;
  }

  // Flag unreliable / contradictory gluten metadata so Claude doesn't over-trust it.
  const glutenSignalNote = assessGlutenSignal(product);
  if (glutenSignalNote) {
    parts.push(glutenSignalNote);
  }

  // UPCitemdb "ingredients" are scraped from retail listings, not supplied by
  // the manufacturer or a food database — they can be years stale, truncated,
  // or from a reformulated product. Never let them produce a confident "safe."
  if (product.source === 'upcitemdb' && product.ingredients_text) {
    parts.push(
      'DATA RELIABILITY: This ingredient statement was scraped from a retail product listing, ' +
      'not provided by the manufacturer or a food database. It may be outdated, truncated, or ' +
      'from a reformulated version of the product. Do NOT return "safe" with high confidence ' +
      'from this data — cap confidence at "medium"; if the list looks truncated, return "caution" ' +
      '(caution_reason "incomplete").'
    );
  }

  // PR #32 grill (decision 006): a US label may declare wheat only in its
  // "Contains:" statement (FALCPA), and these sources carry no allergen data
  // and often drop that line. Decision 006's "not a reason" list assumes the
  // declaration is visible, so it can't clear an unstated-source ingredient here.
  if (NO_ALLERGEN_DATA_SOURCES.has(product.source) && product.ingredients_text) {
    parts.push(
      'DATA RELIABILITY: This record carries no allergen information. A US label may declare wheat only in ' +
      'a "Contains:" statement after the ingredient list, and this ingredient text may leave that statement ' +
      'out. So unless the text itself includes an allergen statement (for example "Contains: milk, soy" — ' +
      'not "contains 2% or less of"), an ingredient whose gluten source is ' +
      'not stated (modified food starch, natural or artificial flavor, spices, seasoning, maltodextrin, ' +
      'dextrin, glucose syrup, caramel color, hydrolyzed protein) is NOT cleared by the labeling-law rule ' +
      'here: return "caution" (caution_reason "incomplete") and suggest checking the package\'s "Contains" line.'
    );
  }

  return parts.join('\n');
}

/**
 * Analyze ingredient context with Claude. `served`, when passed, receives
 * `via`: the route that answered (`anthropic` or `openrouter`, decision 008).
 */
async function analyzeWithClaude(ingredientContext, served = {}) {
  const { text, via, speed } = await callClaude({
    // Thinking counts toward max_tokens on Opus 5.5 (decision 010); the
    // 2026-12-06 probe's longest barcode reply was 412 tokens with its thinking.
    maxTokens: 4096,
    content: buildCachedContent(CLAUDE_PROMPT, `### Product Data:\n${ingredientContext}`),
  });
  served.via = via;
  served.speed = speed;

  return parseClaudeResponse(text);
}

// ── Jev fast path (decision 007, plans/jev-fast-path-2026-09-24.md) ─────────
// Jev's scores (api/_jev.js) plus this rule settle only a clear `unsafe` or a
// clear `safe`; everything else falls through to Claude. The rule is the
// bake-off's E2 v2 (jev-sandbox experiments/07-barcode-bakeoff/engines.ts,
// e2RuleV2) with these changes:
// - a fail-closed tag allowlist replaces isGlutenFamilyTag;
// - deterministic word belts on the text side of `safe`;
// - a wheat-derived glucose syrup or dextrose falls through (T3).
// It lives here, not in _jev.js, because it is built on this file's tag
// helpers. isGlutenFamilyTag itself is untouched: it shapes what Claude sees,
// and changing it needs its own eval-gated PR.

// A gluten word in any of the forms the bake-off found in allergen and trace
// tags (gluten, glutine, glutén, glúten, glutenhaltig, gluteeni), matched
// after the tag is lowercased and its accents stripped.
const GLUTEN_WORD_PATTERN = /glut(?:e+|i)n/;
// Plus celiac in the languages GLUTEN_GRAIN_PATTERN covers (celiac, coeliac,
// cœliaque, celíaco, celiachia, coeliakie, Zöliakie), for label tags.
const GLUTEN_LABEL_WORD_PATTERN = /glut(?:e+|i)n|(?:c(?:o|oe)?e|zo)lia[ckq]/;

function normalizeTag(tag) {
  return tag.toLowerCase().replace(/^[a-z]{2,3}:/, '');
}

// NFKD leaves the œ ligature whole, so spell it out.
function stripAccents(text) {
  return text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/œ/g, 'oe');
}

// The only allergen/trace tags a fast-path `safe` may carry: Open Food Facts'
// canonical ids for the EU's other 13 allergens, `en:none`, and four
// canonical non-allergens seen on otherwise clean records in the bake-off
// sample. Jev reads only the ingredient text, so a tag is the code's call
// alone and it fails closed: any other tag (a crowd-typed "fr:Cereali",
// "nl:Granen", "pl:pszenica", or a form nobody has seen yet) sends the record
// to Claude. Grill, 2026-09-24: the first cut's gluten denylist let those
// through, the same class as the bake-off's one false-safe (`en:Glutine`).
// Cost on the replay: 6 of 173 settled safes, all crowd-typed junk tags
// ("fr:non", "es:grasas", dosage text).
const FAST_PATH_SAFE_TAGS = new Set([
  'en:milk', 'en:eggs', 'en:nuts', 'en:peanuts', 'en:soybeans', 'en:sesame-seeds', 'en:celery',
  'en:mustard', 'en:lupin', 'en:fish', 'en:crustaceans', 'en:molluscs', 'en:sulphur-dioxide-and-sulphites',
  'en:none',
  'en:apple', 'en:orange', 'en:banana', 'en:gelatin',
]);

/** Does this allergen or trace tag stop the fast path from settling `safe`? Anything not allowlisted does. */
function blocksFastPathSafe(tag) {
  return !FAST_PATH_SAFE_TAGS.has(tag);
}

/**
 * Is this tag a recognizable gluten form in any language — a gluten word, a
 * gluten grain (GLUTEN_GRAIN_PATTERN) or oats? Names the fall-through
 * (`gluten_tag` vs `unknown_tag`) for analytics; the allowlist decides.
 */
function isGlutenRiskTag(tag) {
  if (typeof tag !== 'string') return false;
  const t = normalizeTag(tag);
  return GLUTEN_WORD_PATTERN.test(stripAccents(t)) || GLUTEN_GRAIN_PATTERN.test(t) || OATS_PATTERN.test(t);
}

// Words that block a fast-path `safe` in the ingredient text even when Jev
// scores everything clear (grill + re-grill, 2026-09-24; cost on the replay:
// 0 safes). GLUTEN_GRAIN_PATTERN only matches whole words, so this adds:
// - compounds: Hartweizengrieß, Dinkelmehl, Malzextrakt, moutextract,
//   wholewheat, wheatgerm, maltextract, barleymalt, oatmilk, Grünkern (not
//   Buchweizen, buckwheat, moutarde, maltodextrin or maltitol);
// - wheat, spelt and oats in Nordic and Polish (vete, hvede, vehnä, pszenna,
//   orkisz, kaura, havre);
// - composite foods made from wheat (noodles, breadcrumbs, panko,
//   Paniermehl, chapelure, freekeh);
// - blé, épeautre and sègol typed without their accents;
// - cereal words ("may contain cereals");
// - teriyaki, which the Claude prompt names and the frozen soy_sauce question doesn't.
// "pasta" and "grano" stay out: "pasta de cacao" and "grano saraceno"
// (buckwheat) are safe. Checked on the text and on its accent-stripped form.
// A gluten word and oats are checked separately.
const SAFE_TEXT_BELT_PATTERN = new RegExp(
  [
    '(?<!buch)weizen', 'dinkel', 'gerste', 'roggen', 'malz', 'tarwe', 'malted', 'mout(?!ard)',
    '(?<!buck)wheat', 'malt(?![oi])', 'barley', '(?<!\\p{L})oat(?=\\p{L})', 'gr(?:ü|ue|u)nkern',
    '(?<!\\p{L})(?:vete|havre)(?!\\p{L})', 'hvede', 'vehn', 'pszen', 'orkisz', 'kaura',
    'noodle', 'breadcrumb', 'panko', 'paniermehl', 'chapelure', 'freekeh',
    '(?<!\\p{L})(?:ble|epeautre|segol)(?!\\p{L})',
    'cereal', 'céréal', 'cereais', 'getreide', 'granen', 'teriyaki',
  ].join('|'),
  'iu'
);

function textBlocksSafe(text) {
  const plain = stripAccents(text.toLowerCase());
  return (
    OATS_PATTERN.test(text) ||
    GLUTEN_WORD_PATTERN.test(plain) ||
    SAFE_TEXT_BELT_PATTERN.test(text) ||
    SAFE_TEXT_BELT_PATTERN.test(plain)
  );
}

// Stage 2's last precondition (decision 007, PR #35 review). Jev and the rule
// read only the ingredient list; Claude also reads the product name. A meat or
// poultry product whose list doesn't name the meat ("Chicken Broth": water,
// salt, natural flavor) is Claude's `undeclared_source`, and Jev's
// meat_poultry question can't see it. So a meat or poultry word in the name
// blocks a fast `safe` (jev_via = 'meat_name'). The name is read here and
// nowhere else on the fast path: it never goes to TypeSafe or into an event,
// and Jev's unsafe never reads it.
//
// Whole words on the lowercased, accent-stripped name: "ham" never matches
// inside "Champions" (the re-grill's false hit), "porc" inside "porcini",
// "steak" inside "beefsteak tomatoes". The languages are
// GLUTEN_GRAIN_PATTERN's, and each word carries its plural in that language
// (the tests hold a singular-and-plural matrix per language). Left out because
// they mostly name something else: chili (chili sauce), soup, pâté (tomato and
// fish pâtés), goat and buffalo (cheeses), lomo (tuna loin), ragù (the brand),
// hen and gallina (egg boxes), quail (quail eggs), vaca (La Vaca que ríe), peru
// (the country), wild (Wildreis), Italian polli (the Polli brand; pollo stays).
const MEAT_NAME_WORDS = [
  // English
  'meats?', 'poultry', 'beef', 'pork', 'chickens?', 'turkeys?', "lamb(?!['’]?s?\\s+lettuce)s?", 'mutton', 'veal',
  'venison', 'bison', 'ducks?', 'goose', 'geese', 'rabbits?', 'boars?', 'oxtails?', 'capons?',
  'bacon', 'hams?', 'sausages?', 'pepperonis?', 'chorizos?', 'prosciutt[oi]', 'pancett[ae]', 'jerky', 'hot[ -]?dogs?',
  'frankfurters?', 'franks', 'wieners?', 'kielbasas?', 'bologna', 'bolognese', 'pastrami', 'meatballs?', 'meatloaf',
  '(?:ham|cheese)?burgers?', 'steaks?', 'briskets?', '(?:spare ?)?ribs?', 'carpacc(?:io|i)', 'broths?', 'stocks?',
  'gravy', 'consomme',
  // French
  'viandes?', 'volailles?', 'poulets?', 'poules?', 'boeufs?', 'porcs?', 'veaux?', 'agneaux?', 'moutons?',
  'dind(?:e|on)s?', 'canards?', 'oies?', 'lapins?', 'coqs?', 'chapons?', 'pintades?', 'magrets?', 'gibiers?',
  'chevreuils?', 'sangliers?', 'jambons?', 'saucisses?', 'saucissons?', 'lard(?:o|ons?)?', 'merguez', 'chipolatas?',
  'andouill(?:e|ette)s?', 'boudins?', 'rillettes', 'foies?', 'biftecks?', 'poitrines?', 'charcuteries?',
  'cassoulets?', 'bolognaises?',
  // Spanish, Catalan, Portuguese (Catalan's -a plurals as -es)
  'carnes?', 'carns?', 'carnitas', 'aves?', 'aviram', 'pollos?', 'pollastres?', 'frangos?', 'cerdos?', 'porcos?',
  'pavos?', 'patos?', 'anecs?', 'gansos?', 'dindis?', 'conejos?', 'conills?', 'coelhos?', 'corderos?', 'cordeiros?',
  'xais?', 'terneras?', 'vedell(?:a|es)', 'vitelas?', 'vacunos?', 'bue(?:y|yes)', 'jabali(?:es)?', 'javalis?',
  'venados?', 'ciervos?', 'jamon(?:es)?', 'pernils?', 'presuntos?', 'fiambres?', 'salchichas?', 'salchichon(?:es)?',
  'salsichas?', 'linguicas?', 'chouricos?', 'botifarr(?:a|es)', 'llonganiss(?:a|es)', 'fuets?', 'sobrasadas?',
  'morcillas?', 'embutidos?', 'embotits?', 'tocinos?', 'pancetas?', 'albondigas?', 'almondegas?',
  'hamburgu(?:esas?|er(?:es)?)', 'caldos?', 'brous?',
  // Italian (pollo is above)
  'pollame', 'tacchin[oi]', 'anatr[ae]', 'conigli(?:o)?', 'maial[ei]', 'manz[oi]', 'vitell[oi]', 'agnell[oi]',
  'cinghial[ei]', 'cerv[oi]', 'salame', 'salsicc(?:ia|e)', 'mortadell[ae]', 'bresaol[ae]', 'guancial[ei]',
  'cotechin[oi]', 'zampon[ei]', 'nduja', 'polpett(?:a|e|ine)', 'brod[oi]',
  // German and Dutch, as whole words (their compounds are below)
  'ente', 'gans', 'rund', 'lam', 'hammen',
];
// German and Dutch compound the meat into the word (Hähnchenbrust,
// Rindfleisch, rookworst, kipfilet, Entenfond, Salamisticks), so these stems
// match inside a word, each guarded against the look-alikes in the bake-off's
// replayed safes and beyond (Fleischmann's margarine, Butterschmalz, speckled
// beans, Dutch spekjes and speculaas, Entenmann's, fondant, Dutch lamsoor,
// German "mit ganzen Haselnüssen"). The stems also carry the German and Dutch
// plurals (Enten, Gänse, Kälber, Lämmer; kippen, ganzen-, kalveren, lammeren).
// `fond` is the stock word, like bouillon: Entenfond, Kalbsfond, Wildfond.
const MEAT_NAME_STEMS = [
  // German
  'fleisch(?!mann|los)', 'w(?:u|ue)rst', 'schinken', 'speck(?!le)', 'salami', 'h(?:a|ae)hnchen', 'h(?:u|ue)hn',
  'gefl(?:u|ue)gel', 'truth(?:a|ae)hn', '(?<!\\p{L})pute', 'schwein', '(?<!\\p{L})rind', '(?<!\\p{L})k(?:a|ae)lb',
  '(?<!\\p{L})enten(?!mann|d)', '(?<!\\p{L})g(?:a|ae)nse', '(?<!\\p{L})hammel', '(?<!\\p{L})hirsch', 'kaninchen',
  '(?<!\\p{L})l(?:a|ae)mm', 'lyoner', '(?<!\\p{L})mett', 'frikadell', '(?<!butter)schmalz', 'br(?:u|ue)h(?:e|w)',
  'bouillon', 'fond(?!\\p{L})',
  // Dutch
  'worst', 'spek(?!\\p{L})', 'vlees', 'gevogelte', 'biefstuk', '(?<!\\p{L})kip', 'kalkoen', 'varken', 'gehakt',
  'frikandel', '(?<!\\p{L})runder', '(?<!\\p{L})eend', '(?<!\\p{L})ganzen(?=\\p{L})', '(?<!\\p{L})kal(?:f|ver)',
  '(?<!\\p{L})lams(?!oor)', 'konijn',
];
const MEAT_NAME_PATTERN = new RegExp(
  `(?<!\\p{L})(?:${MEAT_NAME_WORDS.join('|')})(?!\\p{L})|${MEAT_NAME_STEMS.join('|')}`,
  'u'
);

/** Does the product name mark a meat or poultry product? Read locally, never sent. */
function nameMarksMeat(name) {
  return typeof name === 'string' && MEAT_NAME_PATTERN.test(stripAccents(name.toLowerCase()));
}

// Two F5 disputes (2026-12-01 and 12-02): Jev's `safe` was served and Claude
// said caution/`incomplete`. Live Jev scores a tidy list that leaves out the
// flour as complete ("Spaghetti": water, salt), because it never sees the name.
// So a name that usually means gluten (bread, pasta, biscuits, beer, licorice)
// also blocks a fast `safe` (jev_via = 'grain_name'), and Claude reads the name
// and the list together. Same terms as the meat words above: not sent to Jev,
// lowercased and accent-stripped, whole words with their plurals, the same
// languages, and Jev's unsafe never reads it. A rice cracker or a gluten-free
// loaf goes to Claude too: slower, and it fails if both Claude routes are down.
// A glossary can't know brand names (ENGINES.md has the measured reach).
//
// Guarded, because they mostly name something without flour: pasta and pizza
// sauce, "pasta de cacao", rice cakes, root and ginger beer, ginger ale, "pâte
// à tartiner", "pâtes de fruits", "queso de pasta azul" (blue cheese), tart
// cherries (so no bare "tart").
const NOT_A_PASTE =
  '(?!\\s+(?:sauces?|(?:de|di|d)[\\s\'’]+(?:cacao|cacau|cacahuetes?|tomates?|pomodor[oi]|azeitonas?|aceitunas?|oliv[ae]s?|olive|sesamo|acciughe|mandorle|almendras?|amendoas?|nocciole|pistacchi[oi]?|ajo|alho|curry|miso))(?!\\p{L}))';
// An exception here can serve a wrong `safe`, and a missing one only costs
// speed, so each is whole-word and narrow. "Salsa para pasta", "sauce pour
// pâtes": a sauce for the dish (never "Black Pepper Pasta").
const NOT_SAUCE_FOR =
  '(?<!(?<!\\p{L})(?:salsas?|sauces?|sugo|so(?:ß|ss)e|saus|molhos?) (?:for|para|pour|per|fur|voor) )';
const GRAIN_NAME_WORDS = [
  // English
  '\\p{L}+breads?', 'shortcakes?', 'hotcakes?', 'teacakes?', 'plumcakes?', 'pittas?', 'crumpets?', 'rusks?', 'wholemeal', 'pop tarts?',
  'eclairs?', 'profiteroles?', 'baklavas?', 'pierogis?', 'calzon[ei]s?', 'croque (?:monsieur|madame)',
  'breadsticks?', 'shortbreads?', 'sourdoughs?', '(?<!tootsie )rolls', 'yorkshire puddings?', 'digestives?',
  '(?:ginger|brandy) ?snaps?', '(?:ice cream|sundae|waffle|sugar) cones?', 'fish (?:sticks?|fingers?)', 'fish ?(?:&|and|n|[\'’]n[\'’]?) ?chips',
  'nuggets?', 'onion rings?', 'tempura', 'toasts?', 'tiramisu', 'multigrain', 'tabbouleh', 'krapfen',
  'breads?', 'loaf', 'loaves', 'buns?', '(?:dinner|bread|egg|spring|cinnamon|crescent) rolls?', 'bagels?', 'baguettes?',
  'croissants?', 'ciabattas?', 'pitas?', 'naans?', 'tortillas?', 'wraps?', 'croutons?', '(?:pie |pizza )?crusts?', 'doughs?',
  `(?<!(?<!\\p{L})(?:queso|formaggio) (?:de|a) )${NOT_SAUCE_FOR}pastas?${NOT_A_PASTE}`, 'spaghettis?', 'macaronis?', 'mac ?(?:&|and|n|[\'’]n[\'’]?) ?cheese', 'lasagn(?:a|e)s?', 'raviolis?',
  'tortellinis?', 'pennes?', 'linguin[ei]', 'fettuccin[ei]', 'rigatoni', 'fusilli', 'vermicelli', 'ramen', 'udon',
  'noodles?', 'dumplings?', 'gyozas?', 'potstickers?', 'wontons?', 'cookies?', 'biscuits?', 'crackers?', 'pretzels?',
  'wafers?', '(?<!(?<!\\p{L})rice )cakes?', 'cupcakes?', 'cheesecakes?', 'muffins?', 'brownies?', 'dough?nuts?', 'donuts?',
  'pastry', 'pastries', 'pies?', 'pancakes?', 'waffles?', 'scones?', 'pizzas?(?!\\s+sauces?(?!\\p{L}))', 'granolas?', 'cereals?',
  'corn ?flakes?', '(?<!(?<!\\p{L})(?:root|ginger) )beers?', '(?<!(?<!\\p{L})ginger )ales?', 'lagers?', 'stouts?', 'pilsners?', 'flours?',
  'stuffings?', 'sandwich(?:es)?', 'burritos?', 'samosas?', 'breaded', 'battered', 'licorices?', 'liquorices?',
  // French
  'vermicelles?', 'brioch(?:e|ette)s?', 'gressins?', 'ravioles?', 'speculoos', 'croutes?', 'taboules?', 'feuillet(?:e|es|ee|ees)',
  'marbres?', 'cornets?', 'brisees?',
  'pains?', 'biscottes?', 'gateaux?', 'gaufr(?:e|ette)s?', 'crepes?', 'galettes?', 'sables?', 'madeleines?',
  `${NOT_SAUCE_FOR}pates(?!\\s+(?:de fruits?|a tartiner))`, 'pate (?:feuilletee|brisee|sablee|a pizza|a pain)', 'nouilles?', 'coquillettes?',
  'quiches?', 'tartes?', 'tartelettes?', 'bieres?', 'cereales?', 'farines?', 'beignets?', 'reglisses?', 'panes?', 'panees?',
  // Spanish, Catalan, Portuguese ("panes" is above)
  'lasanas?', 'bizcochitos?', 'boll(?:o|ito)s?', 'sobaos?', 'tostaditas?', '(?<!(?<!\\p{L})(?:avellanas?|almendras?|nuec(?:es)?|castanas?|pipas|semillas|ametllas|amendoas) )tostadas?', 'barquillos?', 'rosquill(?:a|eta|ete)s?',
  'pastis(?! de marseille)', 'pastissos', 'pasteis', 'macarroes', 'pans?', 'panecillos?', 'pa', 'pao', 'paes', 'galletas?', 'galet(?:a|es)', 'bizcochos?',
  'magdalen(?:as?|es)', 'pastel(?:es)?', 'tartas?', 'fideos?', 'fideus', 'macarron(?:es|s)?', 'macarrao', 'espaguetis?',
  'esparguete', 'harinas?', 'farinhas?', 'empanad(?:a|illa)s?', 'rebozad[oa]s?', 'empanad[oa]s?', 'croquet(?:as?|es)', 'churros?',
  'cervezas?', 'cerves(?:a|es)', 'cervejas?', 'cereais', 'regaliz', 'bolachas?', 'biscoitos?', 'bolos?', 'massas?', 'torradas?',
  // Italian
  'farfalle', 'conchiglie', 'bucatini', 'paccheri', 'ziti', 'cannelloni', 'manicotti', 'pappardelle', 'tagliolini', 'ditalini',
  'stelline', 'agnolotti', 'cappelletti', 'mezzelune', 'fregola', 'merendin[ae]', 'panzerott[oi]',
  'pani', 'grano duro', 'pizzett[ae]', 'frollin[oi]', 'grissinett[oi]', 'tarallin[oi]', 'colomb[ae]', 'cantucc(?:i|ini)', 'krumiri',
  'tramezzin[oi]', 'sfogliatin[ae]', 'tortin[oi]', 'fres(?:e|elle)', 'pins[ae]', 'savoiardi', 'passatelli',
  'pane', 'panin[oi]', 'grissin[oi]', 'biscottat[ei]', 'biscott[oi]', 'tarall[oi]', 'tarallucci', 'piadin[ae]', 'focacc(?:ia|e)',
  'pizze', 'tort[ae]', 'crostat[ae]', 'crostin[oi]', 'cornett[oi]', 'panetton[ei]', 'pandoro', 'gnocchi', 'tagliatelle',
  'orecchiette', 'maccheroni', 'birr[ae]', 'farin[ae]', 'cereali', 'impanat[aeio]', 'liquirizia',
  // German and Dutch, as whole words (their compounds are below)
  'stollen', 'radler', 'deeg', 'noedels?', 'kroket(?:ten)?', 'tosti(?:s|\'s)?', 'sprits',
];
// German and Dutch compounds (Vollkornbrot, Butterkekse, stroopwafels), guarded
// against Brotaufstrich and broodbeleg (what goes on the bread), bloemkool
// (cauliflower), zonnebloemolie (sunflower oil), gebackene Bohnen (baked beans)
// and Spanish brotes (sprouts). nameSuggestsGluten drops Küchen- (kitchen).
const GRAIN_NAME_STEMS = [
  'brot(?!aufstrich|belag|es(?!\\p{L}))', 'broetchen', 'brod(?!\\p{L})', 'keks', 'kuchen', 'torte', 'geback(?!en\\p{L}* bohnen)', 'nudel', 'teig',
  'sp(?:a|ae)tzle', 'semmel', 'breze', 'zwieback', 'wa(?:f|ff)el', 'bier', 'bretzel', 'toast(?!ed)', 'grie(?:ß|ss)', 'backfisch', '(?<!(?<!\\p{L})ge)schnitte', 'spekulatius', 'pl(?:a|ae)tzchen', 'h(?:o|oe)rnchen', 'm(?:u|ue)sli', 'muesli', 'mehl',
  'paniert', 'maultasche', 'kn(?:o|oe)del', 'strudel', 'lakritz',
  'vollkorn(?!reis(?!\\p{L}))', 'volkoren(?!rijst(?!\\p{L}))', 'speculaas', 'kruidnoten', 'pepernoten', 'pastasalade', 'bitterbal',
  'brood(?!beleg)', 'broden(?!\\p{L})', 'koek', 'beschuit', 'taart', 'gebak', '(?<!zonne)bloem(?!kool|en|pje)', '(?<!\\p{L})meel', 'deegwaren', 'gepaneerd',
];
const GRAIN_NAME_PATTERN = new RegExp(
  `(?<!\\p{L})(?:${GRAIN_NAME_WORDS.join('|')})(?!\\p{L})|${GRAIN_NAME_STEMS.join('|')}`,
  'u'
);

/**
 * Does the product name suggest a food usually made with a gluten grain, or
 * name a grain, oats or gluten outright? Read locally, never sent to Jev.
 */
function nameSuggestsGluten(name) {
  if (typeof name !== 'string') return false;
  // Invisible characters go (a soft hyphen inside "Spaghetti"), and any run of
  // spaces, dashes and joiners is one space, so "Rice-Cakes" and "Fish_Sticks"
  // read like their spaced forms. Two words hide a stem:
  // Butterschmalz (clarified butter) has "malz", Küchenkräuter (kitchen herbs)
  // has "kuchen" once its accent is gone.
  const words = name.normalize('NFC').toLowerCase().replace(/\p{Cf}/gu, '').replace(/[\s\p{Pd}_.+/]+/gu, ' ').replace(/schmalz|(?<!\p{L})k(?:ü|ue)chen/gu, '');
  return GRAIN_NAME_PATTERN.test(stripAccents(words)) || GLUTEN_GRAIN_PATTERN.test(words) || textBlocksSafe(words);
}

// Where an ingredient list turns into an allergen, facility or storage note, in
// the languages above, on accent-stripped text. "Contains 2% or less of" is
// still the list. A note in brackets ends it too ("whey (contains milk), salt"):
// that can only under-count, which sends the record to Claude. A glossary, so a
// note worded some other way can still count.
const LOW_PERCENT = ' ?:? ?(?:less than|(?:\\d+(?:[.,]\\d+)?|one|two) ?(?:%|percent|per cent))';
// That clause ends a list, so one that opens with it has lost its main ingredients.
const OPENS_WITH_LOW_PERCENT = new RegExp(`^ ?contains?${LOW_PERCENT}`, 'u');
const NOTE_START = [
  'may (?:also )?contain', `contains?(?!${LOW_PERCENT})`, 'al(?:l|[.·]l)?erg\\p{L}*', 'traces?',
  '(?:made|produced|manufactured|processed|packed|packaged|prepared) (?:in|on)', 'store', 'keep',
  'peut (?:aussi )?contenir', 'contient', 'fabrique', 'puede contener', 'contiene', 'trazas', '(?:elaborado|fabricado) en',
  'pot contenir', 'conte', 'pode conter', 'contem', 'puo contenere', 'tracce', 'prodotto in',
  'kann', 'enthalt', 'spuren', 'hergestellt', 'kan', 'bevat', 'sporen', 'geproduceerd',
].join('|');
const NOTE_PATTERN = new RegExp(`(?<!\\p{L})(?:${NOTE_START})(?!\\p{L})`, 'u');
const LIST_HEADING = /^ ?(?:ingr\p{L}*|zutaten|composition|composicion|composizione|composicao)(?!\p{L}) ?:?\s?/u;

/**
 * Where the product name ends when the list opens with it, word for word,
 * ignoring punctuation; 0 when it doesn't. `word` says what a word is.
 */
function endOfOpeningName(list, name, word) {
  const words = stripAccents(name.toLowerCase()).match(word) ?? [];
  let matched = 0;
  for (const found of list.matchAll(word)) {
    if (found[0] !== words[matched]) return 0;
    if (++matched === words.length) return found.index + found[0].length;
  }
  return 0;
}

/** Entries in the list's first sentence, up to a recognized note. A decimal comma doesn't separate. */
function countItems(list) {
  const note = list.search(NOTE_PATTERN);
  // "información sobre alérgenos": the whole entry is the note, not its tail.
  const body = note < 0 ? list : list.slice(0, Math.max(0, list.slice(0, note).search(/[,;.\n][^,;.\n]*$/)));
  const first = body.split(/\n|[.!?](?=\s|$)/).find((s) => /\p{L}/u.test(s)) || '';
  return first.replace(/(\d),(?=\d)/g, '$1.').split(/[,;]/).filter((s) => /\p{L}/u.test(s)).length;
}

/**
 * Is the "list" one item, like "Candy" or a product description? Jev scores
 * those as complete lists. Any one of these says yes, so a rule can only add
 * to what the others hold:
 * - it counts as one item as written ("Candy; may contain milk, soy");
 * - it opens with the product name, and counting that name as one item,
 *   however it's punctuated, leaves nothing else;
 * - it opens with a product name that has a comma in it;
 * - it opens with "Contains 2% or less of", the tail of a list whose start is gone.
 * Real one-ingredient foods go to Claude too. It counts separators, not
 * meaning: a description with a comma in it still reads as two items.
 */
function listsOneItem(text, productName) {
  const list = stripAccents(text.toLowerCase())
    .replace(/[^\S\n]+/g, ' ')
    .replace(/\n[\n ]*/g, '\n')
    .replace(/([,;]) ?\n/g, '$1 ')
    .replace(LIST_HEADING, '');
  if (countItems(list) < 2 || OPENS_WITH_LOW_PERCENT.test(list)) return true;

  const name = typeof productName === 'string' ? productName : '';
  const afterName = endOfOpeningName(list, name, /\p{L}+/gu);
  if (afterName > 0 && countItems(`name${list.slice(afterName)}`) < 2) return true;
  return /[,;]/.test(name) && endOfOpeningName(list, name, /[\p{L}\p{N}]+/gu) > 0;
}

/**
 * The code gates, run before Jev is asked: a hit names why the fast path
 * doesn't judge this record, and Claude answers alone. Null means ask Jev.
 */
function fastPathGate(product) {
  if (product.source !== 'openfoodfacts') return 'source';
  if (!String(product.ingredients_text ?? '').trim()) return 'no_text';
  const labels = Array.isArray(product.labels_tags) ? product.labels_tags : [];
  // Claim scope is subtle and it's ~4% of records: Claude reads the claim.
  if (hasGlutenFreeLabelTag(labels)) return 'gf_label';
  // Any other gluten-related label, in any language ("senza glutine" isn't
  // caught by the English-only helpers), or one naming a grain ("contains wheat").
  if (hasGlutenRelatedLabel(labels)) return 'label_text';
  // A gluten allergen tag nothing in the list explains: Claude gets the note.
  if (assessGlutenSignal(product)) return 'signal_note';
  return null;
}

// Glucose syrup and dextrose in the languages GLUTEN_GRAIN_PATTERN covers.
const GRAIN_SUGAR_PATTERN = /(?:gluc|gluk|glic)os|dextros|destros/iu;

/**
 * Every GLUTEN_GRAIN_PATTERN match in the list, each marked `sugar` when it
 * shares an ingredient entry (split on commas and semicolons) with a glucose
 * or dextrose word: "dextrose de blé", "glucose syrup (wheat)",
 * "Weizenglukosesirup". The split errs toward `sugar` when a grain and a
 * sugar share an entry, which only sends the record to Claude (T3).
 */
function grainMatches(text) {
  const matches = [];
  for (const entry of text.split(/[,;]/)) {
    const sugar = GRAIN_SUGAR_PATTERN.test(entry);
    for (const m of entry.matchAll(new RegExp(GLUTEN_GRAIN_PATTERN.source, 'giu'))) {
      matches.push({ word: m[0].toLowerCase(), sugar });
    }
  }
  return matches;
}

// GLUTEN_GRAIN_PATTERN's non-English words, for the "original (english)"
// style the prompt uses for flagged ingredients. English words, and words
// that mean something else in English (orzo is pasta, farro is farro), stay
// as they are.
const GRAIN_IN_ENGLISH = {
  trigo: 'wheat', cebada: 'barley', centeno: 'rye', malta: 'malt', sémola: 'semolina', espelta: 'spelt',
  mout: 'malt', griesmeel: 'semolina',
  blat: 'wheat', ordi: 'barley', sègol: 'rye', sèmola: 'semolina',
  blé: 'wheat', froment: 'wheat', orge: 'barley', seigle: 'rye', semoule: 'semolina', épeautre: 'spelt',
  gerste: 'barley', roggen: 'rye', malz: 'malt', dinkel: 'spelt',
  frumento: 'wheat', segale: 'rye', malto: 'malt', semola: 'semolina',
  cevada: 'barley', centeio: 'rye', malte: 'malt',
};
// The pattern's compound families (tarwebloem, Weizenmehl, Roggenmehl, Gerstenmalz).
const GRAIN_PREFIX_IN_ENGLISH = [['tarwe', 'wheat'], ['weizen', 'wheat'], ['gerst', 'barley'], ['rogge', 'rye']];
// "farina" is flour of any kind in Italian ("farina di riso"): name it only
// when the list names nothing more specific.
const VAGUE_GRAIN_WORDS = new Set(['farina']);

function grainInEnglish(word) {
  if (GRAIN_IN_ENGLISH[word]) return `${word} (${GRAIN_IN_ENGLISH[word]})`;
  const prefix = GRAIN_PREFIX_IN_ENGLISH.find(([p]) => word.startsWith(p));
  return prefix ? `${word} (${prefix[1]})` : word;
}

// "that it may contain gluten", not "no may-contain warning": an allowlisted
// trace (en:nuts, en:milk) can sit on a fast-path safe.
const FAST_PATH_SAFE_EXPLANATION = "No gluten ingredients are listed, and there's no warning that it may contain gluten.";

function fastPathResult(verdict, flagged) {
  return {
    mode: 'label',
    verdict,
    flagged_ingredients: flagged ? [flagged] : [],
    allergen_warnings: [],
    explanation: flagged ? `This product lists ${flagged}, which contains gluten.` : FAST_PATH_SAFE_EXPLANATION,
    // T2: a named grain Jev and the pattern agree on is high; a clean list is
    // a thinner basis than Opus's reading, so medium.
    confidence: verdict === 'unsafe' ? 'high' : 'medium',
    engine: 'jev',
  };
}

/**
 * The fast-path rule: `{ settled: true, via, result }` with a servable result,
 * or `{ settled: false, via }` naming why Claude answers. `via` is a fixed
 * enum, safe for analytics. `scores` are Jev's probabilities (askJev).
 */
function decideFastPath(product, scores) {
  const gate = fastPathGate(product);
  if (gate) return { settled: false, via: gate };
  if (!scores) return { settled: false, via: 'no_scores' };

  // NFC, so a decomposed "ble\u0301" matches the pattern's "blé".
  const text = String(product.ingredients_text).trim().normalize('NFC');
  const matches = grainMatches(text);
  const grains = matches.filter((m) => !m.sugar);
  const source = Math.max(...JEV_SOURCES.map((k) => scores[k]));

  // Unsafe needs Jev (a source question) AND the pattern (a named grain) —
  // neither alone settles anything — with no may-contain warning the match
  // could be sitting inside.
  if (source >= SOURCE_AT && scores.may_contain < SOURCE_AT && matches.length > 0) {
    // T3: a wheat-derived glucose syrup or dextrose is Claude's call (Opus
    // says caution/undeclared_source; the photo path's C27 says not-safe).
    if (grains.length === 0) return { settled: false, via: 'wheat_sugar' };
    const named = grains.find((m) => !VAGUE_GRAIN_WORDS.has(m.word)) || grains[0];
    return { settled: true, via: 'unsafe', result: fastPathResult('unsafe', grainInEnglish(named.word)) };
  }

  // Any allergen or trace tag off the allowlist blocks safe (fails closed).
  const tags = [...(product.allergens_tags || []), ...(product.traces_tags || [])];
  const tagged = tags.some(blocksFastPathSafe);
  // Any grain match, or a belt word, in the list blocks safe.
  const worded = matches.length > 0 || textBlocksSafe(text);
  const listOk = scores.is_ingredient_list >= LIST_OK_AT && scores.looks_complete >= LIST_OK_AT;
  const danger = Math.max(...JEV_DANGER.map((k) => scores[k]));
  if (!tagged && !worded && listOk && danger < CLEAR_BELOW) {
    // Last, so a hit here means nothing above stopped the safe. The first match
    // is the one recorded; `meat_name` stays first, as it has been since PR #47.
    if (nameMarksMeat(product.product_name)) return { settled: false, via: 'meat_name' };
    if (nameSuggestsGluten(product.product_name)) return { settled: false, via: 'grain_name' };
    if (listsOneItem(text, product.product_name)) return { settled: false, via: 'single_item' };
    return { settled: true, via: 'safe', result: fastPathResult('safe') };
  }
  let via = 'not_clear';
  if (tagged) via = tags.some(isGlutenRiskTag) ? 'gluten_tag' : 'unknown_tag';
  else if (worded) via = 'pattern_match';
  else if (!listOk) via = 'list_quality';
  return { settled: false, via };
}

/**
 * Parse and validate Claude's response
 */
function parseClaudeResponse(content) {
  if (!content || content.trim() === '') {
    return {
      mode: 'label',
      verdict: 'caution',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'Unable to fully analyze the product. Please review the ingredients manually.',
      confidence: 'low',
      caution_reason: 'other',
    };
  }

  try {
    const jsonMatch = content.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('No JSON found');

    const result = JSON.parse(jsonMatch[0]);

    result.verdict = normalizeVerdict(result.verdict);

    result.mode = 'label';
    // The missing-context marker is set by the handler from context
    // construction only. Whatever the model emits — including a stray
    // "result_reason" if crowd-edited ingredient text reads like an
    // instruction — must not reach the client as an evidence-backed result
    // wearing the missing-data flag.
    delete result.result_reason;
    result.flagged_ingredients = result.flagged_ingredients || [];
    result.allergen_warnings = result.allergen_warnings || [];
    result.explanation = result.explanation || '';
    result.confidence = result.confidence || 'medium';
    // Decision 006: every caution names one reason from the fixed list.
    const cautionReason = normalizeCautionReason(result.verdict, result.caution_reason);
    if (cautionReason) result.caution_reason = cautionReason;
    else delete result.caution_reason;

    return result;
  } catch {
    return {
      mode: 'label',
      verdict: 'caution',
      flagged_ingredients: [],
      allergen_warnings: [],
      explanation: 'Unable to fully analyze the product. Please review the ingredients manually.',
      confidence: 'low',
      caution_reason: 'other',
    };
  }
}

// Re-export shared utils + local functions for testing
export {
  CLAUDE_PROMPT,
  analyzeWithClaude, // real prompt + callClaude + parse path, for the live evals in tests/api/evals
  parseClaudeResponse,
  buildIngredientContext,
  assessGlutenSignal,
  hasGlutenFreeLabelTag,
  adverseGlutenLabels,
  unrecognizedGlutenLabels,
  isGlutenFamilyTag,
  GLUTEN_GRAIN_PATTERN,
  fastPathGate,
  blocksFastPathSafe,
  decideFastPath,
  lookupOpenFoodFacts,
  lookupUSDA,
  lookupProduct,
  lookupNutritionix,
  lookupUpcItemDb,
  checkRateLimit,
  incrementRateLimit,
  formatTimeRemaining,
  _setRateLimitMap,
  _getRateLimitMap,
};
