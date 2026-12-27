# 010 — Claude is Opus 5.5 at effort `low`, in fast mode

**Date**: 2026-12-06
**Status**: Accepted. **LIVE since 2026-12-06 17:37 UTC**: PR #56 merged as `0a71560`, Vercel deployed it, and production `/api/health` reports `speed: fast`. Supersedes decision 002's model choice (Opus 4.8); 002's reasons for an Opus-tier verdict model still hold.
**Related**: `plans/opus-5-5-fast-probe-2026-12-06.md` (the evidence), decision 008 (the fallback pairs with this model), `api/ENGINES.md`

## Still flippable

- **`CLAUDE_SPEED`**: unset means fast. `standard` is the kill switch: set it and redeploy. Any other value, an empty one included, reads as `standard`.
- **Effort `low`** (`CLAUDE_EFFORT` in `api/_utils.js`). `medium`, the API default, is the next step if a verdict regression is ever traced to too little thinking.
- **No server-side refusal fallback.** A refusal reads as `empty` and goes to OpenRouter on the same model. Anthropic's `fallbacks` re-runs the request on a different model (Opus 5 or Opus 4.8 are the expected targets), which decision 008 rules out without that model's own eval gate. Opus 4.8 has also rejected `speed: fast` since 2026-11-30, so the re-run might fail, and that path can't be tested without provoking a refusal. Revisit if `refusal:` ever shows up in the logs.

## Context

