# One retake per scan

**Status:** **CLOSED 2026-12-06.** LIVE since 2026-11-08 03:59 UTC: PR #46 merged at 03:58:35 UTC as `9cafe67`, and the production check passed (see Rollout). The follow-up read ran 2026-12-06 (below): keep the cap, no T1 flip, and the heading investigation is issue #58. It amends decision 009 (`.claude/decisions/009-retake-not-a-verdict.md`, "Amended 2026-11-08").
- **Server-only.** It goes live when Vercel deploys the merge, with no iOS build and no eval spend.
- **Why:** this is option B from the retake day-14 read (`plans/retake-state-2026-10-11.md`, "Day-14 read"), which Aaron chose on 2026-11-08.

## Decisions

- **D1. One retake per scan.**
  - A photo that carries a valid `retake_after` never gets `retake_reason` on its response. It gets the amber card.
  - The verdict, explanation, confidence and `caution_reason` are exactly what a first photo would get. A test checks that the two response bodies are equal apart from `retake_reason`.
- **D2. The server decides, as in decision 009 D2.** The app already shows the normal card whenever `retake_reason` is missing, so it needs no app change. Clients that never send `retake_after` (web, iOS 1.5.0 and older) see no change.
- **D3. No verdict change, as in decision 009 D4.** The char floor, the list gate, the prompt and `retakeReasonFor` are untouched. The handler only decides whether to *deliver* the reason. No live eval is needed.
- **D4. The held-back reason is recorded as `retake_withheld`.** It's the same four-value enum, never content. `retake_reason` keeps meaning "the response asked for a retake", so query 1 of the day-14 read still counts screens delivered.

## Toggles (still flippable)

- **T1. What gets capped.** Default: every reason.
  - Alternative: cap only a repeat of the *same* reason, such as `no_end` → `no_end`.
  - Rejected because 4 of the 6 repeats in the day-14 read switched reasons (`no_heading` ↔ `too_little_text`, `no_end` → `unclear`). A same-reason cap would have stopped only 2 of the 6.
- **T2. What "one scan" means.** Default: decision 009's T4 flag. That's the next photo within 5 minutes after a retake screen; any barcode lookup, "See what I could read" or opening Recents clears it.
  - A photo taken after the amber card, or after the flag expires, is a fresh attempt and can be asked for a retake again.
  - Rejected alternative: a server-side window per device. It would need server state keyed on an IP hash, and the policy promises nothing like that.
- **T3. How it's measured.** Default: a new `retake_withheld` property.
  - Rejected alternative: keep writing `retake_reason` on the event even when it isn't delivered. That breaks query 1, "retake responses delivered".

## The evidence (2026-11-08 early run, from the retake plan)

- **How many retakes:** 22 retake responses went to public 1.5.1 (37% of its 60 photo scans). `unclear` was 12 of them.
- **How retakes ended:** of 7 retake photos, 6 came back with another `retake_reason` and 1 reached a `safe` verdict.
  - The repeats were `no_end` → `no_end` ×2, `no_end` → `unclear`, `no_heading` → `too_little_text`, `too_little_text` → `no_heading` and `unclear` → `unclear`.
- **The worst loop:** one device got `no_end` three times in two minutes. The gate needs a full stop ending a line after the heading, so a package whose list doesn't end in one can never pass.

## Design

- **`api/analyze.js` handler, step 5:**
  - `wouldRetake = retakeReasonFor(analysis, …)`;
  - `retakeReason = retakeAfter ? null : wouldRetake`;
  - `retakeWithheld = retakeAfter ? wouldRetake : null`.
  - `retakeAfter` has already been through `normalizeRetakeAfter`, so a junk value is not a retake and still gets the screen.
- **`api/_analytics.js`:** `buildScanProperties` writes `retake_withheld` when it's non-null, and `trackScan`'s JSDoc names it.
- **`api/ANALYTICS.md`:** the new property, plus a note on the day-14 read's loop alarm. From this deploy on, "came back again" is `retake_withheld`, so group 2a by `coalesce(retake_reason, retake_withheld)` across the change.
- **Unchanged, and checked:**
  - **The app:** `mobile/app/index.tsx` branches only on `isRetakeReason(result.retake_reason)`. Otherwise it goes to `navigateToResult`, which counts and saves as usual.
  - **The privacy policy:** it already lists "whether the analysis recommended retaking the photo and why, and whether a scan was a retake after such a recommendation", and `retake_withheld` is that same fact. No policy change, so no `CACHE_NAME` bump. Reviewer: please confirm.
  - **The diagrams:** "iOS: asks for a retake instead" is still true.
  - **`ENGINES.md`:** this isn't an engine change.

## Testing

Written first, and failed before the change (9 failures, for the expected reasons):
- **`web/tests/api/analyze.test.js`, `one retake per scan`:**
  - each of the four reasons is withheld on a `retake_after` photo and recorded as `retakeWithheld`;
  - the second photo's body equals the first photo's body apart from `retake_reason`;
  - a first photo withholds nothing;
  - a retake photo that reaches a verdict withholds nothing;
  - a junk `retake_after` still gets the screen.
