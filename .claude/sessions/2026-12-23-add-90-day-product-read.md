---
date: 2026-12-23
summary: Replaced the 7-day health snapshot with a 90-day product read (weekly and monthly views, top three next steps), disabled the Monday routine, and made the report a Mac-mini skill
tags: [analytics, reporting, posthog, sentry]
---

## Summary

Aaron asked for a state of the union over 90 days. The existing artifact was a 7-day page, so it was rebuilt in place as a 90-day product read: four-sentence read, weekly and monthly views with selectable periods, a sortable table, and three ranked recommendations. No code in `api/`, `web/` or `mobile/` changed.

## What the data said (Sep 24 – Dec 22, counts only)

- Scan attempts per 30 days: 356 → 524 → 779. Scanners (IP hashes): 95 → 111 → 187.
- Canada went from 21% to 58% of activity; US activity was flat.
- Clear answers (`safe` or `unsafe`) fell from 59% to 46% of attempts while success rate stayed near 93%. 544 of 1,659 attempts ended `incomplete`.
- French-detected photo scans, last 30 days: 26% clear against 46% for English (65 and 209 scans).
- Backend errors: 3, none after Sep 29. Sentry: no crashes, 2 connection warnings. Jev audits: 311 of 313 agreed (the two Dec 1–2 disputes).
- Photo scan server time, median: 3.3 s → 1.7 s after fast mode (Dec 6).

## Recommendations made

1. Make French and bilingual labels work as well as English ones (collect bilingual Canadian label photos first; the cause is not known, and the heading check already accepts paired headings). Fold in issue #58.
2. Break the incomplete loop: after an incomplete, 38% get another on the next try and 27% stop.
3. Make return visits measurable. A separate session drafted a plan (a weekly random token plus first-scan week); it was awaiting Aaron's review at wrap-up and is not saved in `plans/` yet.

## Changes

- `CLAUDE.md` - the `reports/` line now describes the product read and the retired routine
- `reports/weekly-snapshot/README.md` - retired note at the top
- Outside the repo: `reports/product-read/` (gitignored; `pull.py`, `sentry.py`, `build.py`, page parts), the personal skill `glutenornot-product-read`, and the artifact itself

## Decisions

- **Clear-answer rate is the number to watch**, not success rate, which counts every caution as a win.
- **Rolling blocks, not calendar periods**: thirteen 7-day and three 30-day blocks ending the last full UTC day, so periods compare like for like.
- **Same artifact, updated in place.** The Monday routine was disabled at Aaron's request; he plans a new one later.
- **Mac mini only.** The scripts and the PostHog and Sentry keys (1Password, through `opx`) live there.

## Notes

- Scanner counts are IP hashes, so retention cannot be read; any return-rate figure is unreliable in both directions.
- The page's words are rewritten by hand each run; only the tiles, chart and table come from `data.json`.
- A fresh pull for the Dec 22 window rebuilt the live page byte for byte. The skill has not yet been run from a new session.
