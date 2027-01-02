# GlutenOrNot Improvement Roadmap

## Overview
A prioritized todo list for improving the GlutenOrNot monorepo (web PWA + React Native mobile app). Designed for collaboration.

---

## Planning (In priority order)
### iOS app
- [x] release latest version with fixes from what broke in v1.0. **OWNER = Roy** — long superseded (v1.1.x → v1.2.0 → v1.3.0 all shipped; latest submitted 2026-07-07)

### Android App
- [ ] Build and release initial Android app on google play store **OWNER = Batch**

### In app star rating prompt ✅
 - [x] Native iOS rating prompt via `expo-store-review` (2026-07-06): fires on the result screen 2s after a successful scan, once lifetime scans ≥ 3, at most once per install (`mobile/services/review.ts`); all failures swallowed so it can never break a result. Shipped in iOS 1.3.0.
 - [x] **Make the ask measurable + add a real write-review path** (2026-09-15, PR #27, `plans/review-prompt-visibility-2026-09-15.md`): triage found the prompt works but is structurally blind — the system sheet collects stars only (never a written review), Apple gives no callback and suppresses it silently, and App Store Connect showed 4 ratings / 2 written reviews (Feb 2026) while ~100 devices crossed the threshold. Fix: content-free `review_prompt` event (`requested` after `requestReview()` resolves — never on TestFlight; `store_opened` on link tap) via `POST /api/review` (**live**), and the result-footer "Run into an issue? Share your feedback" form link (zero submissions since launch) replaced by "Your feedback matters! Write us a review" → App Store compose sheet, gated at 3 scans (**in iOS 1.5.1** with the retake screen; build 2 was rejected 2026-10-19 for an iOS 27 launch crash, and build 3 was resubmitted 2026-10-24 and went public 2026-10-25; `store_opened` verified on TestFlight). Read: automated since 2026-11-09 as the Reviews line of the Monday snapshot (`reports/weekly-snapshot/README.md`) — `requested` vs the public rating count per storefront, `store_opened` (distinct ids) vs written reviews, `app_version NOT LIKE '%-rc%'`, against the 2026-11-09 baseline (ratings US 3, GB 1; written reviews US 2). It flags at 20 cumulative `requested` with no new rating, or once 2027-01-08 passes with none.

### Privacy claims accuracy
> Surfaced 2026-07-06 while building Recents: the per-scan PostHog events (since 2026-05-31; hashed IP, verdict, city-level geo) sit uneasily under the current claims.
- [x] Update the App Store privacy label from "Data Not Collected" → "Data Not Linked to You" (Usage Data, Coarse Location) — done with the v1.3.0 submission (2026-07-07)
- [x] Reword the privacy policy to describe the anonymous per-scan events accurately — new "Anonymous Analytics" section + PostHog and Sentry added to Third-Party Services, "No location data" bullet corrected to "no precise location" (2026-07-06, caught by /grill: don't re-date a policy while it contains a known-false line)

### Restaurant Menu Scanner Enhancement
#### Phase 1 — Backend-only (no app update required) ✅
- [x] Update Claude prompt in `api/analyze.js` to auto-detect menus vs. ingredient labels
- [x] For menus: format `explanation` as item-by-item breakdown (safe first, color-coded emoji indicators)
- [x] Populate `flagged_ingredients` with caution/unsafe items and reasons
- [x] Bump `max_tokens` from 1024 to 2048 for longer menu responses
- [x] Add menu-response test fixture to `web/tests/fixtures/claude-responses.json`

**How it works**: Claude auto-detects from OCR text whether it's a menu or ingredient label. For menus, it returns the same response schema the app already renders — no mobile update needed. The `explanation` field contains a structured item-by-item list, and `flagged_ingredients` calls out what to avoid.

#### Phase 2 — Rich mobile UI (requires app update) ✅
- [x] Add `mode` field and `menu_items` array to API response schema: `[{ name, verdict, notes }]`
- [x] Update Claude prompt to return structured JSON with `menu_items` instead of emoji-formatted explanation
- [x] Build `MenuResultCard.tsx` component with color-coded rows grouped by verdict (safe first)
- [x] Add summary badge showing item counts per verdict (replaces single "Caution" badge)
- [x] Add prominent "ask your server" disclaimer banner
- [x] Route between `ResultCard` (ingredients) and `MenuResultCard` (menus) in `result.tsx` based on `mode` field
- [x] Update `mobile/constants/verdicts.ts` with `MenuItem` type and `mode` field
- [x] Validate and filter malformed `menu_items` in `parseClaudeResponse`
- [x] Add test fixtures and tests for structured menu responses
- [ ] Add filter bar in `MenuResultCard` (All | Safe | Caution) to narrow results — deferred

#### Future Improvements
- [ ] **Multi-photo menus**: Let users take multiple photos of a multi-page menu, stitch OCR text before analysis
- [ ] **Prompt for full capture**: If OCR text looks truncated, instruct Claude to note "I can only see part of the menu — try capturing the full page"
- [ ] **Menu item deep-dive**: Tap a menu item to ask the server about its likely ingredients (useful when menus don't list ingredients)

### Visual Polish
> Largely addressed by the V2 "Clinic" redesign (see Past 2.2). Remaining items below.
- [x] Improve screenshots for Apple/Android app store listings — new V2 iOS set in `mobile/store-assets/appstore/` (Android still TODO)
- [ ] Consider a subtle animation on load 
- [x] Add subtle shadows/depth to cards — verdict card uses `--gon-shadow-card`
- [ ] Add micro-interactions (button feedback, transitions)
- [ ] Consider a light/dark mode toggle

### Support for languages outside English
- [x] Testing and upgrading the prompts to translate ingredients in other languages (Spanish to start)
- [x] Add Dutch ingredient vocabulary, allergen phrases, and café-dish watchlist (Amsterdam trip)
- [x] Add Catalan ingredient vocabulary, allergen phrases, and dish watchlist (Barcelona trip)
- [x] Add "Traveler Context" rule — non-English menus get show-the-server phrase in caution notes
- [x] Add French glossary block — ingredients, allergen phrases, dish watchlist (2026-07-06; prioritized by PostHog: `fr` detections + Canada traffic)
- [ ] Add Portuguese ingredient vocabulary and allergen phrases
- [ ] Add Italian / German glossary blocks
- [ ] Add UI language indicator badge on result screens (optional, deferred)

### Verdict calibration
> 90 days to 2026-08-28 (PostHog): OCR verdicts 172 caution / 56 safe / 23 unsafe — **69% caution**, and only 4 of the 172 cautions at `confidence: high`. When 7 in 10 scans say caution, caution carries no information.
- [x] Honor an explicit gluten-free label claim (`api/analyze.js` prompt, decision 003, `plans/gf-label-claim-2026-08-28.md`): a regulated claim (FDA 21 CFR 101.91 / EU 828/2014, <20 ppm) now lifts ambiguous-ingredient cautions (natural flavors, maltodextrin, modified starch, spices, hydrolyzed protein of unstated source) to `safe` with the label named as the reason; oats (unless certified — relaxed by decision 004 below), a listed gluten source, and may-contain / shared-equipment advisories still win; "hydrolyzed vegetable protein" narrowed to unstated-source only. Gated by a 16-case live eval in the repo (`web/tests/api/evals/`, `RUN_LIVE_EVALS=1`): baseline 8/16 → 16/16 on two runs, zero false-safe. `gf_claim_present` on OCR `scan` events measures the effect (2026-08-28, PR #23)
- [x] Read the gluten-free claim's effect (**done 2026-12-27**, tables in `plans/gf-label-claim-2026-08-28.md`, now closed): caution on 5 of 14 photos with a claim against 78 of 107 without, and on 1 of 11 labeled barcodes. T1 and T3 stay
- [x] A whole-product gluten-free claim now covers oats, on both paths (decision 004, `docs/decisions/004-gf-claim-covers-oats.md`, 2026-09-16): a GFCO-certified fig bar came back caution twice — by photo because the mark is on the front and the ingredients on the back (the T2 "certified clears oats" exception was unreachable in one frame), and by barcode because the path still ran the pre-003 "all oats caution" rule and read the label-vs-auto-derived-gluten-tag pair as a conflict. Fix: T2 flipped (the regulation holds a labeled product's oats to the same 20 ppm; explanation adds an avenin clause), the claim block ported to `api/barcode.js` with the HVP narrowing (T5 reversed), `assessGlutenSignal` note rewritten so the label wins, caution copy for unlabeled oats points at the barcode. OCR eval 22 → 27 cases (5 flipped to safe; 23–27 new, incl. a Spanish claim + avena and a two-product frame), new 15-case barcode eval (`barcode-gf-claim-cases.js`, incl. the grill cases: label + gluten tag + no oats → caution; `en:contains-gluten` and free-text "very low gluten" → never safe, even beside a `no-gluten` tag; wheat/barley/rye-specific tag + label + oats → caution; unrecognized free text "not suitable for celiacs" → never safe, and unrecognized positive free text never demotes a labeled product; safe-with-oats explanations must end with the one prescribed avenin-caveat sentence, asserted verbatim): 42/42 live, zero false-safe on the final prompts. `gf_label_present` on barcode `scan` events is the measurement. Two grills (mine, then two rounds of Pi/astra on PR #29) caught five real seams before ship: the allowlist dropped adverse and unrecognized free-text tags to the same context as "no label", the label-wins note fired on a grain-specific tag, the barcode note explained a gluten tag away as "oats" without checking for oats, and an ingredient-level "gluten-free oats" + natural flavors was talked into safe 3/5 until the prompt said the ingredient-level claim does NOT lift the verdict. The back-panel photo of a certified product still returns caution (no whole-product claim in frame) — the barcode is the honest path for small packages
- [x] A label cut off at the top or bottom of its ingredient list can't come back `safe` (`applyIngredientListGate`, `api/analyze.js`, decision 005, PR #31, 2026-09-22): from the jev-sandbox truncation test (`plans/jev-findings-handoff-2026-09-18.md` finding 5 — Claude called 39 of 600 half-cut gluten labels `safe`, every one because the cut removed the gluten word). A photographed label needs an ingredients heading starting its line (the start) and, after every heading, a line-ending full stop (the end) before `safe`; otherwise `caution` with retake copy. Replay with a heading added: 13/13 end cuts caught (the database text has no headings, so the start-cut replay isn't selective). Real photos (`test-cases/`, Vision): 8/8 complete label reads pass (6 iPhone photos, 2 grocery screenshots); 4/4 top crops with text, 2/2 bottom crops and 2/2 side crops caught (all pinned in `web/tests/fixtures/real-label-ocr.json`). A bottom-cut sweep over the real lists (34 cuts) catches all but 3 named leaks, pinned as a test. Grilled by an in-session agent and six rounds of an Opus 5.5 Herdr session (final: SHIP). `list_gate` on `scan` records each downgrade. Code-only: no prompt change, no eval spend, no iOS build
- [x] Read `list_gate` (**done 2026-12-27**, in decision 005): it fired on 11 of 57 label photos in the first two weeks, and holds back about 45% of the photos Claude calls `safe`. No language stands out; half the `no_heading` reads had 600+ characters. The follow-up is issue #58
- [ ] Ingredient-list gate, the side-cut leak: consider a prompt rule for words cut at the frame edge (needs a live eval run)
- [ ] Ingredient-list gate: a list printed with no final full stop can never pass the end check (36 of 365 photo scans were `no_end` in the 30 days to 2027-01-01). A position-based check runs in shadow (PR #70, `list_end_position`, `plans/list-end-position-2027-01-01.md`); no rule tested so far is safe to switch on, and the measurements are in `AGENTS.md`. Next: read the shadow values about 2027-01-16; a real answer needs a few hundred reads per rule with each photo checked by eye.
- [ ] Eval cases from 2027-01-01: `fr-mayonnaise` came back `caution`/`incomplete` on one of two FULL samples (over-cautious), and a canned chicken read with modified food starch came back `safe` once (possible decision 006 meat-rule miss).
- [x] Relaxing the ambiguous-ingredient list itself when *no* claim is present (decision 006, `docs/decisions/006-caution-means-a-specific-reason.md`, `plans/verdict-calibration-2026-09-23.md`, 2026-09-23): caution now means a specific reason to worry. Every caution names one `caution_reason` (`oats`, `may_contain`, `conflict`, `undeclared_source`, `incomplete`, `other`); unnamed natural flavors, spices, maltodextrin, dextrin, modified starch, glucose syrup, caramel color and HVP of unstated source are no reason on their own outside meat and poultry products (US/EU/UK/CA/AU law makes wheat be named). Same rule on both paths; `caution_reason` on `scan` events measures it. New 44-case calibration eval (`calibration-cases.js`, both paths); claim-rule cases that leaned on natural flavors re-derived with plain oats. Baseline: 68% photo / 65% barcode caution over the 60 days to 2026-09-23
- [x] Day-28 read (**done 2026-12-27**, tables in `plans/verdict-calibration-2026-09-23.md`, now closed): barcode caution 7% (target ≤ 40%, met), photo caution 60% (missed), `other` 1 of 73 cautions (met). 43 of the 62 photo cautions were `incomplete`; without those, photos sit at 32%. No user has reported a false safe (owner, 2026-12-27)
- [x] A photo we can't read fully is a retake, not a verdict (decision 009, `plans/retake-state-2026-10-11.md`, Part B of the calibration plan): the API sets `retake_reason` (`no_heading` | `no_end` | `too_little_text` | `unclear`) on a label caution whose one reason is `incomplete` and that has nothing else to show; iOS shows a "Retake the photo" screen with a "See what I could read" way out, and the next photo carries `retake_after`. No verdict rule changed, no eval spend. API half live since 2026-10-16 16:29 UTC (PR #43); app half in iOS 1.5.1 with the write-review link (build 2, submitted 2026-10-18, was rejected 2026-10-19 under 2.1(a), crashing on launch on iOS 27; build 3 with the UIScene fix, PR #45, was resubmitted 2026-10-24)
- [x] Retake day-14 read (**done 2026-11-08, official tables in the plan**: 6 of 7 retakes came back as retakes again, which led to one retake per scan; `list_heading_word` true on 2 of 8, so no gate investigation. Was due 2026-11-08 11:34 UTC; 1.5.1 went public 2026-10-25 11:34:52 UTC, recorded in the plan's Execution notes; day 14 after the 1.5.1 public release, day 28 if fewer than 20 retake responses; queries in `api/ANALYTICS.md`): the loop alarm, retake outcomes (2a/2b kept apart), held-back-by-D4 count, and the `list_heading_word` share of `no_heading` blocks (≥ half → gate investigation)
- [x] One retake per scan (`plans/retake-one-max-2026-11-08.md`, decision 009 amended 2026-11-08). The day-14 early run found 6 of 7 retake photos asked for another retake. Now a photo carrying `retake_after` gets the amber card with the same verdict, and `retake_withheld` records the held-back reason. Server-only, no eval spend. PR #46, merged as `9cafe67`, LIVE 2026-11-08 03:59 UTC and production-checked the same minute
- [x] Issue #50, a small label blurred and read "incomplete" (2026-11-21): the list-end note (PR #53, decision 005's 2026-11-21 amendment; a gate `no_end` is the amber card with check-the-end copy, never a retake; live 2026-11-22 ~01:45 UTC) and the close-focus camera zoom (PR #52 → iOS 1.5.2, submitted 2026-11-23 ~02:16 UTC).
- [x] Read the list-end note (**done 2026-12-06**, tables in decision 005's amendment): the retake loop is gone (one `no_end` straight after a `no_end`, against 10 before), and 7 of 12 people stopped after the note, so it lands as an answer. `no_end` fell from 22% to 9% of label photos, mostly because the loop went away. `safe` with the note is not worth trying: about a dozen photos in two weeks, and nothing shows those lists were complete
- [x] After 1.5.2 went public (2026-11-23 16:24:37 UTC): **watch done 2026-12-06**. Sentry is clean; barcode scans per session are flat (1.49 on 1.5.1, 1.51 on 1.5.2), so the zoom stays as it is; `incomplete` photo cautions went from 45% to 42%, within noise. Details in `mobile/RELEASE.md`'s 1.5.2 header
- [ ] App Store "Header and Search Results" image (new, optional; 5244 × 2950 or 3840 × 1646): design one alongside the pending screenshot refresh
- [x] One retake per scan, follow-up read (**done 2026-12-06**, day 28, split at the list-end note; tables in `plans/retake-one-max-2026-11-08.md`, now closed): keep the cap. 29 of 41 retakes were still unreadable but got the amber card, not a second screen. `unclear` is under a third of query 1 and its retakes clear best (5 of 14), so no T1 flip
- [ ] Ingredient-list gate: the heading investigation (issue #58). `list_heading_word` was true on 26 of 36 `no_heading` scans, and `no_heading` retakes cleared 0 of 11. Tester photos of packs where "Ingredients" isn't at the start of its line or has no colon, pinned in `real-label-ocr.json`, never logged text
- [ ] "Free from" lines block the retake screen (found on the 1.5.1 TestFlight, 2026-10-18): Claude files a package's "Free from 8 major allergens (includes wheat)" under `allergen_warnings`, so `retakeReasonFor` keeps the amber card (T8), and the card shows the line under "ALLERGEN WARNINGS" with a ⚠. Size it with the day-14 read's query 3; the fix is server-only but touches the prompt (eval gate, own PR)
- [x] Claude on Opus 5.5 at effort `low`, in fast mode (PR #56, decision 010, merged as `0a71560`, **LIVE 2026-12-06 17:37 UTC**): in the probe, Claude's barcode p50 fell from 2.9 s to 0.95 s and its photo p50 from 2.6 s to 1.2 s. The FULL eval passed with 0 false-safe, every sample answered in fast mode. `CLAUDE_SPEED=standard` is the kill switch.
- [x] Opus 5.5 speed read (**done 2026-12-27**, in decision 010): `claude_ms` p50 fell from 2.72 to 1.09 s on photos and from 2.61 to 0.98 s on barcodes, every direct answer in fast mode. The fallback answered 3 real scans at the new pin on 2026-12-18
- [x] Opus 5.5 spend against the caps (**2026-12-27**): fine under the cap, confirmed by the owner
- [ ] Issue #57: a photo of two products where one label lists wheat gets `caution`, not `unsafe` (IMG_6208). A prompt change, so its own PR and the FULL eval with zero false-safe, and the frozen set's two-product case must still pass

### Scan History
- [x] **iOS**: Recents screen — last 50 scans in AsyncStorage, tap reopens the saved result, Clear All, history button on the camera controls; privacy policy updated to cover local storage (2026-07-06, ships with next iOS build)
- [ ] **Web**: Store recent scans in localStorage + show history in a simple list
- [ ] Allow "scan again" from history (web)

### Barcode Scanning ✅
- [x] Barcode scanning via expo-camera (EAN-13, EAN-8, UPC-A, UPC-E)
- [x] Waterfall product lookup: Open Food Facts → USDA → Nutritionix → UPCitemdb (added 2026-07-18 after Nutritionix killed its free tier; keyless trial, 100/day, extracts retail-listing ingredient statements with a reliability caveat, ≥12-digit codes only + returned-code match guard)
- [x] Claude analysis of retrieved ingredients
- [x] Shared rate limiting across analyze + barcode endpoints (`api/_utils.js`)
- [x] **Jev fast path** (decision 007, `plans/jev-fast-path-2026-09-24.md`). **Stage 2 (`full`) has been live since 2026-11-08 ~20:05 UTC**, after shadow from 2026-09-25 and Stage 1 (`unsafe` served) from 2026-10-18. It's tracked on the PostHog dashboard "Jev fast path: production bake-off".
  - TypeSafe's Jev answers first on Open Food Facts barcodes it's sure of. Jev itself takes ~0.2 s against Opus's ~3 s; the response adds the database lookup.
  - Claude runs on every scan and audits each settled verdict (`engine_audit`). The F5 tripwire watches for a served `safe` that Claude disputes.
  - Stage 2 waited on two preconditions. The F4 data gate cleared 2026-10-18 (50 shadowed safes, 0 disagreements). The product-name meat check shipped in PR #47 (2026-11-08): a meat or poultry word in the name holds a fast `safe` for Claude, and the name never goes to TypeSafe.
  - The first two F5 disputes (2026-12-01 and 12-02) led to the incomplete-record checks, live since 2026-12-16 (PR #59): a name that suggests a gluten-grain food, or a one-item list, holds a fast `safe` for Claude.
- [ ] **Allowlist `detected_language` on photo `scan` events** (found in PR #59). It's copied from the model's reply unchecked, as `confidence` was until that PR.
- [ ] **Fix the shared `isGlutenFamilyTag`** (decision 007 follow-up). It's case-sensitive and English-only, so it misses `en:Glutine` and ~12 other forms. The fix changes Claude's inputs, so it needs its own eval run.

### Error Monitoring & Observability
- [x] Investigate why GLUTENORNOT-MOBILE-2 fires despite not_found filter — filter added post-1.1.0, not yet shipped
- [x] Add Sentry `beforeSend` filter for not_found as belt-and-suspenders (`mobile/app/_layout.tsx`)
- [x] Add server-side barcode miss logging in `api/barcode.js` (Vercel logs)
- [x] Rate-limit duplicate barcode lookups client-side (1 min TTL, `mobile/app/index.tsx`)
- [x] Add `SENTRY_AUTH_TOKEN` locally for source map uploads during prebuild (exported in `~/.zshrc`; source maps uploaded on 1.1.1 build 2026-04-14). Future: move to EAS secret when switching to EAS builds.
- [ ] **TODO (post-1.1.1 release — manual browser tasks, deferred from 2026-04-14):**
  - [ ] Set up Sentry alerts on `glutenornot-mobile`: (1) new error-level issues, (2) warning-level event spike (Sentry dashboard → Alerts)
  - [x] Verify Vercel production env vars — **verified missing** via `GET /api/health` → `services.barcode_fallbacks` (2026-07-06): neither USDA nor Nutritionix keys are set in prod, so the barcode waterfall has been Open Food Facts-only since launch
  - [x] Add `USDA_API_KEY` to Vercel prod — done 2026-07-06; `/api/health` shows `usda: configured` and the key validated against the USDA API. Nutritionix left unset (optional third-tier fallback; add `NUTRITIONIX_APP_ID`/`NUTRITIONIX_API_KEY` if ever wanted)
- [x] Ship new app build to deploy not_found filter fix + above changes (v1.1.1 submitted 2026-04-14)
- [x] Suppress `ocr_failed` Sentry noise (wrapper + `beforeSend`) — ~95% of events, non-actionable photo-quality failures; MOBILE-2 resolved (2026-06-01)
- [x] Fix 503 outage from retired Claude model (→ `claude-sonnet-4-6`); add deep health canary (`api/health.js` `?deep=1` + `HEALTH_CHECK_TOKEN`) + external uptime monitor so model/key outages alert within minutes (2026-06-18)
- [x] Classify backend Claude failures (`callClaude`/`ClaudeError` in `api/_utils.js`): retry transient overloads, log real Anthropic `{kind,status,detail}`, surface retryable vs persistent to clients (PR #14, 2026-06-18)
- [x] Same-model fallback when the direct Claude call fails (PR #37, decision 008, 2026-09-29), after three whole-app outages in two weeks: credits ran out on 09-16, the spend limit was hit on 09-24, and on 09-29 our org's credentials failed with an empty-body 503 on every model. `callClaude` makes one attempt at the same Opus 4.8 through OpenRouter, Bedrock/Vertex only, with zero data retention, on `overloaded` / `auth` / `credit` / `model_retired` / `empty`. `scan` events carry `claude_via`, and the deep check pings the fallback without deciding `healthy`. Three rounds of Pi/Luna grill. The live evals ran 87/87 through the fallback with zero false-safe. It was proven in production by disabling the Anthropic key, when two real scans went through it. How it combines with Jev, plus the known gaps: `api/ENGINES.md`. Two UptimeRobot monitors since PR #41: the direct route on `?deep=1`, and the fallback alone on `?deep=1&check=fallback`
- [x] Retry upstream Claude connection-timeouts (Cloudflare `522`) in `callClaude`: **done 2026-09-29**. Every 5xx now classifies as `overloaded`, so a 520–527 from Cloudflare in front of `api.anthropic.com` is retried and then taken by the OpenRouter fallback (decision 008). Other 4xx stay `error`, unretried. It had been parked since a single 522 reached a user unretried at 2026-07-22T12:13:23Z (1 scan, 1 user, self-recovered). The revisit trigger, "next time `_utils.js` is open", fired with the fallback PR (#37).
- [ ] **Parked (cosmetic): replace `url.parse()` with the WHATWG `new URL()` API.** Fires a Node `DEP0169` DeprecationWarning on every `/api/health` hit (22×+ since 2026-06-18; Vercel files it under "error" level though it's only a warning), cluttering the runtime-error view. Harmless — no user/functional impact. **Revisit trigger:** fold in next time `/api/health` or its deps are touched. (2026-07-22)
- [x] Add 5s per-source timeouts to barcode lookups (OFF/USDA/Nutritionix) so a slow upstream reads as a miss instead of a client timeout — fixes GLUTENORNOT-MOBILE-7 (2026-07-06)
- [x] Track `scan_failed` PostHog event (reason: not_found | ocr_failed | rate_limited | claude_error | server_error) so scan success rate is measurable (2026-07-06)
- [x] Add `confidence` + `had_ingredient_data` properties to the `scan` event to split barcode cautions into "no OFF data" vs real judgement calls (2026-07-06)
- [x] Report USDA/Nutritionix key presence in `/api/health` (`services.barcode_fallbacks`, visibility-only — never flips `healthy`) (2026-07-06)
- [x] Instrument OCR captures: `image_kb` + `ocr_chars` on `scan`/OCR `scan_failed` events — decides the capture-assist fork (aiming vs blur; **decided 2026-08-13: aiming, not blur — but the plan closed without shipping a client fix, goal already met at 7.4%**) via failure-vs-success `image_kb` distributions; see `plans/ocr-capture-assist-2026-07-18.md` (PR #17, 2026-07-18)
- [x] Handle poor connectivity on the client: pre-flight `expo-network` check on both scan paths (fail fast + connectivity-framed "offline / weak connection" copy) so a dropped or flaky connection stops reading as an app failure — the client-side complement to the backend per-source timeouts above. Root-caused from a 2026-07-11 report (client timeout + device IP change mid-session; backend healthy) (PR #15, 2026-07-11)
- [x] Hard safety floor: an OCR extraction under 100 chars can never return `safe` (`applySafeVerdictFloor`, `api/analyze.js`) — threshold is the 10th percentile of successful extractions (p10 97.6, median 725), not a round guess; one 3-char read returned `safe` on 2026-07-19 and every other sub-threshold read had degraded to caution on its own (2026-08-13, PR #22)
- [x] Add `app_version` (via the `X-Client-Version` header) + `model` to scan events so releases and model swaps are attributable — every event previously carried only `$lib_version: posthog-node`, the SDK's version, which is why 1.4.1's capture work could not be measured (2026-08-13, PR #22; ships with iOS 1.4.2)
- [x] Exclude App Store review traffic from scan analytics **by rule, not identity** (PostHog cohort 481139 + inline predicate; `reports/weekly-snapshot/README.md`) — it was 14 of 35 `ocr_failed` events in the 30 days to 2026-08-13 and recurs after every submission, since `distinct_id` is a hash of the client IP (2026-08-13)
- [ ] Auto-retry with backoff (1–2 attempts) on `network`/`timeout` so a slow-but-alive connection still lands without a user retry (deferred from PR #15; not currently scheduled — connectivity work, independent of the closed capture-assist plan)
- [x] Fire a **client-side** `scan_failed` (reason: `timeout`/`network`) via the `POST /api/track` beacon — previously a client timeout logged only a Sentry `warning` and the server logged a *success*, so connectivity failures were nearly invisible in PostHog (made the 2026-07-11 incident hard to triage) (capture-assist Phase 2, 2026-07-19; ships with iOS 1.4.0)
- [x] **Weak-signal OCR upload** (`plans/weak-signal-upload-2026-08-28.md`) — from a 2026-08-28 field incident on 2-bar LTE: three attempts for one verdict, and the two failed attempts left *no* telemetry (user-cancel is an `AbortError` the client dropped before Sentry or the beacon fired). The OCR upload is p50 408 KB raw / ~545 KB on the wire (1024px @ JPEG 0.7) — 10–45 s on a rural uplink before the server even starts; the 30 s copy then told the user to *restart* it. **Phase A done 2026-08-28**: `ocr_ms`/`claude_ms`/`total_ms` on `scan` (the server leg is measured for the first time — decision 002's Opus-latency revisit trigger now has data), `cancelled` + `elapsed_ms` accepted by the beacon. **Phase C done 2026-08-28** (client, unreleased): the OCR request moved from `fetch` to XHR so the screen shows "Uploading photo… N%" and switches to "Reading ingredients…" once iOS reports the body sent (handed to the network stack — it can run a few seconds ahead of the server on a slow uplink); the slow copy is per phase with its own clock (30 s uploading: "Slow connection — still uploading…"; 20 s server-side: a non-prescriptive "still working" — the first cut showed "cancel and try again" the instant a long upload landed, caught by /grill); the screen beacons `cancelled` + `elapsed_ms` on user cancel and `interrupted` (no elapsed) when the app goes to the background mid-scan (moved from resume to the background transition after /grill — resume raced the dead socket and the 60 s timer; a transient `inactive` no longer kills a scan), on both scan paths (timeout/network carry `elapsed_ms` too). Also closed by /grill: a Cancel during the photo resize now aborts (the request used to go out anyway), and RN's XHR `timeout` event is handled (it used to hang the spinner). **Phase B done 2026-08-28**: JPEG 0.7→0.6 by measurement on nine real labels (table in the plan; 0.5 lost 5.1% on the densest label); ~15% fewer bytes, so T2 (multipart, ~25%) is the next lever as its own PR. **Phase D: iOS 1.4.3 submitted 2026-08-28** (PR #24 merged `3adef89`, tag `v1.4.3`); TestFlight scans showed `image_kb` 339/347 vs the 0.7-era p50 of 408 and server `total_ms` 3.4–4.2 s. **D2 read done 2026-12-27** (tables in the plan, now closed): `image_kb` p50 256–292 against 418 on 1.4.2, `ocr_failed` 3.9% against 7.4%, no photo timeouts, and `cancelled` / `interrupted` arriving from real installs. T2, T7 and T8 stay at their defaults.
- [ ] Overall barcode-waterfall deadline (~20s elapsed → stop trying sources) — with UPCitemdb the worst case is now 6 fetches × 5s = 30s before Claude, exactly the client abort budget; per-fetch budgets alone no longer guarantee headroom (deferred from PR #16)
- [ ] NOTE (privacy, from /grill on PR #16): `scan_failed` must never carry the scanned barcode — the privacy policy promises "no record of what you scanned" and a UPC resolves to a product name. Missed barcodes live only in ephemeral Vercel logs. If a durable coverage metric is ever wanted, that's a deliberate privacy-policy amendment first, code second.
- [ ] Reconcile "server completed but client timed out": idempotency key + short server-side result cache so a retry returns the already-computed verdict instead of re-running Claude (avoids the wasted analysis call; low urgency at current scale) (deferred from PR #15). NB since the client beacon (2026-07-19): this scenario now double-counts — the server emits `scan` (success) while the client beacons `scan_failed`/`timeout` for the same attempt; weekly reviews computing failure rates should note the overlap.
- [x] Improve "not found" UX → **Barcode recovery** (`plans/barcode-recovery-2026-09-05.md`, PR #25 merged 2026-09-05, grilled twice): a barcode dead end — 404 `not_found`, or a 200 the server now marks `result_reason: "missing_context"` (no ingredient/allergen context; set only on that branch, never from prose) — lands on a persistent neutral state ("Product not found" / "Not enough information") instead of a toast or an amber verdict, and one tap opens a photo-only camera (barcode detection off for the whole flow, labelled exit, same control positions; exit silently ignores the same code for 60 s). Those states never touch history / scan count / rating. Measured by the content-free `barcode_recovery` funnel (`POST /api/recovery`; flow_id + reason + stage + bounded enums; contract in `api/ANALYTICS.md`) — primary read at day 14 after the public release: unique flows with a displayed *label* result ÷ unique flows that started a photo; pilot target ≥50%. The api half is live; the client half shipped as **iOS 1.5.0** (build 2 submitted 2026-09-05, rejected under 5.1.1(iv) for the unrelated camera pre-permission button; build 3 resubmitted 2026-09-06 via PR #26; TestFlight smoke on build 1 proved every funnel stage on device). The Open Food Facts "add this product" link was deliberately not built (no submit-product UI this release).
- [x] Barcode recovery, straight to the camera (PR #64, in iOS 1.5.3, submitted 2027-01-02): the read (2027-01-01, `api/ANALYTICS.md`) found 37% of dead ends never start a photo, so the full-screen prompt is replaced by the photo camera with a notice over it. Left: compare shown → photo_started with the 63% baseline 14 days after 1.5.3 is public.
- [x] Barcode recovery, step 2: an empty Open Food Facts record falls through to USDA (PR #71, live 2027-01-02 04:17 UTC, `plans/usda-fall-through-2027-01-01.md`). USDA only, not UPCitemdb, and it fails closed: any label, traces tag or gluten-suggesting name keeps the scan where it is, and USDA's ingredients are used only when every request answered in full and all matching records agree. The same PR fixed the USDA lookup itself, which had answered no scan in 30 days (it sent one digit form; USDA matches only the digits it stores). Left: read `primary_empty` by value about 2027-01-16 for the rescue rate.
- [ ] Return visits (iOS 1.5.3, PRs #66/#67): fix the two reads in `api/ANALYTICS.md` before first use (a Sunday scan can carry next Monday's cohort and count as returning; returns can exceed starts; the divisor is unguarded), then run them from 1.5.3's public release date.
- [ ] Return visits: validate the stored cohort state in `mobile/services/storage.ts`. Any three strings pass today, so a corrupt `firstWeek` makes the server drop both values for good.

### Mobile App Features (folded in from CLAUDE.md, 2026-07-31)
- [ ] **Favorites**: Save products you buy regularly
- [ ] **Share results**: Share verdict as image/text
- [ ] **Haptic feedback**: Vibrate on verdict (success/warning patterns)
- [ ] **Dark mode**: Match system preference (see also the light/dark toggle under Visual Polish; dark mode is undesigned — Clinic design system has no formal dark spec)
- [ ] **User accounts**: Sync history across devices (lower priority)
- [ ] **Parked (2026-12-15): on-device OCR with Apple Vision.** Reading the label on the phone would skip the photo upload and the Google Cloud Vision call. Built and reviewed on two local branches (`feat/on-device-ocr-api`, `feat/on-device-ocr-ios`), never merged. An offline test on 16 real label photos stopped it: only 8 would have stayed on-device, and Apple Vision misread grain words at full resolution ("Oats" as "Dats", "WHEAT" as "WHAT") and dropped ingredient lines on one photo. **Revisit trigger:** worth one more test only with on-device OCR run on a 1024 px image, where every grain misread came out right. Details: `docs/on-device-ocr-investigation-2026-12-15.md`.

### Product Database (Future — builds on barcode scanning)
- [ ] Cache barcode → verdict mappings for instant repeat lookups
- [ ] Build database of verified safe/unsafe products
- [ ] Allow community contributions

### Cost remediation 
- batch had some ideas here about how to bring down costs if need be. 

---

## Verification Plan

After each change:
1. Run `npm test` - all tests must pass
2. Test locally with `npx vercel dev`
3. Test on real phone (iOS Safari, Android Chrome)
4. Have a celiac tester verify changes

---

## Session Workflow

To work on a specific item, start a new session with:
```
Let's work on [item name] from ROADMAP.md
```

Each completed item should:
1. Have tests pass (`npm test`)
2. Be described in its pull request
3. Have its checkbox marked complete in this file

## Past 
### 1.1 Persistent Lifetime Counter ✅
**Status**: Complete (2026-01-31)

- [x] Add `LIFETIME_SCAN_COUNT_KEY` to localStorage
- [x] Update `incrementScanCount()` to track lifetime count
- [x] Update footer display: "X scans" (lifetime total)
- [x] Mobile app: Added same feature using AsyncStorage
- [ ] Consider showing milestone messages (e.g., "100 scans!") — deferred

**Files changed**: `web/js/app.js`, `web/js/ui.js`, `mobile/services/storage.ts`, `mobile/app/index.tsx`, `mobile/app/result.tsx`

**Notes**:
- Web and mobile track counts independently (no sync between platforms)
- New storage key means existing users start fresh at 0

### 1.2 Friendlier Output Messages ✅
**Status**: Complete (2026-01-31)

- [x] Unified icons across web and mobile (✓, ⚠, ✗)
- [x] Rewrite Claude prompt to generate friendlier explanations
- [x] Added tone guidance with examples for each verdict type
- [x] Strengthened oats rule (always caution, even if labeled GF)
- [ ] Consider adding quick tips based on verdict — deferred

**Files changed**: `api/analyze.js`, `mobile/constants/verdicts.ts`, `web/js/ui.js`, `web/js/config.js` (new)

**Notes**:
- Headlines ("All clear!", etc.) were tested but removed as redundant with verdict badges
- Oats now always flagged as caution - manufacturer "gluten-free" labels don't override this

### 1.3 Real About Content ✅
**Current**: Basic modal with generic descriptions
**Goal**: Authentic, personal content with your celiac story
**Status**: Complete (2026-02-01)

- [x] Write real "why we built this" story (you have one!)
- [x] Add creator credits/names
- [x] Add accuracy disclaimer with specifics
- [ ] Consider adding a "Report an issue" link
- [ ] add way to contact us (feedback, bugs, w.e) — **now the open follow-up from PR #27**: the in-app Google Form link is gone (zero submissions Feb–Sep 2026); the App Store support URL is the only remaining path. Decide a private channel (support email / site form) as its own small piece of work; a candidate for the next iOS build (1.5.1 shipped without it)

**Files**: `index.html` (lines 177-203)

### 1.4 iOS App Store Release ✅
**Status**: Submitted for Review (2026-02-02)
**Goal**: Publish the React Native app to the iOS App Store

#### Pre-Submission
- [x] Complete EAS build with production profile
- [x] Configure app credentials (certificates, provisioning profiles)
- [x] Test thoroughly via TestFlight with beta testers
- [x] Fix any crash reports or critical bugs from TestFlight

#### App Store Connect Setup
- [x] Screenshots (4 screenshots at 6.5" size)
- [x] App metadata (description, keywords, promotional text)
- [x] App Information (categories, content rights)
- [x] App Privacy ("Data Not Collected")
- [x] Age Rating (4+)
- [x] Pricing (Free, 175 countries)
- [x] Build uploaded via Xcode
- [x] Submitted for review

**Submission Details**:
- Submitted: Feb 2, 2026 at 1:00 PM
- Bundle ID: `com.glutenornot.scanner`
- Version: 1.0.0 (Build 2)
- Release: Automatic upon approval

**Files**: `mobile/app.json`, `mobile/eas.json`, `mobile/APP_STORE_SUBMISSION.md`

### 1.5 Crash Reporting (Sentry) ✅
**Status**: Complete (2026-02-04)

- [x] Install `@sentry/react-native` via `npx expo install`
- [x] Configure Sentry Expo plugin in `app.json`
- [x] Initialize Sentry in root layout (`_layout.tsx`)
- [x] Create `errorReporting.ts` wrapper with `reportError()`
- [x] Add error reporting to camera capture and result parsing
- [ ] Add EAS secret for source map uploads (manual step)

**Files changed**: `mobile/.npmrc`, `mobile/app.json`, `mobile/app/_layout.tsx`, `mobile/services/errorReporting.ts` (new), `mobile/app/index.tsx`, `mobile/app/result.tsx`

**Notes**:
- Disabled in dev (`enabled: !__DEV__`), no performance tracing (`tracesSampleRate: 0`)
- Network/timeout errors tagged as `warning` level; others as `error`

### 2.1 Logo & Branding ✅
**Status**: Complete (2026-02-01)

- [x] Design a simple, recognizable logo/icon (leaf icon)
- [x] Update `assets/icons/` with real app icons (SVG + PNGs)
- [x] Update favicon
- [x] Rebrand to teal color scheme (#0D9488)
- [x] Lowercase logo with mint accent ("glutenornot" with "or" in #5EEAD4)
- [x] Add tagline: "Scan any label. Know in seconds."

**Files changed**: `web/assets/icons/icon.svg`, `web/css/styles.css`, `web/index.html`, `web/manifest.json`, `web/privacy-policy.html`, `mobile/assets/*.png`, `mobile/app.json`, `mobile/constants/verdicts.ts`, `mobile/app/*.tsx`, `mobile/components/LoadingSpinner.tsx`

**Notes**:
- New color palette: Primary teal (#0D9488), accent mint (#5EEAD4), text navy (#0F172A)
- Verdict colors kept semantically distinct: Safe green (#16A34A), Caution amber (#F59E0B), Unsafe red (#DC2626)
- Mobile uses centralized `BRAND_COLORS` constant for easy future updates
- ⚠️ Superseded by 2.2 — the teal brand was removed in the V2 redesign.

### 2.2 Design Refresh — "Direction A · Clinic" ✅
**Status**: Web live; iOS 1.2.0 submitted for App Store review (2026-06-06)
**Goal**: Replace the teal brand with a token-driven, type-led redesign where the verdict is the only saturated color

- [x] Wire design tokens (web `--gon-*` in `styles.css`; mobile `constants/theme.ts`) — replaces the teal `BRAND_COLORS` palette from 2.1
- [x] Add Hanken Grotesk + JetBrains Mono (mobile via `useFonts`, web via Google Fonts)
- [x] Replace emoji glyphs with SVG marks: scan reticle, 3-dot verdict scale, line-icon set (`mobile/components/Icon.tsx`; inline SVG on web)
- [x] Rebuild mobile screens + new full-screen Offline / Couldn't-read states; rebuild web upload-first layout + contained verdict card
- [x] New dark-reticle app icon (web favicon/PWA + iOS app/splash/adaptive, bg `#121211`); bump service-worker cache v2→v3
- [x] Commit new App Store screenshots to `mobile/store-assets/appstore/`
- [x] iOS build + submit — v1.2.0 submitted to App Store review 2026-06-06 (see `mobile/RELEASE.md`)

**Notes**:
- Presentation-only — all API / OCR / barcode / analysis logic preserved.
- Reverses the 2.1 teal rebrand: no brand hue, neutral chrome, verdict is the only color.
- Tests: mobile jest 12/12, web vitest 65/65.

