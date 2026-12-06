---
date: 2026-12-06
summary: Moved Claude to Opus 5.5 at effort low, in fast mode (PR #56, decision 010), live 2026-12-06 17:37 UTC. Then recorded iOS 1.5.2's public release and ran three reads, the 1.5.2 watch (clean), the list-end note (the loop is gone) and the one-retake follow-up (keep the cap), which opened issue #58.
tags: [opus-5-5, fast-mode, decision-010, model-bump, live-eval, grill, ios-1.5.2, list-gate, decision-005, decision-009, retake, reads]
---

## Summary

**Opus 5.5 in fast mode (PR #56).**
- The probe ($1.58, `plans/opus-5-5-fast-probe-2026-12-06.md`) ran the production request once per case. Barcode p50: 2.94 s on Opus 4.8, 2.14 s on 5.5 at `low`, 0.95 s at `low` in fast mode. Photo p50: 2.60, 2.46 and 1.18 s. Without fast mode, 5.5's photo p90 got worse (5.77 s), because it thinks on long labels.
- Reviews:
  - Pi on gpt-6.2-astra: rounds 1–3 DON'T SHIP, each finding a blocker in the last fix. Round 4 SHIP.
  - Pi on gpt-6.2-sol, fresh: round 1 DON'T SHIP. An unrelated late 400 could reach OpenRouter, and the provider's error text could reach the logs. Rounds 2 and 3 SHIP.
- The FULL live eval on `0e382e1` passed with 0 false-safe. All 87 Claude cases were answered `anthropic/fast`, and Jev went 42 of 42.
- Aaron accepted IMG_6208's `caution` (issue #57). He kept the spend caps after checking both workspaces.
- Merged as `0a71560` at 17:37:44 UTC. Production health showed `speed: fast`. Aaron's four live scans took 0.83–1.18 s of Claude time, and Jev's audit agreed with them.

**Reads, all queries only (no spend):**
- **iOS 1.5.2** went public 2026-11-23 16:24:37 UTC (`currentVersionReleaseDate`). The watch:
  - Sentry is clean.
  - Barcode scans per session went from 1.49 to 1.51, so `CLOSE_FOCUS_ZOOM` stays.
  - `incomplete` photo cautions went from 45% to 42%, which is noise.
- **The list-end note:** the retake loop is gone (1 `no_end` straight after a `no_end`, against 10 before). 7 of 12 people stopped after the note. `safe` with the note isn't worth trying.
- **The one-retake follow-up** (day 28): keep the cap, no T1 flip. `no_heading` retakes cleared 0 of 11, and `list_heading_word` was true on 26 of 36 `no_heading` reads, so it opened issue #58.

## Changes

- `api/_utils.js`: effort `low`, `speed: fast` with the `CLAUDE_SPEED` kill switch, the in-attempt resend at standard speed on a fast 429/403/400, refusal → `empty`, `max_tokens` that covers thinking.
- `api/health.js`: the deep ping sends a scan's effort and speed, the fallback ping asks for one word in 8 tokens, and shallow health reports `analysis.speed`.
- `api/_analytics.js`, `api/analyze.js`, `api/barcode.js`: `claude_speed` on `scan` events.
- `web/tests/api/evals/*`: a sample counts only if the direct route answered it at the configured speed, and the guard prices fast mode.
- `web/privacy-policy.html`, `web/sw.js` (`CACHE_NAME` bump), `web/tests/api/*.test.js`.
- Decisions 010 (new), 002, 005 and 009 (the reads). Also `api/ENGINES.md`, `api/ANALYTICS.md`, `CLAUDE.md`, `ROADMAP.md`, `mobile/RELEASE.md`, `plans/opus-5-5-fast-probe-2026-12-06.md` and `plans/retake-one-max-2026-11-08.md` (closed).
- Commits: `451eb1c`..`9b8553c` (PR #56), `0a71560` (merge), `c3823ed`, `1f23794`, `e20c093`, `4e85335`, `005e8f8`.

## Decisions

- Fast mode, not plain 5.5: the speed comes from fast mode, and plain 5.5 is slower on long photos.
- Anthropic's server-side `fallbacks` is not used. Decision 010 says why.
- The caps stay at their old levels, and the week-one spend check confirms it.

## Open

- ~2026-12-07: `claude_ms` by `model` and `claude_speed` against the 30-day baseline. Exclude Aaron's four test scans (17:39 UTC).
- ~2026-12-13: Anthropic spend after a week.
- The fallback re-proof at the new pin, only with Aaron's approval (`api/ENGINES.md`).
- Issue #57 (a two-product photo gets `caution`, not `unsafe`) is a prompt change that needs its own PR and a FULL eval.
- Issue #58 (the gate's heading check) needs Aaron's tester photos.
- The repo `.env` has no `HEALTH_CHECK_TOKEN`, so an agent can't run the deep checks. The two UptimeRobot monitors are the proof.