- **`web/tests/api/analytics.test.js`:** `retake_withheld` is written when given and left out when null or absent.

**Review round 1 (2026-11-08): SHIP.** The reviewer pushed `f58933b` itself, which a report-only review shouldn't do. I checked that fix myself:
- **A model-supplied `retake_reason` could survive the cap.** The parser keeps extra JSON keys, so the handler now deletes `retake_reason` whenever its own decision is null. That's the one place `retake_reason` gets written. Two regression tests failed before the fix.
- **`api/ANALYTICS.md` queries:** 2a's "again" is now `coalesce(retake_reason, retake_withheld)`, and query 3 (held back by D4) excludes `retake_withheld`, so a capped retake isn't miscounted as warning-bearing.

`npm test`: 987 passed, with 127 live evals skipped by design.

## Rollout

1. PR, then review by another agent, then Aaron's "proceed", then merge. Vercel deploys on merge.
2. **Production check, right after the deploy.** This makes 2 Vision + 2 Claude calls and isn't a live eval.
   - Send decision 009's Task 11 image (the 146-character list with no heading) twice, with `X-Client: ios` and `X-Client-Version: 1.5.1-rc.check`:
     - plain, which should come back with `retake_reason: no_heading`;
     - with `retake_after: "no_heading"`, which should come back with no `retake_reason`, the same verdict and explanation, and `retake_withheld: no_heading` on its `scan` event.
   - Query PostHog with `refresh: force_blocking`. The `-rc` tag keeps both scans out of every read.
   - **Done 2026-11-08 03:59 UTC. Passed.** The image was the 146-character no-heading list, rendered white on black with headless Chrome. Vision read all 146 characters.
     - **03:59:24, plain:** `caution` / `incomplete` / low confidence, with `retake_reason: no_heading`. Its event had `list_gate: no_heading` and `retake_reason: no_heading`.
     - **03:59:26, with `retake_after: "no_heading"`:** the same verdict, `caution_reason`, confidence and explanation, but **no `retake_reason`**. Its event had `retake_after: no_heading` and **`retake_withheld: no_heading`**, with no `retake_reason`.

## The follow-up read

**When:** day 14 after the deploy, or day 28 if there are fewer than 10 `retake_after` scans. Use public iOS 1.5.1 or later and the usual filters (no `-rc`, no Cupertino).

**The queries:**
- **Retake scans** (`retake_after IS NOT NULL`): how many have `retake_withheld` against how many reached a verdict without one.
- **Query 1** again: retake responses delivered, by reason.

**What to do:**
- **If `unclear` is still most of query 1:** consider decision 009's T1 flip next (send `unclear` to the amber card). It's server-only, as its own PR.
- **If `retake_withheld = no_end` is common:** it's evidence for the gate investigation, decision 005's "a full stop that happens to end a line" leak in reverse: a complete list with no full stop.

## Follow-up read (run 2026-12-06)

Overdue, so it used day 28: 2026-11-08 03:59 to 2026-12-06 03:59 UTC, split at
the list-end note (PR #53, merged 2026-11-22 01:47:11 UTC). iOS, `app_version
>= '1.5.1'`, no `-rc`, no Cupertino. Both halves clear the 10-scan floor.

| | Before the note | After |
|---|---|---|
| Query 1: retake screens | 37 | 22 |
| …`unclear` | 10 (27%) | 7 (32%) |
| …`no_heading` | 8 | 11 |
| …`no_end` | 15 | 0 (by design since the note) |
| …`too_little_text` | 4 | 4 |
| Retake photos (`retake_after` set) | 31, from 13 devices | 10, from 9 devices |
| …`retake_withheld` (still unreadable) | 23 | 6 |
| …reached a verdict without it | 8 (3 `safe`) | 4 (2 `safe`) |
| 2b: retake failures | 1 (`interrupted`) | 0 |
| Query 3: held back by D4 | 4 | 8 |

- **`unclear` isn't most of query 1, so no T1 flip.** Its retakes are the ones
  that pay off: 5 of 14 reached a verdict over the 28 days, 2 of them `safe`.
- **The loop alarm fires on both halves** (23 of 31, 6 of 10), but the cap
  turns each second screen into the amber card, so nobody loops. Keep it.
- **`retake_withheld = no_end` was common before the note** (10 of 23). The
  list-end note already acted on it: since 2026-11-22 `no_end` is never a
  retake.
- **`no_heading` retakes never cleared: 0 of 11**, and 6 came back
  `no_heading` again. Query 4 (`list_heading_word`) was true on 26 of 36
  `no_heading` scans (72%, 16 devices), past the half-or-more trigger. That
  opens the gate investigation: **issue #58**.
- 2b and query 3 are small, so no weak-signal note and no T8 revisit.
- Fewer screens led to a retake after the note (10 of 22, against 31 of 37).
  Reported, no target.

## Out of scope

- The gate itself, and the "Free from" allergen-warnings item on ROADMAP.
- App changes, including making "See what I could read" the main button.
