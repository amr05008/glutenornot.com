---
date: 2026-12-16
summary: Tested Gemini Decision 2 and Jev 1.14 against Jev 1.13 (staying on 1.13), then shipped two checks that keep incomplete records from getting a fast `safe` (PR #59)
tags: [jev, fast-path, safety, barcode, gemini, evals]
---

## Summary

Started as "could Gemini Decision 2 replace Jev?". An offline replay said it's better at settling scans but slower, with terms that don't fit the app, so Jev 1.13 stays. The research also showed the F5 tripwire condition had been met twice (2026-12-01 and 12-02): Jev's `safe` was served and Claude said `caution`/`incomplete`. Probing live Jev found the likely cause, and PR #59 fixes it. Live since 2026-12-16 11:37 UTC.

## Changes

PR #59, merged as `ea53ef1` (commits `1e105ef`..`ea4a050`):

- `api/barcode.js` - `nameSuggestsGluten` (`grain_name`) and `listsOneItem` (`single_item`), after the meat-name check
- `api/_analytics.js` - `confidence` is recorded only as `high`, `medium` or `low`
- `web/tests/api/` - the grain-food matrix, look-alike controls, endpoint privacy tests, eval cases F13 to F16
- `api/ENGINES.md`, `api/ANALYTICS.md`, decision 007, `CLAUDE.md`

In the public `jev-sandbox` repo: experiment 08, PR #3, merged as `81bca1c`.

## Decisions

- **Stay on Jev 1.13.** Settled on 796 graded records: 1.13 50.3%, 1.14 51.8%, Gemini Decision 2 59.7% (one disputed `safe`). The Gemini API and Google Cloud terms both bar apps likely to be used by under-18s. Aaron won't make the app 18+ for it.
- **`JEV_MODE` stayed `full`** while the fix was built, instead of F5's step back to `unsafe`: Aaron's call, given how few scans there are.
- **Diagrams not redrawn.** The PR #47 ruling on internal fast-path checks still applies.

## Evidence

- Synthetic incomplete records settling `safe` on live Jev: 15 of 19 before, 3 of 19 after.
- 996-record replay: safes 162 to 148, unsafes 344 to 344, none of the remaining safes disputed by Opus.
- FULL fast-path live eval on `2c716ed`: 46 cases, 127 Jev calls, 0 settled false-safe, 0 false unsafe.
- Production, before and after the deploy: two one-ingredient products moved from Jev to Claude (`single_item`), and a wheat product was still settled `unsafe` by Jev. The name check wasn't exercised in production. The scans are tagged `1.5.2-rc.smoke`.

## Notes

- **The exceptions caused most of the serious bugs.** Pi (GPT-6.2 Astra) said DON'T SHIP in four straight rounds, and most of the later blockers came from a guard or rule added to fix the round before ("Black Pepper Pasta" passing through a guard for Italian "per pasta"). It settled once each guard covered one whole word and each rule could only add holds.
- **What helped:** comparing every revision with all earlier ones on real names plus generated combinations, and reading the reviewer's session log when it hit its usage limit in round 5. The log held a real regression no verdict had reported. Opus 5.5 in Claude Code then reviewed the whole PR: SHIP twice.
- **Still open:** sub-lists on their own ("Filling: sugar, glucose syrup"), lists missing their start under a neutral name, and brand-only names. Claude's audit is the only net there.
- The disputed products can't be identified, because scans aren't recorded.
