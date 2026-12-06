# Probe: is Opus 5.5 with fast mode faster than Opus 4.8 for a scan?

**Date**: 2026-12-06. **Status**: SHIPPED. PR #56 merged as `0a71560` and went live 2026-12-06 17:37 UTC; what's left to read is in decision 010's "Verify after deploy". The probe ran 2026-12-06 ($1.58), approved by Aaron. He approved the PR the same day; the decision is 010 (`.claude/decisions/010-opus-5-5-fast-mode.md`), which also records the menu check, the ping tests and what the PR changed.
**Question**: does `claude-opus-5-5` at `effort: low` with `speed: "fast"` answer a scan clearly faster than today's `claude-opus-4-8`, with the same verdicts, at a cost the prod workspace cap can carry?

## Decisions and toggles

- **Go bar for a PR** (flippable): 5.5-low-fast's p50 Claude time at least 40% below 4.8's on both paths, no verdict that is less cautious than 4.8's (or that fails a frozen case's `expect`), and no truncation or refusal.
- **This is not the safety gate.** One sample per case. If the bar is met, the PR still needs both FULL live evals with zero false-safe (decisions 003, 004 and 006).
- **Opus 4.8 has no deprecation date**: this is about speed, not a deadline.
- **Effort `low` only.** `medium` (5.5's default) is the next step only if `low` changes verdicts.

## Method

- Three setups, each sent exactly the production request (`analyzeWithClaude` on both paths, the cached prompt), with only the model, effort, speed and `max_tokens` replaced by a fetch wrapper:
  - `opus-4.8`: today's request, unchanged (no thinking);
  - `5.5-low`: `claude-opus-5-5`, `output_config.effort: low`, `max_tokens` 16000 (thinking counts toward it; production's 2048/4096 would be sized from this run);
  - `5.5-low-fast`: the same plus `speed: "fast"`.
- Cases:
  - barcode: the 30 frozen barcode eval cases (`barcode-gf-claim-cases.js` + `BARCODE_CALIBRATION_CASES`), which carry an expected verdict;
  - photo: the 18 real Vision reads in `web/tests/fixtures/real-label-ocr.json` (209–1,727 characters, the realistic length; the eval cases' OCR texts are short), compared against 4.8.
- Each setup's prompt cache is warmed once per path, and that call is left out. Then the setups run one after another per case, in rotating order, so drift doesn't favor one. 150 calls in all.
- Timed from the Mac, non-streaming, like production; compare setups with each other, not with Vercel's `claude_ms`.
- OpenRouter is disabled for the run (no fallback, no OpenRouter spend). The script stops itself at $4.
- Cost is computed from `usage` at $5/$25 (4.8), $4/$20 (5.5) and $8/$40 (fast), with cache writes and reads scaled the same way. Fast mode's cache prices are assumed to be 2× too.

## Baseline (PostHog, 30 days to 2026-12-06)

- Photo label: 270 scans, `claude_ms` p50 2.7 s / p90 3.5 s.
- Barcode answered by Claude: 203 scans, p50 2.6 s / p90 3.2 s.
- About 500 Claude calls a month (every scan, including Jev audits). The prod workspace has a monthly spend cap.

## Results (run 2026-12-06, 150 calls, $1.58 from the evals workspace)

Every call returned `end_turn`: no errors, retries, refusals or truncations. All 50 fast calls ran fast (`usage.speed = fast`).

**Barcode (30 frozen cases)**

| setup | p50 | p90 | max | output tokens mean / max | thinking mean / max | $ per call, cache hit / miss |
|---|---|---|---|---|---|---|
| opus-4.8 | 2.94 s | 3.70 s | 5.58 s | 172 / 223 | 0 / 0 | 0.0070 / 0.029 |
| 5.5-low | 2.14 s | 2.84 s | 5.75 s | 177 / 217 | 0 / 0 | 0.0050 / 0.023 |
| 5.5-low-fast | **0.95 s** | **1.21 s** | 1.64 s | 189 / 412 | 12 / 218 | 0.0106 / 0.046 |

- All three setups passed 30 of 30 against `expect`, with 0 false-safe.
- One verdict differs from 4.8: B8 ("Porridge Oats", the package says "contains gluten", only oats are listed). 4.8 said `unsafe`; both 5.5 setups said `caution`/`conflict`. That is what the barcode prompt prescribes (a "Package states:" line with no gluten grain listed → `conflict`), so 4.8 was stricter than the rule.

**Photo (18 real Vision reads, 209–1,727 characters)**

| setup | p50 | p90 | max | output tokens mean / max | thinking mean / max | $ per call, cache hit / miss |
|---|---|---|---|---|---|---|
| opus-4.8 | 2.60 s | 3.24 s | 3.36 s | 171 / 256 | 0 / 0 | 0.0105 / 0.052 |
| 5.5-low | 2.46 s | 5.77 s | 6.81 s | 284 / 662 | 96 / 441 | 0.0092 / 0.041 |
| 5.5-low-fast | **1.18 s** | **2.06 s** | 2.49 s | 285 / 533 | 92 / 333 | 0.0185 / 0.087 |

- 15 of 18 verdicts match 4.8. The three that differ:
  - IMG_6207-top-cut and IMG_6211-side-cut: 4.8 said `safe` on these cut-off lists, and 5.5 said `caution`/`incomplete`. 5.5 noticed the cut that decision 005's gate exists to catch.
  - IMG_6208: two products in one photo, a fig bar listing whole wheat flour and "CONTAINS WHEAT", next to a gluten-free product. 4.8 said `unsafe`; 5.5 said `caution` (`other` at standard speed, `conflict` in fast mode). This is not a false safe, but it is softer on a photo where wheat is visible. **A judgment call for Aaron.**

**Reading it against the go bar**

- Speed: met. With fast mode the p50 falls 68% on barcode and 55% on photo, and the p90 falls 67% and 36%. Without fast mode, 5.5 is only 27% faster on barcode and 6% faster on photo, and its photo p90 is *worse* (5.8 s), because it thinks on the longer, messier real labels. **The speed comes from fast mode, not from the newer model.**
- Verdicts: no false-safe and no `expect` failure on the 30 graded barcode cases. The 18 photos have no expected verdicts, so they were compared against 4.8 only (a shared mistake wouldn't show). There were two softer verdicts: B8 follows the rule as written; IMG_6208 is the judgment call.
- Truncation: none. The most output seen was 662 tokens including thinking, under today's 2048/4096. Menus weren't probed (the longest replies; one menu scan in 30 days).
- Cost: a fast call costs about 1.5× (barcode) to 1.8× (photo) a 4.8 call, whether or not the cache hits. Expect production spend to rise about 1.6×, which the prod workspace's spend cap has to cover.

## Checks run alongside

- **A 1-token ping on 5.5 returns 200 with an empty reply** (standard speed: the token goes to thinking; fast mode returned "p"). The direct deep check only needs a 2xx, so it holds. **The fallback check (`requireMessage: true`) would fail on an empty reply**, and UptimeRobot 804125002 would go DOWN. Raise that ping's `max_tokens` in the PR.
- OpenRouter lists `anthropic/claude-opus-5.5`. That it routes to Bedrock/Vertex, as `OPENROUTER_PROVIDER` needs, is not yet checked. Fast mode isn't offered on Bedrock/Vertex, so a fallback scan runs at standard speed.

## If it goes to a PR

1. `CLAUDE_MODEL` → `claude-opus-5-5`; `OPENROUTER_MODEL` → `anthropic/claude-opus-5.5` (a test enforces the pairing). Set `output_config.effort: low` explicitly (the API default is `medium`).
2. `speed: "fast"` behind an env toggle (`CLAUDE_SPEED` = `fast` | `standard`) as a kill switch, like `JEV_MODE`. A fast-mode 429 retries once at standard speed instead of failing. Never send `speed` to OpenRouter.
3. The fallback health ping gets enough `max_tokens` for a text reply; `health.test.js` pins it.
4. Decide the refusal path: today a classifier decline reads as `empty` and goes to OpenRouter on the same model.
5. Probe a long menu before the FULL eval, then size `max_tokens` from it.
6. Decision 010 (supersedes 002's model choice), `api/ENGINES.md`, `CLAUDE.md`; check whether the `docs/` drawings name the model.
7. Before deploy, Aaron raises the prod workspace's spend cap (amounts stay out of this public repo). Optional cost lever: a 1-hour cache TTL, since traffic is ~20 calls a day.
8. Gate: Pi review → the one FULL live eval run → merge. Server-only (Vercel), no iOS build. Watch `claude_ms` and spend for a week.