- Claude answers about 80% of scans (every photo, and the barcodes Jev doesn't settle). It takes about 2.6 s at the p50 in production (PostHog, 30 days to 2026-12-06), and most of that is the model writing its reply.
- Decision 007 sped up half the Open Food Facts barcodes by letting Jev answer first, because fast mode "isn't available to the org". That has changed: fast mode is generally available on Opus 5.5, with no beta flag, at 2× the standard price. Opus 4.8 lost fast mode on 2026-11-30.
- Opus 4.8 has no deprecation date, so this is a speed decision, not a deadline.

## Decision

1. `CLAUDE_MODEL = 'claude-opus-5-5'` and `OPENROUTER_MODEL = 'anthropic/claude-opus-5.5'`. The pairing test holds them together.
2. Every direct call sends `output_config: { effort: 'low' }`. Opus 5.5 always thinks: it rejects `thinking: disabled`, and the API default effort is `medium`.
3. Every direct call sends `speed: 'fast'`, unless `CLAUDE_SPEED=standard`.
4. **Fast mode is an optimization, never a dependency.** A fast request refused with a 429 (fast mode's own rate limit), a 403 or a 400 is re-sent at standard speed at once, inside the same attempt, so neither the attempt cap nor the retry deadline can skip it (PR #56 review, round 1). The resend runs on what's left of that attempt's 25 s, measured on a monotonic clock, so the documented 70 s worst case holds (round 2). With under 5 s left there's no resend. Then only a 400 that rejects fast mode itself counts as transient; anything else keeps its own kind, so an unrelated 400 never reaches the fallback (round 3). "Rejects fast mode" is checked against the provider's full `error.message`, and needs both the subject (`speed`, or "fast mode") and refusal wording. It's pinned to the API's real reply to `speed: fast` on Opus 4.8, captured 2026-12-06 (round 4). The OpenRouter body never carries `speed` or `effort`: fast mode isn't offered on Bedrock or Vertex, so the fallback runs at the model's defaults.
5. `max_tokens` covers thinking as well as the reply: 8192 on photos (a 31-dish menu wrote 2,276 tokens) and 4096 on barcodes (the longest was 412).
6. A safety refusal (`stop_reason: refusal`) is `empty`, whatever text came before it, with the category in the error detail.
7. **Health.** The direct deep ping sends a scan's effort and speed, so a withdrawn fast mode pages. The fallback ping becomes "Reply with only the word ok." with `max_tokens: 8`: one token of Opus 5.5 came back with no text block in 3 of 5 pings, and that check requires text. It also rejects a refusal, as a scan does.
8. **Telemetry.** `scan` events carry `claude_speed` (`fast` | `standard`, from the API's usage block), and shallow `/api/health` reports `services.analysis.speed`.
9. **The live evals count only what they claim to test.** Each sample records how it was answered, and it must be the direct route at the speed `CLAUDE_SPEED` selects (`servedAsConfigured`, `web/tests/api/evals/assertions.js`). A recovered answer (standard speed after a refused fast request, or OpenRouter) fails the case instead of passing as a fast sample. The guard also clears `OPENROUTER_API_KEY` for a Claude run, so no OpenRouter answer is ever paid for. A standard-speed resend can still be billed before its sample fails the check. With the key cleared, `callClaude` uses its 45 s no-fallback retry deadline instead of production's 20 s, so the gate measures verdicts on the direct route, not production's availability behavior (PR #56 review, Sol round 2).
10. **Error text stays bounded.** Whether a 400 rejects fast mode is decided where the body is read, and only a yes/no rides on the error. The handlers log the whole error, so the provider's full message (which could quote the request) never reaches the logs beyond the existing 300-character detail (PR #56 review, Sol).
11. **The privacy policy names the new field.** The per-scan event's list now includes whether the analysis ran in the model's faster mode. The policy is re-dated 2026-12-06, and the service worker cache moves to v15 so installed PWAs pick up the new policy.

## Evidence (the probe, 2026-12-06, $1.58)

The same production request (`analyzeWithClaude`, the cached prompts) went to three setups, with one sample per case and the setups run in rotating order.

| | Barcode p50 / p90 (30 frozen eval cases) | Photo p50 / p90 (18 real Vision reads) |
|---|---|---|
| Opus 4.8, today | 2.94 / 3.70 s | 2.60 / 3.24 s |
| Opus 5.5, `low` | 2.14 / 2.84 s | 2.46 / 5.77 s |
| Opus 5.5, `low`, fast | **0.95 / 1.21 s** | **1.18 / 2.06 s** |

- **The speed is fast mode's.** Without it, 5.5 is barely faster on photos, and its p90 is worse, because it thinks on long, messy labels (up to 441 thinking tokens).
- **Verdicts** (PR #56 review: scoped to what was graded).
  - Barcode: the 30 cases carry an expected verdict, and all three setups passed 30 of 30, with **0 false-safe on those graded cases**.
  - Photo: the 18 real reads carry no expected verdict, so this is agreement with 4.8, not a grade (15 of 18 matched). A mistake both models share wouldn't show.
  - The single-sample live evals on the PR branch scored 87 samples: 57 photo cases not in the probe (27 + 30) and a repeat of the probe's 30 barcode cases. All passed, 0 false-safe. The FULL run is the gate.
- **Where 5.5 differed from 4.8:**
  - **B8** (the package says "contains gluten" and only oats are listed): 4.8 said `unsafe`; 5.5 said `caution`/`conflict`, which is what the barcode prompt prescribes ("a 'Package states:' line saying gluten is present with no gluten grain listed").
  - **IMG_6207-top-cut and IMG_6211-side-cut**: 4.8 said `safe` on these cut-off lists; 5.5 said `caution`/`incomplete`. Decision 005's gate exists because models miss cuts, and 5.5 caught them itself.
  - **IMG_6208**: two products in one photo, a fig bar listing whole wheat flour and "CONTAINS WHEAT" beside a gluten-free product. 4.8 said `unsafe`; 5.5 said `caution`. That's not a false safe, but it is softer on a photo where wheat is visible. The frozen eval set's two-product photo (gf-claim case 27) expects only "not safe", so the rules as written allow it. **Aaron accepted `caution` for this PR (2026-12-06).** Whether a photo where one product lists a gluten grain should be `unsafe` is issue #57, a prompt change with its own PR and FULL eval.
- **Menus**: a 31-dish English menu took 6.9 s in fast mode against 23.2 s on 4.8 (2,276 vs 2,220 tokens, no thinking), and a 25-dish Spanish one 6.6 s against 23.6 s. On 4.8 a long menu runs within 2 s of the 25 s per-attempt timeout. **Only duration, the overall verdict and the item count were checked.** Whether each dish got the right badge (a wheat dish never `safe`) is **unverified on 5.5**, and no eval grades menus at item level. That matters because menus with dishes skip the ingredient-list gate. Menus are rare (1 scan in the 30 days to 2026-12-06).
- **The merge gate is the FULL live eval run with zero false-safe** (decisions 003, 004, 006), on this branch, at fast speed. Results are in the PR. Because the gate proves whatever speed the eval process selects, the command pins it (PR #56 review, round 2), so a kill switch or typo in the shell can't turn it into a standard-speed run:

  ```
  CLAUDE_SPEED=fast FULL=1 RUN_LIVE_EVALS=1 node --env-file=/Users/aaronroy/repos/glutenornot.com/.env /Users/aaronroy/repos/glutenornot.com/node_modules/vitest/vitest.mjs run --root web tests/api/evals
  ```

  Run it from the PR's worktree. Keep its tables' `served` column and Vitest's exit status with the results.
- **FULL run, 2026-12-06, on `0e382e1`: PASS.** Vitest exited 0, with 222 of 222 tests passing.
  - **Claude runners:** 87 of 87 cases, 342 scored samples, **0 false-safe**. Every sample was served `anthropic/fast`; none was recovered at standard speed or through OpenRouter.
  - **Jev fast path:** 42 of 42 cases ok, 0 settled false-safe. It settled the same 20 of 107 samples as the 2026-09-24 and 2026-11-08 runs.
  - Cost ≈ $6.20. The tables are on PR #56.

## Costs and risks

- **Spend.** A fast call costs 1.5× (barcode) to 1.8× (photo) an Opus 4.8 call, cache hit or miss, so production spend rises about 1.6×. **The caps stay as they are.** Before deploy, Aaron checked both workspaces in the Console (2026-12-06): each had plenty of room under its monthly cap, and production's Opus 4.8 baseline at 1.6× still fits. The week-one spend check below confirms it. A FULL eval run is now ≈ $6.20, against the evals workspace's own cap. (The cap amounts stay out of this public repo.)
- **The fallback runs at `medium` effort and standard speed.** That's the same weights, but an effort the evals don't run at; it only answers when the direct route can't. Passing OpenRouter's own reasoning settings is untested, so it isn't done.
- **Prompt cache**: fast and standard speed keep separate cache entries, so a refused fast request also pays a cache write once. Opus 5.5's cache reads are 0.05× the input price, so a miss costs relatively more than before. A 1-hour cache TTL is a possible later cost lever at about 20 calls a day.
- **Rollback**: `CLAUDE_SPEED=standard` removes the cost and the rate-limit exposure, keeping 5.5. Going back to Opus 4.8 is a revert. 4.8 is still served, but without fast mode.

## Verify after deploy

- `/api/health` shows `services.analysis.speed: "fast"`; the deep check is `ok`; the fallback check is `ok`. **2026-12-06 ~17:40 UTC:** the merge commit's GitHub status was `Vercel: success`, and shallow health reported `"analysis":{"status":"configured","speed":"fast"}`. The deep checks need the health token, which only UptimeRobot holds, so the two 5-minute monitors (803329012 and 804125002) are the proof: no DOWN email means both pass.
- After a day, `claude_ms` on `model = 'claude-opus-5-5'` against the 30-day baseline (photo p50 2.7 s, barcode p50 2.6 s), split by `claude_speed`.
- `claude_speed` records the speed, not why. On `claude_via = anthropic` scans while fast is configured, a `standard` points at a refused fast request. Confirm it with the `Claude fast mode refused` log line; the kill switch and OpenRouter answers also report `standard`.
- Spend in the Console after a week, against the raised cap.
- **The fallback at the new pin.** So far it's proven only by one-word pings answered on Bedrock (and the fallback monitor), not by a real cached scan payload. If Aaron approves, re-prove it end to end with `api/ENGINES.md`'s runbook ("Proving the fallback in production"): disable the prod key briefly, run a smoke-tagged scan on each path, look for `claude_via = openrouter`, then re-enable the key (PR #56 review, Sol ❓).

## Speed read (run 2026-12-27)

Opus 5.5 from 2026-12-06 17:42 UTC to 2026-12-27, against Opus 4.8 over the 30 days before the deploy. Cupertino, `-rc` builds and the four test scans of 2026-12-06 ~17:39 UTC are left out.

| `claude_ms` | Opus 4.8: n, p50 / p90 | Opus 5.5, fast: n, p50 / p90 |
|---|---|---|
| Photo | 268, 2.72 / 3.53 s | 280, **1.09 / 2.22 s** |
| Barcode (Claude-served) | 115, 2.61 / 3.18 s | 117, **0.98 / 1.58 s** |

- **It matches the probe** (1.18 s photo, 0.95 s barcode).
- **Every direct answer ran in fast mode.** No scan shows a refused fast request.
- **The fallback answered real scans at the new pin.** On 2026-12-18, between 18:59 and 21:52 UTC, 2 barcode scans and 1 photo came back through `openrouter` at standard speed (2.7, 3.0 and 6.1 s), with direct answers before and after. That covers both paths with full scan payloads, so the runbook re-proof above is no longer needed. Why the direct route failed isn't in PostHog.
- **Spend: fine under the cap,** confirmed by the owner on 2026-12-27. Amounts stay out of this public repo.
- **To watch, not a finding:** the model's own `incomplete` share on photos is higher since the switch (31 of 167 against 9 of 119, without the heaviest user). Different people and photos, so 5.5 isn't shown to be the cause. Numbers and limits are in the day-28 read in `plans/verdict-calibration-2026-09-23.md`.
