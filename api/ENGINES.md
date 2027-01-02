# Who answers a scan

Three engines can produce a verdict. This page covers:

- the order they run in;
- what each one may answer;
- what happens when any of them fails;
- where to look when something breaks.

Decision 007 explains why Jev exists, decision 008 why the fallback exists, and decision 010 why Claude is Opus 5.5 in fast mode. This page is how they combine.

**Keep it current.** Update this page in the same PR as any change to:

- what a `JEV_MODE` serves;
- `callClaude`'s retry or fallback rules;
- the model a route calls;
- a new engine or route.

## The engines

| | Jev (fast path) | Claude, direct | Claude via OpenRouter (fallback) |
|---|---|---|---|
| **What** | TypeSafe `jev-1.16.0` (LTSafe, bumped from `1.13.0` on 2026-12-23): yes/no questions about an ingredient list, turned into a verdict by a code rule | Opus 5.5 on Anthropic's API (`CLAUDE_MODEL`), at effort `low`, in fast mode unless `CLAUDE_SPEED=standard` | **The same Opus 5.5** (`OPENROUTER_MODEL`), on Amazon Bedrock or Google Vertex, at the model's default effort and standard speed |
| **Answers** | Only a clear `unsafe`, or in `full` mode a clear `safe`. Never `caution` | Every scan that reaches it | Only when the direct call fails |
| **Scans** | Open Food Facts barcodes that pass the code gates | Photos and barcodes | Photos and barcodes |
| **Code** | `api/_jev.js`, plus `fastPathGate` / `decideFastPath` / `runFastPath` in `api/barcode.js` | `callClaude` → `_callAnthropic` in `api/_utils.js` | `callClaude` in `api/_utils.js` |
| **Config** | `TYPESAFE_API_KEY` + `JEV_MODE` | `ANTHROPIC_API_KEY` + `CLAUDE_SPEED` | `OPENROUTER_API_KEY` |
| **Off switch** | `JEV_MODE=off`, then redeploy | none: it's the judge of record. `CLAUDE_SPEED=standard`, then redeploy, turns off fast mode only | remove the key, then redeploy |
| **Budget** | 800 ms, no retries, in parallel with Claude | 25 s per attempt, retries on overload | one 25 s attempt |
| **Data sent** | ingredient text only (the rule reads the product name on our server, for the name checks, and never sends it) | ingredient text; for a barcode, also the product name | same as direct |

The two newer engines work on different axes, and that's what keeps this manageable:

- **Jev changes who judges.** It can answer before Claude, only where it's sure. Claude still runs on every scan and audits it.
- **The fallback changes how Claude is reached.** Same weights, same prompt, same verdict rules. A verdict through OpenRouter is a Claude verdict.

## Order of operations

**Photo:** Vision reads the text → `callClaude` (direct first, then the fallback on failure) → the safe floor and the ingredient-list gate → the verdict. Jev never sees photos.

**Barcode:**

1. The lookup waterfall runs: Open Food Facts → USDA → Nutritionix → UPCitemdb. A source that has the product with nothing to judge it by (no ingredients, no allergen tags) does not end the search: from an empty Open Food Facts record the lookup asks USDA and answers from USDA's record alone if it has an ingredient statement. The empty record's product name goes to Claude beside USDA's (a name like "Soy Sauce" carries a verdict by itself); nothing else crosses over, and it never switches when the empty record says anything beyond a name: any label, any traces tag, a malformed tag field, or a name that suggests a gluten-grain food (`blocksSourceSwitch`). USDA is asked only about 12- to 14-digit scans, in each digit form at once under one 3 s deadline, and a row counts only if its own GTIN equals the scan padded to 14 digits. USDA's ingredients are used only when every request answered in full and every matching row with a list has the same list, punctuation included; otherwise the record is name-only, and it still ends the lookup, so a product USDA knows is never handed to UPCitemdb (`queryUSDA`). The same holds after an Open Food Facts miss: the lookup goes on to Nutritionix and UPCitemdb only when every USDA request answered that the product isn't there; an unanswered USDA search ends the lookup with no data, and a scan USDA can't be asked about (not 12 to 14 digits) ends it as not found. The product name and the ingredient list sent to Claude are each forced onto one line (`oneLine`), so neither can start a line that reads as another field. A USDA record is never sent to Jev (`fastPathGate`: `source`).
2. If there's no product or no ingredient data, the code answers with no engine (`result_reason: missing_context`).
3. Claude starts, through `callClaude`.
4. At the same time, when `JEV_MODE` isn't `off` and the record passes the code gates, Jev is asked. The handler waits up to 800 ms for it.
5. If Jev settles a verdict the mode serves, the response goes out now (`engine: jev`), and Claude finishes afterwards as the audit (`engine_audit`).
6. Otherwise the handler waits for Claude (`engine: claude`). A settled verdict the mode doesn't serve is audited too.

