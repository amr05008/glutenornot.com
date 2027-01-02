# Scan-Event Analytics (PostHog)

Server-side scan telemetry lives in `api/_analytics.js`. `trackScan()`/`trackScanFailure()` are no-ops until `POSTHOG_API_KEY` is set, so analytics is off in dev/test by default.

## Configuration

- `POSTHOG_API_KEY` — PostHog project API key (`phc_…`). Set in Vercel prod only.
- `POSTHOG_HOST` — defaults to `https://us.i.posthog.com`; set to the EU host if the project is in EU cloud.

## Events

Which engine answered a scan, and how Jev, Claude direct and the OpenRouter fallback combine: `ENGINES.md`.

**`scan`** — one per successful analysis, both OCR and barcode paths. **Keep `scan` success-only** — existing dashboard insights count it as successful scans. Properties:

- `confidence` (both paths): `high` | `medium` | `low`. Since PR #59 (2026-12-16) any other value the model writes is dropped, so free text can't reach an event.
- `claude_via` (both paths, whenever Claude served the verdict) — which route
  answered the Claude call (decision 008): `anthropic` (direct) or
  `openrouter` (the same model through the OpenRouter fallback, on Bedrock or
  Vertex). Every `openrouter` scan is one a user would otherwise have lost to
  a direct-route failure; `model` stays the Claude pin either way. Absent on
  Jev-served scans and on scans before 2026-09-29. A route, never content.
  Also on `claude_ms`: a fallback-served scan includes the failed direct
  attempts (up to 20 s), so split latency reads by `claude_via`.
- `claude_speed` (both paths, whenever Claude served the verdict, since
  decision 010) — the speed that answered, read from the API's own `usage`
  block: `fast` or `standard`. It records the speed, not why: `standard`
  also comes from the `CLAUDE_SPEED=standard` kill switch and from an
  OpenRouter answer that reports one. Only on `claude_via = anthropic` scans
  while fast is configured does `standard` point at a refused fast request
  (its own 429, a 403 or a 400); the `Claude fast mode refused` log line
  confirms it. Absent when the reply didn't say, on Jev-served scans, and
  before decision 010's deploy. Split `claude_ms` reads by it.
- `primary_empty` (barcode only, present only when it happened) — Open Food
  Facts had the product with no ingredients and no allergen tags, and what the
  USDA fall-through did (`plans/usda-fall-through-2027-01-01.md`). Before
  2027-01 such a record ended the lookup: 117 of 452 barcode scans in the 30
  days to 2027-01-01. Values: `rescued` (answered from USDA's record alone),
  `blocked` (the empty record carried a label, a traces tag or a name that
  suggests a gluten-grain food, so the source was not switched), `no_match`
  (USDA doesn't have it), `withheld` (USDA has it, but with two different
  ingredient lists, none, or an incomplete answer), `incomplete` (USDA didn't
  fully answer and nothing matched), `unsupported` (not a 12- to 14-digit
  scan), `no_key`. The rescue rate is `rescued` over all of them; a high
  `blocked` share is the cost of refusing every label, and `incomplete` is
  USDA trouble. An enum, never the barcode.
- `had_ingredient_data` (barcode only)
- `image_kb`, `ocr_chars` (OCR only — capture metrics; counts only, never content)
- `gf_claim_present` (OCR only) — boolean: the OCR text carried a gluten-free
  claim phrase (`detectGlutenFreeClaim` in `api/analyze.js`, a server-side regex
  over the prompt's claim-phrase list — not Claude's judgement). Splits the
  caution share into labeled vs unlabeled products so the claim rule (decision
  003, `plans/gf-label-claim-2026-08-28.md`) is measurable. A flag, never the
  text — the privacy invariant below holds. Omitted on barcode scans.
- `list_end_position` and `list_end_stop` (OCR only, **shadow**, on every photo
  read that has an ingredients heading, whatever the verdict) — a trial of
  judging the list's end by where it sits in the photo instead of by a full
  stop (`plans/list-end-position-2027-01-01.md`, `api/_listPosition.js`).
  `list_end_position`: `in_frame` (the text column under the heading stops
  clear of the photo's edge, the last read line doesn't say more follows, and
  other text sits beside the list), `at_edge` (it runs to the edge), `open`
  (the last read line ends in a comma or similar), `side` (nothing readable
  beside the list, so its line ends may be out of sight, as on a jar),
  `unknown` (no usable positions). `list_end_stop`: what today's full-stop rule said.
  Neither changes a verdict. Enums and a boolean, never coordinates or text.
  The read: among `list_gate = 'no_end'`, the share `in_frame` is what the
  change would release. For what making position required would hold back,
  count `verdict = 'safe'` label scans with `list_end_stop = true` whose
  position is not `in_frame`, by value. Both are frequencies: neither says
  whether an unseen ingredient was safe.
- `list_gate` (OCR only, present only when it fired) — why a Claude `safe` on a
  label was delivered as `caution` because the ingredient list looked cut off:
  `no_heading` (no "Ingredients:"-style heading in the read — the start of the
  list, where flour usually sits, was out of frame) or `no_end` (a heading but
  no line-ending full stop after it — cut before the end). `applyIngredientListGate` in
  `api/analyze.js`, added 2026-09-22 after the jev-sandbox truncation test. Its
  count over OCR label scans is the gate's cost in withheld `safe` verdicts; the
  `verdict` on the event is the delivered one. A reason, never the text.
  Since the list-end note (issue #50, decision 005's 2026-11-21 amendment) a
  `no_end` scan is the amber card with check-the-end copy and never a retake:
  it sets no `retake_reason` and no `retake_withheld`.
- `retake_reason` (OCR only, present only when set) — the response asked for a
  retake: `no_heading` | `too_little_text` | `unclear` (and `no_end` on
  events before the list-end note, issue #50; the allowlist keeps the value)
  (`retakeReasonFor`, `api/analyze.js`; decision 009,
  `plans/retake-state-2026-10-11.md`). Set only on a label caution whose
  reason is `incomplete` with nothing else on the card (no flagged
  ingredients, no allergen warnings, no menu items). Recorded for every
  client; only iOS ≥ 1.5.1 shows the screen, so the day-14 read filters by
  `platform` and `app_version`. An enum, never content.
- `retake_after` (OCR only, present only when sent) — the client said this
  photo followed a retake screen for that reason. Validated against the same
  four values (`normalizeRetakeAfter`, `api/_analytics.js`), dropped
  otherwise and never echoed. The flag rides on the next photo scan only and
  expires after 5 minutes on the client (spec T4).
- `retake_withheld` (OCR only; present only when a `retake_after` photo would
  have asked for a retake again). This is one retake per scan
  (`plans/retake-one-max-2026-11-08.md`, from 2026-11-08):
  - A photo carrying `retake_after` never gets `retake_reason` on its
    response. It gets the amber card with the same verdict, and the reason
    the server held back is recorded here.
  - `retake_reason` keeps meaning "the response asked for a retake", so the
    day-14 read's query 1 still counts screens delivered.
  - **A loop is now `retake_withheld`**, not `retake_reason`, on a
    `retake_after` scan.
  - It's an enum from the same four values, never content.
- `list_heading_word` (OCR only, only when `list_gate = no_heading`) —
  boolean: a heading term in any supported language appeared somewhere in the
  text, whatever its position or punctuation (`hasHeadingWord`, the gate's
  own heading alternation; spec T5). Half or more `true` → open a gate
  investigation with tester photos. A flag, never the text.
- `caution_reason` (both paths, label cautions only) — which specific reason a
  caution named (decision 006): `oats`, `may_contain`, `conflict`,
  `undeclared_source`, `incomplete` (unreadable, cut off, no list, no database
  data — code-side cautions set it), or `other` (a named concern outside the
  list; the model's unknown or missing values normalize here). An enum, never
  content. Its share of `other` is toggle T7's trigger — but the parsers'
  fallback (the model's reply didn't parse) also records `other`, so a spike in
  `other` with `confidence: low` can be parse failures, not a missing reason.
  Split barcode reads by `data_source`: USDA / Nutritionix / UPCitemdb records
  carry no allergen data, so an unstated-source ingredient there is held at
  `incomplete` (decision 006 T9).
  "Cost" is loose: the count mixes right calls (a real cut) with false blocks
  (a complete list the pattern didn't recognize), and analytics can't split
  them. OCR verdict-share reads spanning 2026-09-22 should group by it
  (decision 005).
- `gf_label_present` (barcode only) — boolean: the database record carried a
  whole-product gluten-free label tag (`hasGlutenFreeLabelTag` in
  `api/barcode.js`, an allowlist of Open Food Facts label ids — not Claude's
  judgement). The barcode twin of `gf_claim_present`, added with decision 004
  (2026-09-16, the claim now covers oats on both paths) so barcode cautions
  split into labeled vs unlabeled. Present on both the analyzed and the
  no-ingredient-data barcode `scan`. A flag, never the tags or the product.
  Caveat: a claim can also reach Claude through `ingredients_text` itself
  (contributors sometimes paste the whole panel, ending "... Gluten free."),
  which the flag does not see — so `gf_label_present = false` slightly
  undercounts labeled products on this path.
- `ocr_ms`, `claude_ms`, `total_ms` (OCR — the **server leg**: Vision
  round-trip, Claude round-trip incl. retries, and body-received → verdict.
  The upload leg is *not* in `total_ms` — the server clock starts once the body
  has arrived. On weak signal the upload dominates; its only view is
  `elapsed_ms` on client-beaconed failures. Added 2026-08-28,
  `plans/weak-signal-upload-2026-08-28.md`, so decision 002's "revisit Opus
  latency on scan-duration complaints" has data instead of an estimate.)
- `lookup_ms`, `claude_ms`, `total_ms` (barcode, since decision 007) — the
  database waterfall, the Claude round-trip incl. retries, and request →
  verdict (the server clock starts after the barcode is validated). A
  Jev-served scan has **no `claude_ms`**: Claude is still running as its
  audit when the event is sent. The no-ingredient-data caution carries
  `lookup_ms` and `total_ms` only. Compare engines on `total_ms`, never on
  `claude_ms`.
- `model` — the model that produced the **served** verdict: the Claude model,
  or `jev-1.16.0` (was `jev-1.13.0` before 2026-12-23) when `engine = jev`. Omitted when no model ran (barcode hit
  with no ingredient data). Makes a model swap attributable at the time it
  happens: `claude-opus-4-8` went out the same day as iOS 1.4.0 and confounded
  that release's evaluation. `claude-opus-5-5` (decision 010) replaced it with
  a server deploy and no app release; split any `claude_ms`, verdict-share or
  `caution_reason` read that spans that deploy by `model`.
- `engine` (barcode only, decision 007) — whose verdict the user saw:
  `claude`, or `jev` when the fast path served it. Omitted on the
  no-ingredient-data caution (no engine ran) and on OCR scans.
- `jev_outcome`, `jev_via`, `jev_ms` (barcode only, present whenever
  `JEV_MODE` is not `off`) — what the fast path did on this scan:
  - `jev_outcome`: `settled_safe` | `settled_unsafe` (Jev and the rule settled
    it — served or only audited, depending on the mode; read `engine`) |
    `fell_through` (Jev answered, the rule didn't settle) | `timeout` (over
    800 ms) | `error` (HTTP error, bad answer, wrong model, or a fast-path
    bug) | `skipped` (Jev never asked).
  - `jev_via`: the rule branch or gate that decided — a fixed enum from
    `decideFastPath` / `runFastPath` (`api/barcode.js`), never content.
    Settled: `safe`, `unsafe`. Fell through: `gluten_tag` (an allergen/trace
    tag off the allowlist that names gluten, a grain or oats blocked safe),
    `unknown_tag` (any other tag off the allowlist blocked safe — the
    allowlist fails closed, so its count is that choice's cost),
    `pattern_match` (a grain, gluten, oats, cereal or teriyaki word in the
    list blocked safe), `list_quality` (not a complete ingredient list),
    `not_clear` (a question scored ≥ 0.2), `wheat_sugar` (toggle T3),
    `meat_name` (since 2026-11-08 ~19:53 UTC, PR #47's deploy; it's
    recorded in every `JEV_MODE`, Stage 1 too: the record cleared every other check for
    `safe`, but the product name names meat or poultry, such as "Chicken
    Broth". Jev never reads the name and Claude does, so a meat product
    whose list doesn't name the meat goes to Claude. It's checked after
    every check listed before it, so
    its count is the fast safes the check stopped. Only the value is
    recorded, never the name), `grain_name` and `single_item` (since
    2026-12-16 11:37 UTC, PR #59's deploy; the incomplete-record checks added after the 2026-12-01 and 12-02 F5 disputes,
    in that order after `meat_name`: the name suggests a food made with a
    gluten grain, or the list holds one item. A hit means every check
    listed before it passed; a record that two of them would hold is counted
    under the first. Neither records the name or the text). Skipped:
    `source` (not Open Food Facts), `no_text`, `gf_label`, `label_text`,
    `signal_note` (the code gates), `no_key`. Absent on `timeout` / `error`.
  - `jev_ms`: Jev's round-trip. Absent when Jev wasn't asked.
  Coverage = settled ÷ all barcode scans with ingredient data; the bake-off
  predicts ~half for Open Food Facts records.
- `app_version` — client build, from the `X-Client-Version` header.
- `week_id`, `first_week` (both paths, also on `scan_failed`; iOS ≥ 1.5.3
  only) — the return-visit values (`plans/return-visits-2026-12-23.md`).
  Recorded together or not at all (`readCohort`, `api/_analytics.js`):
  - `week_id`, from the `X-Week-Id` header: a random v4 UUID the app mints
    and replaces every Monday (UTC). Counting distinct values gives a week's
    active installs. It can't follow an install from one week to the next.
  - `first_week`, from `X-First-Week`: the Monday (`YYYY-MM-DD`, UTC) of the
    week the install made its first scan attempt, or `before` for an install
    that already had scans when it updated to 1.5.3. Validated as a real
    Monday between `FIRST_WEEK_FLOOR` and the server's current week, with a
    day of clock slack; anything else drops both values.
  - Neither is derived from the device or from anything scanned, and
    `distinct_id` is still the IP hash. Not recorded on `barcode_recovery`,
    `review_prompt` or `engine_audit`. A reinstall mints fresh values, so it
    looks like a new install.

**Request and response fields (decision 009).** `POST /api/analyze` accepts
an optional `retake_after` in the JSON body (`{ image, retake_after }`),
validated as above. A valid value suppresses a second `retake_reason` and
records any held-back reason as `retake_withheld`; it never changes the
verdict, explanation, confidence or `caution_reason`. The response carries
`retake_reason` when the app should show the retake screen
instead of a verdict; the app branches only on a known value, like
`result_reason`. Nothing else in the response changes. Web ignores both
(spec T3); the barcode path never sets `retake_reason`.

**`app_version` (both events).** Analytics is server-side, so `$lib_version` is
always `posthog-node` — the SDK, not the app. Without this header a release is
unattributable. The value is whitelisted server-side to a short dotted-numeric
shape (`normalizeAppVersion`): the header is untrusted and would otherwise let
anyone blow up the property's cardinality. **Absent means an old client** —
omitted, never bucketed as "unknown". iOS sends it; web does not (it has no
version to send — a stale web build is already visible as `platform: unknown`).

**`scan_failed`** — one per failed attempt. `reason` taxonomy:

- Server-side: `not_found` | `ocr_failed` | `rate_limited` | `claude_error` | `server_error`
- Client-beacon-only: `timeout` | `network` | `cancelled` | `interrupted` — these never reach the server as a request, so the iOS client reports them via `POST /api/track` (web doesn't beacon). The first two die on the wire. `cancelled` is the user tapping Cancel on a slow attempt — before 2026-08-28 that left no trace anywhere (user-cancel is an `AbortError` the client dropped before Sentry or the beacon fired). `interrupted` is the app going to the background mid-scan (`mobile/app/index.tsx` drops the in-flight request on the transition to `background` — deterministic, and before iOS suspends the process and kills the socket) — kept separate so switching apps during a long wait can't masquerade as giving up. The beacon allowlist rejects every other reason so server-side reasons can't be spoofed.
- `elapsed_ms` (`timeout` / `network` / `cancelled` only) — how long the user waited before the attempt died or they cancelled. Untrusted input: whitelisted to a finite number and clamped to `[0, 120000]`, dropped otherwise. This is the only measurement of the upload leg. `interrupted` deliberately carries none — it fires on the transition to the background, and would otherwise include time asleep. For `cancelled` the clock starts with the spinner (before the photo resize and the connectivity probe), so it matches what the user experienced; for `timeout` / `network` it starts after the probe, ~1–2 s later.
- `ocr_ms` (server-side OCR-path failures, when known) — Vision round-trip before the failure.
- `retake_after` (OCR only, present only when sent; decision 009) — the failed attempt followed a retake screen for that reason. Server-side on `rate_limited`, `ocr_failed`, `claude_error` and `server_error` (read before the rate-limit branch); client-side on `timeout`, `network`, `cancelled` and `interrupted`, through `/api/track`, whose body accepts an optional `retake_after` validated against the same four values and dropped otherwise. Known gap (R2): an attempt the app's offline pre-flight stops sends no beacon, and the flag is still spent, so the retry after "You're offline" isn't tagged.

**`engine_audit`** — the Jev fast path's audit (decision 007,
`plans/jev-fast-path-2026-09-24.md`). One per barcode scan where Jev settled a
verdict, sent after the response once Claude's verdict on the same record is
in (`runAfterResponse` → `waitUntil`). Its own event so it can never inflate
`scan`. Properties, all enums:

- `mode` — `JEV_MODE` at the time: `shadow` | `unsafe` | `full`.
- `jev_verdict` — `safe` | `unsafe` (Jev never settles caution).
- `claude_verdict` — `safe` | `caution` | `unsafe`, or `error` when the Claude
  call failed (possible only when Jev was served; otherwise the scan was a
  `claude_error` and no audit is sent).
- `claude_caution_reason` — Claude's `caution_reason` on a caution.
- `served` — `jev` | `claude`: whose verdict the user saw.
- `agree` — `jev_verdict = claude_verdict`. Absent when `claude_verdict = error`.
- `platform`, `app_version`, `$geoip_*` — same normalization as the other events.

**The Stage 1 → 2 gate (F4)**: ≥ 50 shadowed Jev-`safe` audits over ≥ 3 weeks
with **zero** where Claude isn't `safe`, and — a hard precondition that no
query can clear — a shipped local, whole-word meat/poultry check of the
product name (decision 007). Every disagreement blocks the gate until
its `claude_caution_reason` explains it — the product is never logged, so that
reason is all there is to read:

```sql
SELECT count() AS shadowed_safe,
       countIf(properties.claude_verdict IN ('caution', 'unsafe')) AS disagreements,
       countIf(properties.claude_verdict = 'error') AS claude_errors,
       min(timestamp) AS first, max(timestamp) AS last
FROM events
WHERE event = 'engine_audit' AND properties.jev_verdict = 'safe' AND properties.served = 'claude'
  AND coalesce(properties.app_version, '') NOT LIKE '%-rc%'
```

List the disagreements with `properties.claude_caution_reason`. What the gate
can prove: 50 of 50 agreeing bounds the disagreement rate at about 6% (95%,
rule of three); the bake-off replay (167 settled safes, 0 disagreements) is
the stronger evidence, and T4's numbers are Aaron's to raise. Tag-driven
disagreements can't occur by construction: a Jev `safe` carries only
allowlisted tags, so a disagreement comes from the text.

**The Stage 2 tripwire (F5)**: any `engine_audit` with `served = jev`,
`jev_verdict = safe` and `claude_verdict IN ('caution', 'unsafe')` — the user
already saw a `safe` Claude disputes. It's live as a PostHog alert:
- **The insight:** SQL insight `arpKoP2Y`, which counts exactly that over the
  last 2 hours.
- **The alert:** "Jev Stage 2 tripwire". It's checked hourly, fires above 0,
  and emails Aaron. Created 2026-09-25.
- **On a hit:** set `JEV_MODE=unsafe` and redeploy, then read the audit's
  `claude_caution_reason`.

`claude_verdict = error` is not a trip, because Claude failed rather than
disagreed.

**The audit reconciliation read** (shadow day, then weekly): every settled
fast-path scan should produce one `engine_audit`. They're sent after the
response via `waitUntil`, so a missing request context would drop them
silently (the function logs `runAfterResponse: no request context` on Vercel
if so). Expect `audits = settled`: a shadowed scan whose Claude call failed
has neither a `scan` nor an audit, and a served one has both:

```sql
SELECT
  (SELECT count() FROM events WHERE event = 'scan' AND properties.jev_outcome IN ('settled_safe', 'settled_unsafe') AND timestamp > now() - INTERVAL 7 DAY) AS settled,
  (SELECT count() FROM events WHERE event = 'engine_audit' AND timestamp > now() - INTERVAL 7 DAY) AS audits
```

**Jev silently off**: a revoked key or a retired `jev-1.16.0` turns every call
into `jev_outcome = error`, and nothing breaks, because Claude answers. A
deleted `TYPESAFE_API_KEY` turns it into `skipped` with `jev_via = no_key`.
Both are caught by a PostHog alert:
- **The insight:** SQL insight `knnH9HjY`, over the last 24 hours:
  - `jev_failed` counts `jev_outcome IN ('error', 'timeout')` plus
    `skipped` with `jev_via = 'no_key'`;
  - `jev_expected` counts every `jev_outcome` except `skipped`, plus
    `no_key`;
  - `jev_failed_pct` is the share, and reads 0 when `jev_expected < 3`, so a
    single blip on a quiet day can't page.
- **The alert:** "Jev silently off". It's checked daily and fires above 20.

The denominator deliberately leaves out gate-skipped scans, because roughly a
third of real barcode scans carry a gluten-free label and would dilute the
share. Shallow `/api/health` shows key presence only.

In `full`, a Claude outage leaves served Jev verdicts unaudited
(`claude_verdict = error`, not a tripwire). The Claude deep health check and
`claude_error` failures are the net for that.

**Dashboard:** "Jev fast path: production bake-off" (PostHog dashboard
2133661, tagged `jev-fast-path`) holds the scorecard, the trends, and the
disagreement tables built from these reads. Its data starts 2026-09-25 02:09
UTC, after the verification scans. A weekly email of it goes out Mondays at
12:00 UTC.

**The shadow-day read** (rollout step 2): `jev_ms` p95 under 800 ms from Vercel,
and a `jev_outcome` mix like the bake-off's (about half of the asked records
settle):

```sql
SELECT properties.jev_outcome AS outcome, count() AS scans,
       quantile(0.5)(toFloat(properties.jev_ms)) AS p50_ms,
       quantile(0.95)(toFloat(properties.jev_ms)) AS p95_ms
FROM events
WHERE event = 'scan' AND properties.method = 'barcode' AND properties.jev_outcome IS NOT NULL
GROUP BY outcome ORDER BY scans DESC
```

**Verdict-share reads across a stage change.** Once Jev serves (`unsafe` /
`full`), a barcode `scan`'s `verdict` is Jev's on `engine = jev` scans, and those
carry no `caution_reason` (Jev never cautions). Decision 006's day-28 read, and
any other read of Claude's barcode verdicts, takes `verdict` / `caution_reason`
from `scan` where `engine = 'claude'` plus `claude_verdict` /
`claude_caution_reason` from `engine_audit` where `served = 'jev'` — Claude read
every one of those records too.

**`barcode_recovery`** — the barcode-to-photo recovery funnel
(`plans/barcode-recovery-2026-09-05.md` §7). When a barcode lookup comes up
empty — HTTP 404 `not_found`, or HTTP 200 carrying `result_reason:
"missing_context"` (the additive marker `api/barcode.js` sets only on the
no-ingredient-data branch) — the iOS client shows a neutral recovery state
that leads to photographing the label, and beacons the stages of that flow via
`POST /api/recovery`. Its own event so it can never inflate `scan` or
`scan_failed`; those keep their existing semantics (a no-context 200 is still
a `scan` with `had_ingredient_data=false`, a 404 is still `scan_failed`
`not_found`). Properties:

- `flow_id` — random v4 UUID minted by the client when a recovery state is
  first shown; shared by every stage of that one flow and nothing else. Lives
  only in the client's memory and transient route params — never in Recents,
  never a device/user ID, never derived from the barcode. A new recovery
  journey gets a new ID. **Funnel queries count unique `flow_id`s per stage,
  not raw events** — `photo_started` can repeat on retries.
- `reason` — `not_found` | `missing_context`.
- `stage` — `shown` (the state actually rendered, once per flow) |
  `photo_started` (the user committed a photo to analysis — a shutter press or
  a library pick, *not* merely opening the photo camera) |
  `result_displayed` (a validated fresh result screen is on screen, once per
  flow) | `exited` (explicit close / "Scan another product" / opening Recents
  before completion). Picker cancel, offline, couldn't-read and Cancel are
  *not* exits — the flow stays open. A flow that ends without `exited` or
  `result_displayed` (process death, lost beacon) is unknown, not synthesized
  as abandonment.
- `source` (`photo_started` only) — `camera` | `picker`.
- `result_mode`, `verdict`, `confidence` (`result_displayed` only) — bounded
  enums. A `menu` result is tracked as a menu and is **not** a successful
  label recovery.
- `platform`, `app_version`, `$geoip_*` — same normalization as the other events.

The endpoint rebuilds the payload from an allowlist: unknown `stage` /
`reason` / non-v4 `flow_id` → 400; an invalid optional is dropped, never
bucketed; bodies over 1 KB → 413; any other property is discarded. Its own
per-IP cap (200/day, sized for several events per scan) — separate from the
scan quota and from `/api/track`'s 50/day, with the same per-instance caveat.

**Primary read** (first at day 14 after public release, day 28 if under 20
started flows): unique flows with a displayed *label* result ÷ unique flows
that started a photo, split by `reason` and `app_version`; also shown →
photo_started and shown → displayed-label conversion. Report the
low-confidence share and menu outcomes separately — a displayed result is not
proof the evidence was complete.

**Read done 2027-01-01** (public release to 2027-01-01 ~18:00 UTC, App Review
and `-rc` builds excluded): 210 of 225 started flows showed a label result (93%,
target ≥ 50%), no menus, 64 of the 210 at low confidence. The loss is before the
photo: 225 of 358 shown flows started one (63%). In the last 30 days 61 of 166
flows never did; in 31 of those the person scanned nothing else for 10 minutes,
and in 14 their next scan was an ordinary photo outside the flow. So after 1.5.2
the full-screen prompt is gone and a dead end opens the photo camera directly.

**What `shown` means by version:** up to 1.5.2, the full-screen prompt; after
it, the photo camera with its notice. Compare shown → photo_started across that
line by `app_version` (baseline 63%), and expect some of the gain to be those
ordinary photos moving into the flow: check shown → label result too (59%).

**`review_prompt`** — the App Store review ask
(`plans/review-prompt-visibility-2026-09-15.md`). The native rating sheet
(`AppStore.requestReview`, via `expo-store-review`) gives the app no callback —
not whether it was shown, not what was tapped — and Apple drops it silently on
TestFlight installs, after three asks per device per year, and for undocumented
reasons. This event records the two facts the client *can* know, beaconed via
`POST /api/review`. Its own event so it can never inflate `scan` / `scan_failed`
/ `barcode_recovery`; it is not a scan outcome and must never appear in the
failure taxonomy. Properties:

- `stage` — `requested` (`mobile/services/review.ts` handed a rating request to
  iOS: lifetime scans ≥ 3, once per install, `requestReview()` resolved without
  throwing — which excludes TestFlight, where `isAvailableAsync()` is false and
  the once-per-install flag is never set. **Simulator and Xcode-installed dev
  builds are not excluded** — StoreKit always "shows" the sheet in development
  and the beacon fires; the runbook gives smoke builds an `-rc` app_version, so
  every read filters `app_version NOT LIKE '%-rc%'`) | `store_opened` (the user
  tapped the "Write us a review" link on a result screen; the beacon fires once
  iOS accepted the `apps.apple.com/...?action=write-review` URL, which it does
  for almost any https URL — a floor on taps, not proof the compose sheet
  opened. Read it by distinct id: one rage-tapper can send ten.)
- `platform`, `app_version`, `$geoip_*` — same normalization as the other events.
- Nothing else. No rating, no review text, no scan count, no verdict.

The endpoint rebuilds the payload from an allowlist: unknown `stage` → 400;
bodies over 512 bytes → 413; every other property is discarded. Own per-IP cap
(10/day — a device sends at most one `requested` per install and a handful of
`store_opened`), separate from the scan quota, `/api/track` and `/api/recovery`,
with the same per-instance caveat.

**Read** (weekly; automated since 2026-11-09 as the Reviews line of the
weekly snapshot routine's analyst read, see `reports/weekly-snapshot/README.md`;
first read 2026-10-15 or after 20 `requested` from
non-`-rc` versions, whichever is later): `requested` per week is the count of
rating requests the client handed to iOS, with best-effort (fire-and-forget)
delivery — a prompt can be shown while its beacon is lost, so it is an
*approximate* ceiling on prompts shown, not a hard one. Compare against the
public rating count per storefront (App Store Connect has no API for it, but
`itunes.apple.com/lookup?bundleId=com.glutenornot.scanner&country=<cc>` returns
`userRatingCount`; the routine uses that). `store_opened` (distinct
ids) is a *floor* on write-review intent; compare against the written reviews
list. Query:

```sql
SELECT toStartOfWeek(timestamp) AS wk, properties.stage AS stage,
       count() AS events, count(DISTINCT distinct_id) AS ids
FROM events
WHERE event = 'review_prompt' AND properties.app_version NOT LIKE '%-rc%'
GROUP BY wk, stage ORDER BY wk
```

Neither is a true funnel — Apple hides the middle, and two unknowns stay
separate: whether the sheet was *presented* (Apple suppresses it for the
device-level "In-App Ratings & Reviews" setting, the yearly cap, an existing
rating on this version, and undocumented reasons) and whether a presented sheet
was *answered* (users dismiss). Rising `requested` with a flat rating count says
the loss is downstream of the request; it does not say which of the two. What
code can still change is the ask's timing and the write-review link's
placement — not Apple's presentation logic.

**Retake: the day-14 read** (decision 009, `plans/retake-state-2026-10-11.md`).
Counted from the *public* 1.5.1 release, day 28 if fewer than 20 retake
responses were delivered. Every number is a server-event proxy, not a measure
of what a user saw.

Filters for every query (except 4): `properties.platform = 'ios'`;
`app_version >= '1.5.1'` (a string comparison, fine until a 1.10); no `-rc`
builds, no Cupertino; `timestamp >=` the 1.5.1 public release time, read from
`currentVersionReleaseDate` in
`https://itunes.apple.com/lookup?bundleId=com.glutenornot.scanner`.

1. **Retake responses delivered** (the proxy for screens shown, T9): `scan`
   events with `retake_reason IS NOT NULL`, by `retake_reason`.
2. **Retake outcomes, as two separate tables** — never summed into one ratio
   (the same attempt can produce a server `scan` and a client `scan_failed`):
   - 2a: retake `scan` events (`retake_after IS NOT NULL`), by `retake_after`
     × verdict × `caution_reason` × whether
     `coalesce(retake_reason, retake_withheld)` is set (works across the cap's deploy);
   - 2b: retake `scan_failed` events, by `retake_after` × reason.
   - Retake rate = 2a's total ÷ query 1. Reported; no target.
3. **Held back by D4** (T8): `scan` events with `caution_reason =
   'incomplete'` and neither `retake_reason` nor `retake_withheld`, method
   `ocr`, mode `label`. Excluding `retake_withheld` keeps capped retakes out
   of the warning-bearing D4 count. Exclude `list_gate = 'no_end'` too: since
   the list-end note (issue #50) those cautions carry neither field by
   design, with or without warning rows, so they would swell this count.
4. **The diagnostic:** `list_heading_word` among `no_heading` scans from the
   API merge onward, all clients, still without `-rc` builds and Cupertino.
   The 2026-11-08 early read missed that filter, and test builds made up
   10 of its 18 rows.

```bash
KEY=$(grep -m1 '^POSTHOG_PERSONAL_API_KEY=' .env | cut -d= -f2-)
# 1. retake responses delivered (proxy for screens shown)
SQL="SELECT properties.retake_reason AS r, count() FROM events WHERE event='scan' AND properties.platform='ios' AND properties.app_version >= '1.5.1' AND coalesce(properties.app_version,'') NOT LIKE '%-rc%' AND coalesce(properties.\$geoip_city_name,'') != 'Cupertino' AND timestamp >= '<1.5.1 public release time>' AND properties.retake_reason IS NOT NULL GROUP BY 1"
curl -sS -X POST "https://us.posthog.com/api/projects/457245/query/" -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -d "$(jq -n --arg q "$SQL" '{query:{kind:"HogQLQuery",query:$q},refresh:"force_blocking"}')" | jq -c '.results'
# 2a. retake scans (never summed with 2b) — same curl
SQL="SELECT properties.retake_after, properties.verdict, properties.caution_reason, coalesce(properties.retake_reason, properties.retake_withheld) IS NOT NULL AS again, count() FROM events WHERE event='scan' AND properties.platform='ios' AND properties.app_version >= '1.5.1' AND coalesce(properties.app_version,'') NOT LIKE '%-rc%' AND coalesce(properties.\$geoip_city_name,'') != 'Cupertino' AND timestamp >= '<1.5.1 public release time>' AND properties.retake_after IS NOT NULL GROUP BY 1,2,3,4"
```

```sql
-- 2b. retake failures
SELECT properties.retake_after, properties.reason, count() FROM events WHERE event='scan_failed' AND <same filters> AND properties.retake_after IS NOT NULL GROUP BY 1,2
-- 3. held back by D4 (T8)
SELECT count() FROM events WHERE event='scan' AND <same filters> AND properties.method='ocr' AND properties.mode='label' AND properties.caution_reason='incomplete' AND properties.retake_reason IS NULL AND properties.retake_withheld IS NULL AND coalesce(properties.list_gate,'') != 'no_end'
-- 4. the diagnostic, all clients, from the API merge onward
SELECT properties.list_heading_word, count() FROM events WHERE event='scan' AND properties.list_gate='no_heading' AND timestamp >= '<merge time>' AND coalesce(properties.app_version,'') NOT LIKE '%-rc%' AND coalesce(properties.$geoip_city_name,'') != 'Cupertino' GROUP BY 1
```

What to do with the results:
- **The loop alarm** (in 2a, with at least 10 events, those with
  `coalesce(retake_reason, retake_withheld)` set outnumber those without):
  before the cap, the screen was likely looping people; after it, most retakes
  still can't be read fully, though the second screen is withheld. Consider
  flipping T1 to send `unclear` straight to the amber card.
  - **The 2026-11-08 read showed 6 of 7 coming back again**, below the
    10-event floor. Aaron chose **one retake per scan** instead (plans/retake-one-max-2026-11-08.md).
  - **From that deploy on, `retake_reason` can't come back on a
    `retake_after` scan.** "Again" means `retake_withheld IS NOT NULL`, so
    for windows that span the deploy, group 2a by
    `coalesce(properties.retake_reason, properties.retake_withheld)`.
- **2b is mostly `cancelled`:** retakes are being abandoned mid-upload — the
  weak-signal problem, not this screen. Note it for the weak-signal plan.
- **`list_heading_word` true on half or more:** open the gate investigation.
  The one-retake follow-up read (2026-12-06) had it at 26 of 36, from 16
  devices: issue #58.
- **Query 3 large next to query 1:** revisit T8.
- Then close the plan.

## Return visits

The reads for `week_id` and `first_week` (`plans/return-visits-2026-12-23.md`).
An install is active in a week when it made a scan attempt, so every read uses
both events. Filters: `event IN ('scan', 'scan_failed')`,
`properties.week_id IS NOT NULL`, no `-rc` builds, no Cupertino, and
`timestamp >=` the 1.5.3 public release time (`currentVersionReleaseDate`).
Weeks start on Monday: `toStartOfWeek(timestamp, 1)`.

```sql
-- Week-1 return by cohort: of the installs that first scanned in a week, how
-- many scanned again the week after
SELECT properties.first_week AS cohort,
  uniqIf(properties.week_id, toStartOfWeek(timestamp, 1) = toDate(cohort)) AS started,
  uniqIf(properties.week_id, toStartOfWeek(timestamp, 1) = toDate(cohort) + 7) AS back_week1
FROM events WHERE <filters> AND properties.first_week != 'before'
GROUP BY cohort ORDER BY cohort

-- New versus returning per week, and scans per returning install
SELECT toStartOfWeek(timestamp, 1) AS wk,
  uniqIf(properties.week_id, properties.first_week = toString(wk)) AS new_installs,
  uniqIf(properties.week_id, properties.first_week != toString(wk)) AS returning,
  countIf(event = 'scan' AND properties.first_week != toString(wk)) / returning AS scans_per_returning
FROM events WHERE <filters> GROUP BY wk ORDER BY wk
```

**Both queries are unrun** (no client sends the values yet): check them
against the first `-rc.smoke` events before trusting a number.

How to read them:
- **`before` installs count as returning**, which is right: they scanned
  before 1.5.3. They never enter a week-1 cohort.
- **The latest cohort's `back_week1` is incomplete** until its second week
  ends. Drop the last two weeks from a return-rate read.
- **Sample size.** At about 30 new installs a week, one cohort's return rate
  is good to about ±15 points and four pooled cohorts to about ±8. Judging one
  change (say 25% to 35%) needs roughly 325 installs on each side.
- **People counts elsewhere still use `distinct_id`** (the IP hash), so they
  stay continuous across the release. Don't mix the two in one ratio.
- **What it can't answer:** anything that follows one install across weeks,
  such as whether installs whose first scan failed come back less (decided
  2026-12-23: the weekly token was chosen over a permanent install id to keep
  the policy's "No device IDs").

## Privacy invariant

**Never add the scanned barcode or product to these events.** The privacy policy promises "no record of what you scanned" — and a UPC resolves to a product name, so even the raw code is a record. The fast-path fields follow the same rule: `jev_via` names a code branch, and the templated explanation (which names the grain) never goes into an event. `meat_name` records only that the product-name check fired, never the name or the word that matched. Missed barcodes are visible only in ephemeral Vercel runtime logs. If a durable coverage metric is ever wanted, that's a deliberate privacy-policy amendment first, code second. The `barcode_recovery` `flow_id` is not an exception: it is random, minted per flow, and carries no product or device information — the recovery funnel is deliberately content-free. Neither are the return-visit values: `week_id` is random and replaced weekly, `first_week` is a date, and both come from the app's own storage, never from a scan or the device.

## Excluding non-user traffic

Apple's App Store review scans once per submission and never succeeds, which
inflates OCR failure counts after every release (14 of 35 `ocr_failed` events in
the 30 days to 2026-08-13). Exclude it from any rate or capture-quality read —
the rule and both query forms are in `reports/weekly-snapshot/README.md`. It is
a rule, not a list: `distinct_id` is a hash of the client IP, so the identity
changes per submission.

## Metric caveats

On a client timeout the server may still complete and emit `scan` — one attempt can then appear in both `scan` and `scan_failed`. Don't compute failure rate as `scan_failed / (scan + scan_failed)` without noting the overlap (reconcile item on the ROADMAP). The same overlap applies to `cancelled` when the body had already arrived before the user gave up.

For the same reason the retake read's 2a (retake `scan` events) and 2b (retake `scan_failed` events) are never one ratio: a retake attempt can appear in both (decision 009, R2).

`cancelled` **lowers the success-rate tile by design.** A user who gave up after 30 s on a weak-signal upload had a failed attempt from their seat; a three-attempts-one-verdict session *was* a 33% experience, and the weekly review should see it. (If that ever proves the wrong call, the alternative was a separate `scan_cancelled` event — toggle T3 in the plan.)