What each `JEV_MODE` serves when Jev settles:

| `JEV_MODE` | Jev settles `unsafe` | Jev settles `safe` | Jev falls through, times out or errors |
|---|---|---|---|
| `off` (default) | Jev is never asked | Jev is never asked | Claude |
| `shadow` (2026-09-25 to 2026-10-18) | Claude serves; audited | Claude serves; audited | Claude |
| `unsafe` (Stage 1, 2026-10-18 to 2026-11-08) | **Jev serves**; Claude audits | Claude serves; audited | Claude |
| `full` (Stage 2, live since 2026-11-08) | **Jev serves**; Claude audits | **Jev serves**; Claude audits | Claude |

Stage 2 had two preconditions: the F4 data gate, which cleared on 2026-10-18, and the meat-name check below, live since 2026-11-08 (PR #47). Aaron set `full` by hand once both were met, and it has been live since the 2026-11-08 redeploy (~20:05 UTC). To step back, set `JEV_MODE=unsafe` (or `off`) and redeploy.

### The meat-name check (Jev's `safe` only)

Claude reads the product name; Jev and the rule read only the ingredient list. Take a meat or poultry product whose list doesn't name the meat, such as a "Chicken Broth" listing water, salt and natural flavor. Claude calls it `caution` (`undeclared_source`: flavorings in a meat product). Jev's `meat_poultry` question can't see the meat, so without this check the rule could settle it `safe`.

- **What it does:** `nameMarksMeat` (`api/barcode.js`) runs after every other check but the two below, just before a `safe` settles. A meat or poultry word in the Open Food Facts product name sends the scan to Claude, with `jev_outcome = fell_through` and `jev_via = meat_name`.
- **Unsafe is untouched.** The unsafe branch runs first and never reads the name. The check isn't a code gate either, so Jev is still asked.
- **Matching:** whole words on the lowercased, accent-stripped name ("ham" never matches inside "Champions"), in `GLUTEN_GRAIN_PATTERN`'s languages.
  - Each language's meat and poultry species are covered, singular and plural (chickens, Enten, lam, canards, conejos, conigli), along with processed meats and the stock words (broth, bouillon, Brühe, fond, caldo, brodo). `fast-path.test.js` holds the singular-and-plural matrix per language; a new word goes in with both forms.
  - German and Dutch compound stems (Hähnchenbrust, Entenfond, rookworst) match inside a word, each guarded against its known look-alikes.
  - Some words are left out because they mostly name something else, such as chili, soup, pâté, hen and gallina (egg boxes), and wild (Wildreis). The code comment has the full list and why.
  - What it misses (fish, pâtés, brand-only names) still has Jev's own `meat_poultry` question on the list. Close a gap test-first, with a look-alike control.
- **Privacy:** the name stays on our server. It isn't sent to TypeSafe, and no event records it; `meat_name` is the only trace.
- **Cost:** on the bake-off's 996 records, replayed with Jev's recorded scores, it held 1 of 167 settled safes. That was "Bunte Pepperoni", German for peppers; widening the vocabulary after review held no more. Unsafe stayed at 342. A false hit costs only speed, because Claude answers.

### The incomplete-record checks (Jev's `safe` only)

On 2026-12-01 and 12-02 Jev's `safe` was served and Claude said `caution` (`incomplete`): the first two F5 disputes, 2 of 103 served safes. The products aren't recorded, so the cause can't be confirmed. Probing live Jev on synthetic records on 2026-12-16 showed the likely one. Jev catches a list cut off mid-word, but scores a tidy list that leaves out the flour as complete: "Spaghetti" listing water and salt, or "Candy" listing "Candy". 15 of 19 such records settled `safe`.

Two checks run after the meat-name check (live since 2026-12-16 11:37 UTC, PR #59), and each sends the scan to Claude:

- **`grain_name`** (`nameSuggestsGluten`): the product name suggests a food usually made with a gluten grain (bread, pasta, biscuits, pizza, beer, licorice), or names a grain, oats or gluten outright. Claude reads the name and the list together. It follows the meat-name check's terms: the same languages, whole words plus guarded German and Dutch stems, a singular-and-plural matrix in `fast-path.test.js`, and no name field sent to TypeSafe or put in an event. (Claude gets the name, as it always has. Jev gets the ingredient text unchanged, so a list that is only the product's name does carry it.)
- **`single_item`** (`listsOneItem`): the list holds one item, counting only its first sentence and stopping at a recognized allergen, facility or storage note ("Candy; may contain milk, soy"), and counting a product name the list opens with as one item, however it's punctuated (a name with its own comma holds the record outright). A list that opens with "Contains 2% or less of" has lost its start, so it's held too. A note in brackets ends the list too, so a few real lists ("whey (contains milk), salt") go to Claude. The notes are a glossary too, so one worded some other way can still count. That's a bare name or a description more often than a recipe. Real one-ingredient foods (pumpkin seed oil) go to Claude too.
- **Unsafe is untouched**, as with the meat-name check.
- **Cost:** on the 996 records with fresh Jev scores (2026-12-16), they held 14 of 162 settled safes, all `safe` by Opus: 1 on the name and 13 on the single item. Unsafe stayed at 344. A held scan also needs a Claude route to be up, where a served Jev `safe` didn't.
- **Reach of the name check:** 404 named records in that set were `unsafe` by Opus. With the names isolated (each list swapped for "Water, salt.", tags cleared, every Jev score forced clear), the two name checks hold 289 (72%). That measures the vocabulary, not production: on real records the tag and word checks stop most of these first. The word list was widened on this same set, so expect less on new products. The other 115 include brand-only names ("Pick up", "Pim's"), vague descriptions and foods the list doesn't know.
- **Exceptions are narrow on purpose.** A missing exception costs speed, and a loose one can serve a wrong `safe`: "Black Pepper Pasta" once slipped through the guard for Italian "per pasta". `fast-path.test.js` re-checks every food form behind ordinary words.
- **Still open:** a description with a comma in it counts as two items, and a record with no name gets no name check. Of those 19 synthetic records, 3 still settle `safe`: two sub-lists on their own ("Filling: sugar, glucose syrup, cocoa butter.") and one list missing its start under a neutral name. Claude's audit is the only net there.

## What triggers the fallback

This all happens inside `callClaude`, one scan at a time. There's no memory between scans.

| Direct response | Kind | Retried on Anthropic? | Falls back? |
|---|---|---|---|
| 429, any 5xx (including Cloudflare's 520–527 in front of `api.anthropic.com`), a network error, or a 25 s timeout | `overloaded` | yes | yes, once the retries are spent |
| 401 or 403, or no `ANTHROPIC_API_KEY` | `auth` | no | yes, at once |
| 400 whose body says "credit balance" or "usage limits" | `credit` | no | yes, at once |
| 404 | `model_retired` | no | yes, at once |
| 200 with no non-empty text block, or a safety refusal (`stop_reason: refusal`, whatever text came first; the category is in the log detail) | `empty` | no | yes, at once |
| any other 400 | `bad_request` | no (but see fast mode below) | **no**: our malformed request fails on any route |
| any other non-OK status: the other 4xx (402, 408, 409, 413, 422, …), or a 3xx fetch didn't follow | `error` | no | **no** |

- **Fast mode drops itself** (decision 010). When a fast request gets a 429 (fast mode has its own rate limit), a 403 (the org losing access) or a `bad_request` (fast mode withdrawn, as Opus 4.8's was on 2026-11-30), the call sends the same request without `speed` at once, inside the same attempt and on **what's left of that attempt's 25 s**, logging `Claude fast mode refused; retrying at standard speed`. Neither the attempt cap nor the retry deadline can skip it: the PR #56 review found a fast 400 on the last attempt losing the scan when the retry waited for a next attempt. Because the resend shares the attempt's budget, the worst case below is unchanged; a fresh budget would have let a slow refusal plus a slow resend reach about 95 s (review round 2). If under 5 s of the attempt is left, there's no resend. Then only a 400 that rejects fast mode itself counts as `overloaded`, so the next attempt (now at standard speed) or the fallback answers. That means the provider's full `error.message` holds a refusal phrase that names `speed` or fast mode as the thing refused, such as the API's real wording, captured 2026-12-06 from Opus 4.8 ("does not support the `speed` parameter"). The phrases are in `api/_utils.js`. They are an allowlist of known forms: a rejection in other words reads as `bad_request`, so add a phrase, with a fixture, when the provider is seen using one. These don't count: "the fast model", a validation error about the value, or an unrelated refusal that happens to mention speed. The check runs where the body is read and keeps only a yes/no on the error, so the full provider text never reaches the logs (PR #56 review, Sol). Every other error keeps its own kind (review round 3): an unrelated 400 stays `bad_request` and never reaches the fallback, a 403 stays `auth`, and a 429 is `overloaded` anyway. The resend's own failure is handled as in the table: a 400 surfaces (our request), a 403 is `auth` (falls back), a 429 is `overloaded` (retried at standard, then falls back). A 401 or a `credit` is never retried this way.
- **Retries** apply to `overloaded` only:
  - at most 3 attempts;
  - backoff of 400 ms, then 800 ms, plus up to 150 ms of jitter.
- **The retry deadline** is 20 s with a fallback key set, 45 s without. It's checked before and after each backoff, so no attempt starts past it.
- **The fallback** makes one attempt, with no retry.
- **If the fallback also fails,** the caller gets the Anthropic error. The client message and the `scan_failed` reason (`claude_error`) are the same as without a fallback.

How long a scan waits before the fallback answers:

| How Anthropic fails | Wait |
|---|---|
| An instant 4xx (key, credits, spend limit, retired model) | about 0 s (proven in production on 2026-09-29) |
| Fast 503s, as on 2026-09-29 | about 7 s |
| Hung connections | up to about 45 s, then up to 25 s for the fallback: 70 s worst case |

## When something fails

| What's down | Photo scan | Barcode, Jev served (`unsafe` / `full`) | Barcode, Claude served | Signals |
|---|---|---|---|---|
| **Jev** (timeout, error, bad key, retired pin) | unaffected | Claude serves instead | unaffected | `jev_outcome` = `error` / `timeout`, or `skipped` with `jev_via = no_key`; alert `knnH9HjY` (daily) |
| **Anthropic direct** (fallback working) | served via OpenRouter | unaffected; the audit runs via OpenRouter, so the F5 tripwire stays armed | served via OpenRouter | direct monitor DOWN, fallback monitor UP; `claude_via = openrouter`; log `Claude served via OpenRouter fallback`; fallback-only check `analysis_fallback.status: ok` |
| **Anthropic direct and OpenRouter** | error (`ANALYSIS_BUSY` / `UNAVAILABLE`) | **still served**; the audit records `claude_verdict = error`, which isn't a trip, so F5 is blind to these | error | both monitors DOWN; `scan_failed` with `reason = claude_error`; fallback-only check `analysis_fallback.status: error` |
| **OpenRouter only** | unaffected | unaffected | unaffected | fallback monitor DOWN (`?deep=1&check=fallback`); fallback-only check `analysis_fallback.status: error` |
| **Google Vision** | fails: OCR has no fallback | unaffected | unaffected | `scan_failed` on OCR |

## Rules that keep this from becoming a mess

1. **A Claude failure never widens what Jev serves.** Only `JEV_MODE` decides that. When Claude fails on both routes, a Jev verdict the mode doesn't serve is never promoted: the handler throws instead (`if (c.error) throw c.error`, `api/barcode.js`). Serving Jev during an outage would be a new decision, gated like decision 007's stages.
2. **The fallback is the same model as the direct route.** A test pairs `OPENROUTER_MODEL` with `CLAUDE_MODEL`. Since decision 010 it runs at the model's default effort (`medium`), not `low`, and at standard speed: the same weights, allowed to think more. It's slower, and the live evals don't run at that effort (decision 010 lists it as a known gap). A different model there would be a new engine:
   - it needs the full zero-false-safe eval gate;
   - it gets its own `engine` value, never `claude`;
   - its verdicts should be marked lower confidence.
3. **`engine` says who judged; `claude_via` says how Claude was reached.**
   - Never encode a route in `engine`, or a judge in `claude_via`.
   - A new judge means a new `engine` value, plus updates to `ANALYTICS.md`, the privacy policy and this page.
   - A new route means a new `claude_via` value, and the same updates.
4. **The direct deep check pings only Anthropic.** Jev and the fallback report configuration only; neither is pinged or changes `healthy`. The fallback gets its own check, `?deep=1&check=fallback`, and its own monitor. This avoids duplicate OpenRouter pings while keeping each route's outage visible independently.
5. **Every engine outside the judge of record can be switched off without a code change,** as in the off-switch row above. Changing `JEV_MODE` or either key takes effect only after a redeploy.
6. **Each engine's data exposure is in the privacy policy.** Jev gets ingredient text only. Claude, by either route, gets ingredient text, plus the product name for a barcode. Nothing else goes to any of them. The fast path's own code may read more on our server: the meat-name check reads the product name. Sending anything new to TypeSafe would be a privacy-policy change first.
7. **Bumping a model moves both Claude routes.** Change `CLAUDE_MODEL`, then `OPENROUTER_MODEL`; the pairing test fails until both match. Then check that the new slug has Bedrock or Vertex endpoints: `GET https://openrouter.ai/api/v1/models/<slug>/endpoints`. A new Jev pin needs a re-grade (decision 007). For `anthropic/claude-opus-5.5` this was checked on 2026-12-06: pings with our `provider` block were answered by Amazon Bedrock.
8. **Fast mode is an optimization, never a dependency** (decision 010). A refused fast request retries at standard speed, as described above, and `CLAUDE_SPEED=standard` turns it off. The direct deep check sends a scan's effort and speed, so a withdrawn fast mode shows up within one monitor interval.

## Reading it

**Who answered scans:**

```sql
SELECT properties.method AS method,
       multiIf(properties.engine = 'jev', 'jev',
               properties.claude_via = 'openrouter', 'claude via openrouter',
               properties.claude_via = 'anthropic', 'claude direct',
               'no engine, or before 2026-09-29') AS answered_by,
       count() AS scans
FROM events
WHERE event = 'scan' AND timestamp > now() - INTERVAL 7 DAY
  AND coalesce(properties.app_version, '') NOT LIKE '%-rc%'
GROUP BY method, answered_by
ORDER BY scans DESC
```

- **No engine** means a barcode answered by code: no product, or no ingredient data.
- **Failures:** `scan_failed` with `reason = claude_error` means both Claude routes failed (or the direct route failed with a kind that doesn't fall back).
- **Jev's side:** `jev_outcome` / `jev_via` on `scan`, and the `engine_audit` events (`ANALYTICS.md`).
- **Fast mode:** `claude_speed` on `scan` (`fast` or `standard`, from the API's own usage block). It isn't a retry counter: `standard` also comes from the kill switch, and from an OpenRouter answer that reports a speed. On `claude_via = anthropic` scans while `CLAUDE_SPEED` selects fast, a `standard` points at a refused fast request; confirm it with the `Claude fast mode refused` log line.
- **Health:**
  - Shallow `/api/health`: `services.analysis.speed` (what `CLAUDE_SPEED` selects), `services.fast_path` (`key`, `mode`) and `services.analysis_fallback` (`key`).
  - Deep `?deep=1` (needs the token): `analysis`, the direct ping, which decides `healthy` (the Vision key must also be present). It sends a scan's effort and speed with `max_tokens: 1`; on Opus 5.5 one token sometimes comes back as no text, which this ping's 2xx rule allows. `analysis_fallback` reports key presence only, not liveness; it makes no OpenRouter call.
  - Fallback-only `?deep=1&check=fallback` (same token): pings OpenRouter alone, answering 200 or 503 on the fallback by itself. Anthropic isn't called. Its prompt is "Reply with only the word ok." with `max_tokens: 8`, because this check needs a text block and one token of Opus 5.5 often isn't one (decision 010).
  - **Uptime monitors** (UptimeRobot, keyword type, e-mail alerts, both live since 2026-09-29; an incident starts when the keyword is missing). **Interval: 5 min each** (default retained by choice; no interval change pending). The interval is configured in UptimeRobot, not in this repo:
    - direct: `"analysis":{"status":"ok"` on `?deep=1`;
    - fallback: `"analysis_fallback":{"key":"configured","status":"ok"` on `?deep=1&check=fallback`.

    Each route gets ~288 scheduled pings/day; OpenRouter previously got ~576/day because both 5-minute monitors pinged it. Removing the duplicate ping halves scheduled OpenRouter calls without changing either monitor's interval. Keep both monitors enabled: the direct check no longer tests fallback liveness.

    `web/tests/api/health.test.js` pins both strings. Change the JSON shape and you must change the monitors. The direct keyword names `analysis`, and the direct response no longer includes fallback liveness. Each monitor must use its own URL and keyword. UptimeRobot also marks a 503 as DOWN even when the keyword is present, which is why the fallback has its own URL rather than a second keyword on `?deep=1`.
  - The deep check doesn't ping Jev; its health is read from `jev_outcome`.
- **Proving the fallback in production:**
  1. Disable (don't archive) the production workspace's Anthropic key in the Console. It takes effect at once, and there's no redeploy or secret to restore.
  2. Run a scan tagged `x-client-version: 0.0.0-rc.smoke` on each path, and check for `claude_via = openrouter`.
  3. Re-enable the key.

  This was done on 2026-09-29, 15:27–15:30 UTC.

## Known gaps (2026-09-29)

1. **There's no circuit breaker.** Every scan tries Anthropic first. A hung-connection outage costs up to about 45 s before the fallback, which is past the barcode client's 30 s budget. Build a short "direct is down" flag only if `claude_ms` on `claude_via = openrouter` scans shows long waits.
2. **When both Claude routes are down, Jev-served verdicts go unaudited.** `claude_verdict = error` isn't an F5 trip. That only matters from Stage 1 on, and only for the outage window.
3. **`engine_audit` doesn't record `claude_via`.** Audits are the same model on either route, so agreement reads are unaffected. Add it if audits ever need route-level accounting.
4. **Vision has no fallback.** When OCR is down, photo scans fail, with no text to analyze.
