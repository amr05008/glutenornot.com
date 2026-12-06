/**
 * Shared utilities for API endpoints
 */

// Shared rate limiting state across all endpoints (analyze + barcode = 50 total)
let rateLimitMap = new Map();
const RATE_LIMIT = 50;
const RATE_LIMIT_WINDOW = 24 * 60 * 60 * 1000; // 24 hours in ms

// Decision 010 (2026-12-06): Opus 5.5 in fast mode. Opus 5.5 always thinks
// (it rejects `thinking: disabled`), so effort is the control; the API default
// is `medium`, and `low` kept the probe's thinking short (mean 12 tokens on
// barcode records, 92 on real labels), with no false-safe on the graded eval
// cases (plans/opus-5-5-fast-probe-2026-12-06.md, decision 010). Fast mode
// writes the reply up to 2.5× faster at 2× the price: the probe's p50 fell from
// 2.9 s to 0.95 s on barcodes and 2.6 s to 1.2 s on photos.
const CLAUDE_MODEL = 'claude-opus-5-5';
const CLAUDE_EFFORT = 'low';
const CLAUDE_API_URL = 'https://api.anthropic.com/v1/messages';

/**
 * Read a CLAUDE_SPEED value: unset means `fast`, and so does `fast`;
 * `standard` turns fast mode off, as a kill switch (env changes need a
 * redeploy). Any other value, an empty or blank one included, is read as
 * `standard`: a typo should cost speed, never money (PR #56 review, Sol). Pure.
 */
function normalizeClaudeSpeed(raw) {
  if (raw === undefined || raw === null) return 'fast';
  return String(raw).trim().toLowerCase() === 'fast' ? 'fast' : 'standard';
}

/** The speed an environment's CLAUDE_SPEED selects (default: this process's). */
function claudeSpeed(env = process.env) {
  return normalizeClaudeSpeed(env.CLAUDE_SPEED);
}

/**
 * The request fields every direct Anthropic call carries beyond model,
 * max_tokens and messages: the effort, and `speed` only when fast. Shared
 * with the deep health check so the canary asks for exactly what a scan
 * asks for. Never sent to OpenRouter (fast mode isn't offered on Bedrock or
 * Vertex).
 */
function claudeRequestFields(speed) {
  return { output_config: { effort: CLAUDE_EFFORT }, ...(speed === 'fast' ? { speed: 'fast' } : {}) };
}

// Fallback route (decision 008): when the direct call fails, the same model
// answers through OpenRouter's Anthropic-compatible Messages endpoint — "same
// brain, different pipe", so the verdict rules and their evals still hold.
// OpenRouter spells the version with a dot; a test keeps it paired with
// CLAUDE_MODEL. Off unless OPENROUTER_API_KEY is set. It runs at the model's
// default effort and standard speed (decision 010): slower, but it only
// answers when the direct route can't.
const OPENROUTER_MODEL = 'anthropic/claude-opus-5.5';
const OPENROUTER_API_URL = 'https://openrouter.ai/api/v1/messages';
// Bedrock and Vertex only: neither goes through Anthropic's own keys, billing
// or front door, which is what failed on 2026-09-16, 09-24 and 09-29. No
// provider that keeps prompts, and zero data retention endpoints only.
const OPENROUTER_PROVIDER = {
  only: ['amazon-bedrock', 'google-vertex'],
  data_collection: 'deny',
  zdr: true,
};

// Anthropic statuses worth retrying: 429 (rate limit) and every 5xx — 529
// (overloaded), 503, and Cloudflare's 520–527 in front of api.anthropic.com
// (an unretried 522 reached a user on 2026-07-22). A transient failure also
// takes the fallback once retries run out (decision 008). 501 and 505 are
// in too: nothing we send can earn one, a failed request isn't billed, and
// the fallback only bills an answer — so a stray one costs ~1 s, not money
// (grill, PR #39). Everything else (auth, credit, bad request) won't be
// fixed by an immediate retry, so we surface it right away.
function _isTransientStatus(status) {
  return status === 429 || status >= 500;
}

// Failures the fallback answers. Not bad_request or error: our own malformed
// request fails the same way on any pipe, and masking it helps no one.
const FALLBACK_KINDS = new Set(['overloaded', 'model_retired', 'auth', 'credit', 'empty']);

/**
 * A classified failure from the Claude call. `kind` is the actionable bucket:
 *   'overloaded'    — 429/529/5xx or a network error (transient, retried first)
 *   'auth'          — 401/403, or a missing API key (key invalid/expired/forbidden)
 *   'credit'        — 400 whose body mentions credit balance or usage limits
 *                     (billing exhausted, or the Console spend limit reached)
 *   'model_retired' — 404 (the pinned model is gone, as on 2026-06-17)
 *   'bad_request'   — any other 400 (malformed request, e.g. bad params)
 *   'empty'         — HTTP 200 but no text content came back
 *   'error'         — any other non-OK status
 */
class ClaudeError extends Error {
  constructor(kind, status = null, detail = null) {
    super(`CLAUDE_${String(kind).toUpperCase()}`);
    this.name = 'ClaudeError';
    this.kind = kind;
    this.status = status;
    this.detail = detail;
  }
}

function _sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function _timeoutSignal(ms) {
  return AbortSignal.timeout(ms);
}

// Decision 010: a fast request and its standard-speed resend share one
// attempt's 25 s budget (PR #56 review, round 2: separate budgets let a slow
// refusal plus a slow resend run the worst case to ~95 s, past the documented
// 70 s). A resend needs at least this much of the attempt left to be worth
// sending. With less, there's no resend: a 400 that rejects fast mode itself
// (_isFastSpeedRejection) counts as transient, so the next attempt (at
// standard speed) or the fallback answers; every other error keeps its kind.
const FAST_RESEND_MIN_MS = 5000;

// A 400 that rejects fast mode itself. The API's real wording, captured
// 2026-12-06 from `speed: fast` on Opus 4.8 (withdrawn 2026-11-30):
//   "'claude-opus-4-8' does not support the `speed` parameter. This feature
//    is only available on supported models."
// The refusal has to name `speed` or fast mode as the thing refused, in one
// phrase: a word anywhere plus refusal wording anywhere let "unsupported
// content block type … speed=fast" through (PR #56 review, Sol). Only this
// kind of 400 may count as transient without a standard-speed confirmation;
// any other 400 is our own request and never goes to the fallback.
// This is an allowlist of known forms, not general recognition: a truthful
// rejection in other words ("This model does not support `speed`.") reads as
// `bad_request`. That only matters for a fast 400 with under 5 s of the
// attempt left; earlier, any fast 400 is confirmed at standard speed. Add a
// phrase, with a fixture, when the provider is seen using one; never go back
// to matching words independently.
const FAST_SPEED_REJECTIONS = [
  // The API's own wording.
  /\b(?:does|do) not support (?:the )?[`'"]?speed[`'"]? parameter\b/i,
  // "speed is not supported", "the `speed` parameter is not available"
  /[`'"]?\bspeed[`'"]?(?: parameter)? is (?:not supported|unsupported|not available|not enabled)\b/i,
  // "fast mode is not available …", "does not support fast mode"
  /\bfast mode is (?:not supported|unsupported|not available|not enabled|only available)\b/i,
  /\b(?:does|do) not support fast mode\b/i,
];

/**
 * Is this 400 body the provider refusing fast mode? Reads the provider's own
 * `error.message` in full (the log detail is cut to 300 characters) and only
 * returns a boolean, so the untruncated message never rides on an error that
 * gets logged (PR #56 review, Sol). A JSON body without a string
 * `error.message` doesn't count; only a body that isn't JSON is read as text.
 */
function _isFastSpeedRejectionBody(raw) {
  let message;
  try {
    const parsed = JSON.parse(raw);
    message = typeof parsed?.error?.message === 'string' ? parsed.error.message : '';
  } catch {
    message = typeof raw === 'string' ? raw : '';
  }
  return FAST_SPEED_REJECTIONS.some((pattern) => pattern.test(message));
}

function _isFastSpeedRejection(err) {
  return err?.kind === 'bad_request' && err.fastSpeedRejected === true;
}

// Elapsed time for the retry deadline and the shared attempt budget: a
// monotonic clock, so a wall-clock step can't stretch a budget (PR #56 review,
// round 3). Whole milliseconds, as AbortSignal.timeout expects.
function _monotonicNow() {
  return Math.floor(performance.now());
}

function _truncate(str, max = 300) {
  if (typeof str !== 'string') return null;
  return str.length > max ? `${str.slice(0, max)}…` : str;
}

/**
 * Build the user-message content for a Claude call so the static prompt is
 * served from the prompt cache. Two text blocks: the static prompt with a
 * cache breakpoint, then the per-request text after it. Anything before the
 * breakpoint must be byte-identical across requests or the cache misses, so
 * never interpolate per-request data into `staticText`.
 *
 * Why (2026-09-16): each scan sent ~6.2K uncached input tokens of which
 * 6,078 was the OCR CLAUDE_PROMPT (verified live: call 1 cache_creation 6078,
 * call 2 cache_read 6078, 43 uncached). Cached reads bill at 0.1× (write
 * 1.25× once per 5 min), so a scan costs ~4× less — and the live evals with it.
 * Opus 5.5 caches prefixes of 512+ tokens; both prompts clear that. A switch
 * between fast and standard speed starts a separate cache entry.
 */
function buildCachedContent(staticText, dynamicText) {
  return [
    { type: 'text', text: staticText, cache_control: { type: 'ephemeral' } },
    { type: 'text', text: dynamicText },
  ];
}

// Per-attempt cap on the Anthropic call. Opus legitimately takes tens of
// seconds on a long menu, so this only cuts off hung connections.
const CLAUDE_ATTEMPT_TIMEOUT_MS = 25000;
// Total cap on retrying: once this much time has been spent, no new attempt is
// launched. With the 25s per-attempt cap, a fully hung upstream resolves in
// ~50s of Claude time (two attempts) — at the edge of the OCR client's 60s
// budget instead of far past it (three hung attempts would be ~76s), and far
// below Vercel's 300s kill. The barcode client's 30s budget can still be
// exceeded by one hung attempt on top of the lookup waterfall; the overall
// per-request deadline remains a roadmap item.
const CLAUDE_RETRY_DEADLINE_MS = 45000;
// With a fallback configured, stop retrying Anthropic sooner so the fallback's
// one attempt fits inside the same worst case: 20s + a hung attempt (25s) +
// the fallback (25s) = the old 45s + 25s.
const CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS = 20000;

/**
 * One Messages API request. Resolves to the first text block's text; throws a
 * {@link ClaudeError} classified by status. Both routes speak the same
 * Messages shape, so both go through here.
 */
async function _requestText({ url, headers, body, fetchImpl, attemptTimeoutMs, timeoutSignal = _timeoutSignal }) {
  let response;
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: timeoutSignal(attemptTimeoutMs),
    });
  } catch (err) {
    // Network-level failure (DNS, connection reset, fetch abort/timeout) — transient.
    throw new ClaudeError('overloaded', null, err && err.message);
  }

  if (response.ok) {
    const data = await response.json().catch(() => null);
    // Decision 010: Opus 5.5's safety classifiers can decline (HTTP 200,
    // stop_reason "refusal"). Whatever text came before the decline is not a
    // verdict, so it reads as no answer — `empty`, which the fallback takes —
    // with the category in the log.
    if (data && data.stop_reason === 'refusal') {
      throw new ClaudeError('empty', response.status, `refusal: ${data.stop_details?.category ?? 'unknown'}`);
    }
    // Find the first text block rather than assuming content[0] — resilient
    // to the thinking blocks Opus 5.5 can put first.
    const blocks = (data && Array.isArray(data.content)) ? data.content : [];
    const textBlock = blocks.find((b) => b && b.type === 'text' && b.text);
    const text = textBlock && textBlock.text;
    if (!text) {
      throw new ClaudeError('empty', response.status, 'No text content in Claude response');
    }
    if (data.stop_reason === 'max_tokens') {
      // Truncated output usually fails JSON parsing downstream and degrades to
      // the generic caution fallback as a 200 — make that visible instead of silent.
      console.warn('Claude response truncated at max_tokens', {
        maxTokens: body.max_tokens,
        outputTokens: data.usage && data.usage.output_tokens,
      });
    }
    // usage.speed is the speed that actually ran (`fast` or `standard`).
    return { text, provider: data.provider, speed: data.usage?.speed };
  }

  const status = response.status;
  const raw = await response.text().catch(() => '');
  const detail = _truncate(raw);

  if (_isTransientStatus(status)) throw new ClaudeError('overloaded', status, detail);
  if (status === 401 || status === 403) throw new ClaudeError('auth', status, detail);
  if (status === 404) throw new ClaudeError('model_retired', status, detail);
  if (status === 400) {
    const kind = /credit balance|usage limits/i.test(detail || '') ? 'credit' : 'bad_request';
    const error = new ClaudeError(kind, status, detail);
    // Classified here, from the full body, and kept as a boolean only: the
    // untruncated provider text must not ride on an error the handlers log.
    error.fastSpeedRejected = kind === 'bad_request' && _isFastSpeedRejectionBody(raw);
    throw error;
  }
  throw new ClaudeError('error', status, detail);
}

/**
 * Call Claude, with automatic retry on transient failures and — when
 * OPENROUTER_API_KEY is set — one attempt at the same model through
 * OpenRouter if the direct call fails (decision 008).
 *
 * Returns `{ text, via, speed }`: the assistant's text, `'anthropic'` or
 * `'openrouter'` for the route that answered, and the speed that ran
 * (`fast` | `standard`, from the response's usage; undefined when the reply
 * didn't say). On failure throws the direct
 * call's {@link ClaudeError} (the fallback's own failure is only logged), whose
 * `kind` distinguishes a transient overload (worth a retry) from a persistent
 * key/billing/request problem (not worth retrying) — so callers and
 * observability can tell "try again in a minute" apart from "something is
 * actually broken".
 *
 * `content` is the user message: a plain string, or the block array from
 * {@link buildCachedContent} when the static prompt should be cached.
 *
 * Options (mainly for tests): `fetchImpl`, `maxRetries`, `baseDelayMs`, `sleepImpl`,
 * `nowImpl` (the clock), `timeoutSignal` (ms → AbortSignal).
 */
async function callClaude({ maxTokens, content }, options = {}) {
  const fallbackKey = process.env.OPENROUTER_API_KEY?.trim();
  const messages = [{ role: 'user', content }];

  let primaryError;
  try {
    const { text, speed } = await _callAnthropic({ maxTokens, messages }, {
      retryDeadlineMs: fallbackKey ? CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS : CLAUDE_RETRY_DEADLINE_MS,
      ...options,
    });
    return { text, via: 'anthropic', speed };
  } catch (err) {
    if (!fallbackKey || !FALLBACK_KINDS.has(err.kind)) throw err;
    primaryError = err;
  }

  const { fetchImpl = fetch, attemptTimeoutMs = CLAUDE_ATTEMPT_TIMEOUT_MS, timeoutSignal = _timeoutSignal } = options;
  try {
    const { text, provider, speed } = await _requestText({
      url: OPENROUTER_API_URL,
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fallbackKey}`,
      },
      body: { model: OPENROUTER_MODEL, max_tokens: maxTokens, messages, provider: OPENROUTER_PROVIDER },
      fetchImpl,
      attemptTimeoutMs,
      timeoutSignal,
    });
    // Every activation is logged: a silent fallback is how you learn weeks
    // later that the primary died on Tuesday.
    console.warn('Claude served via OpenRouter fallback', {
      provider,
      primary: describeClaudeError(primaryError),
    });
    return { text, via: 'openrouter', speed };
  } catch (fallbackError) {
    console.error('OpenRouter fallback failed too', {
      primary: describeClaudeError(primaryError),
      fallback: describeClaudeError(fallbackError),
    });
    throw primaryError;
  }
}

async function _callAnthropic(
  { maxTokens, messages },
  {
    fetchImpl = fetch,
    maxRetries = 2,
    baseDelayMs = 400,
    sleepImpl = _sleep,
    attemptTimeoutMs = CLAUDE_ATTEMPT_TIMEOUT_MS,
    retryDeadlineMs = CLAUDE_RETRY_DEADLINE_MS,
    nowImpl = _monotonicNow,
    timeoutSignal = _timeoutSignal,
  } = {}
) {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new ClaudeError('auth', null, 'ANTHROPIC_API_KEY not configured');
  }

  let lastError = null;
  const startedAt = nowImpl();
  let speed = claudeSpeed();
  const send = (s, timeoutMs) => _requestText({
    url: CLAUDE_API_URL,
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: { model: CLAUDE_MODEL, max_tokens: maxTokens, messages, ...claudeRequestFields(s) },
    fetchImpl,
    attemptTimeoutMs: timeoutMs,
    timeoutSignal,
  });

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (attempt > 0) {
      // Out of retry budget — surface the last transient failure rather than
      // launching another attempt the client has no time left to wait for.
      // Checked before the backoff (don't sleep when no retry can follow) and
      // after it (the sleep mustn't carry an attempt past the deadline).
      if (nowImpl() - startedAt >= retryDeadlineMs) break;
      // Exponential backoff with a little jitter: 400ms, 800ms, …
      const delay = baseDelayMs * 2 ** (attempt - 1) + Math.floor(Math.random() * 150);
      await sleepImpl(delay);
      if (nowImpl() - startedAt >= retryDeadlineMs) break;
    }

    const attemptEndsAt = nowImpl() + attemptTimeoutMs;
    try {
      return await send(speed, attemptTimeoutMs);
    } catch (err) {
      let failure = err;
      // Decision 010: fast mode is an optimization, never a reason a scan
      // fails. Its own rate limit (429), or a request the API won't take at
      // fast speed — a 400 (fast mode withdrawn, as it was from Opus 4.8 on
      // 2026-11-30) or a 403 (the org losing access) — drops it for the rest
      // of this call. The standard request goes out at once, inside this
      // attempt and on what's left of its budget, so neither the attempt cap
      // nor the retry deadline can skip it (PR #56 review, round 1: a fast 400
      // on the last attempt lost the scan), and the attempt still ends when
      // it would have (round 2: a fresh budget pushed the worst case past
      // 70 s). With too little left there's no resend: a 400 that rejects
      // fast mode itself is transient (the next attempt, now at standard
      // speed, or the fallback answers), and any other error keeps its own
      // kind, so an unrelated 400 surfaces as `bad_request` (round 3).
      if (speed === 'fast' && (err.status === 429 || err.status === 403 || err.kind === 'bad_request')) {
        speed = 'standard';
        const remainingMs = attemptEndsAt - nowImpl();
        if (remainingMs >= FAST_RESEND_MIN_MS) {
          console.warn('Claude fast mode refused; retrying at standard speed', { ...describeClaudeError(err), remainingMs });
          try {
            return await send(speed, remainingMs);
          } catch (standardError) {
            failure = standardError;
          }
        } else if (_isFastSpeedRejection(err)) {
          // No time to confirm at standard speed, but the 400 rejects fast
          // mode itself, so it says nothing about the scan: transient.
          console.warn('Claude fast mode refused with too little of the attempt left; treating it as transient', { ...describeClaudeError(err), remainingMs });
          failure = new ClaudeError('overloaded', err.status, `fast mode refused late: ${err.detail ?? ''}`);
        }
        // Otherwise the error keeps its own kind (PR #56 review, round 3): a
        // 400 that doesn't name fast mode stays `bad_request` (never sent to
        // the fallback), a 403 stays `auth`, a 429 is already `overloaded`.
      }
      // Only a transient failure is worth another attempt.
      if (failure.kind !== 'overloaded') throw failure;
      lastError = failure;
    }
  }

  // Exhausted retries on a transient failure.
  throw lastError || new ClaudeError('error', null, 'Unknown Claude failure');
}

/**
 * Map a {@link ClaudeError} (or any thrown error) to an HTTP status + JSON body
 * for an API response. All Claude failures are 503s (the fault is service-side),
 * but the `code`/`retryable`/`message` fields let clients tell a transient busy
 * signal from a persistent outage.
 */
function claudeErrorResponse(error) {
  const kind = error && error.kind;
  if (kind === 'overloaded') {
    return {
      status: 503,
      body: {
        error: 'Analysis service busy',
        code: 'ANALYSIS_BUSY',
        retryable: true,
        message: 'Our analysis service is busy right now. Please try again in a few moments.',
      },
    };
  }
  // auth / credit / bad_request / empty / error / non-Claude errors: an
  // immediate retry won't help, so don't imply one will.
  return {
    status: 503,
    body: {
      error: 'Analysis service unavailable',
      code: 'ANALYSIS_UNAVAILABLE',
      retryable: false,
      message: 'Our analysis service is temporarily unavailable. Please try again later.',
    },
  };
}

/**
 * Compact, log-safe description of a Claude failure for console output.
 */
function describeClaudeError(error) {
  if (error && error.name === 'ClaudeError') {
    return { kind: error.kind, status: error.status, detail: error.detail };
  }
  return { kind: 'unknown', message: error && error.message };
}

function _setRateLimitMap(map) {
  rateLimitMap = map;
}

function _getRateLimitMap() {
  return rateLimitMap;
}

function getClientIP(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) {
    return forwarded.split(',')[0].trim();
  }
  return req.headers['x-real-ip'] || req.socket?.remoteAddress || 'unknown';
}

/**
 * Coarse, IP-derived geography from Vercel's edge headers. Vercel populates
 * these on every request with no extra config, resolving them from the client
 * IP at the edge — so we get location without ever handling the raw IP here.
 * City is percent-encoded by Vercel (e.g. "San%20Francisco"); decode it.
 * Returns null for any field the edge didn't resolve.
 */
function getClientGeo(req) {
  const h = req.headers || {};
  let city = h['x-vercel-ip-city'] || null;
  if (city) {
    try {
      city = decodeURIComponent(city);
    } catch {
      // Not valid percent-encoding — keep the raw value rather than throw.
    }
  }
  return {
    country: h['x-vercel-ip-country'] || null,
    region: h['x-vercel-ip-country-region'] || null,
    city,
  };
}

function checkRateLimit(ip) {
  const now = Date.now();
  const record = rateLimitMap.get(ip);

  if (!record) {
    return { allowed: true };
  }

  // Check if window has expired
  if (now - record.windowStart > RATE_LIMIT_WINDOW) {
    rateLimitMap.delete(ip);
    return { allowed: true };
  }

  // Check if under limit
  if (record.count < RATE_LIMIT) {
    return { allowed: true };
  }

  // Rate limited
  const resetIn = RATE_LIMIT_WINDOW - (now - record.windowStart);
  return { allowed: false, resetIn };
}

function incrementRateLimit(ip) {
  const now = Date.now();
  const record = rateLimitMap.get(ip);

  if (!record || now - record.windowStart > RATE_LIMIT_WINDOW) {
    rateLimitMap.set(ip, { windowStart: now, count: 1 });
  } else {
    record.count++;
  }
}

function formatTimeRemaining(ms) {
  const hours = Math.floor(ms / (60 * 60 * 1000));
  const minutes = Math.floor((ms % (60 * 60 * 1000)) / (60 * 1000));

  if (hours > 0) {
    return `${hours} hour${hours > 1 ? 's' : ''}`;
  }
  return `${minutes} minute${minutes > 1 ? 's' : ''}`;
}

/**
 * Normalize a verdict string to one of the valid values.
 * Claude sometimes returns non-standard verdicts like "warning" or "ask server".
 */
function normalizeVerdict(verdict) {
  if (typeof verdict !== 'string') return 'caution';
  const v = verdict.toLowerCase().trim();
  if (v === 'safe') return 'safe';
  if (v === 'unsafe' || v === 'not safe' || v === 'danger' || v === 'dangerous') return 'unsafe';
  // Anything else (caution, warning, ask, check, unknown, etc.) → caution
  return 'caution';
}

/**
 * Decision 006: a caution must name one specific reason. The prompts ask for
 * `caution_reason`; this keeps whatever the model returns inside the enum —
 * unknown or missing on a caution becomes "other" (measured, T7), and a
 * reason on any other verdict is dropped.
 */
const CAUTION_REASONS = ['oats', 'may_contain', 'conflict', 'undeclared_source', 'incomplete', 'other'];

function normalizeCautionReason(verdict, reason) {
  if (verdict !== 'caution') return undefined;
  if (typeof reason !== 'string') return 'other';
  const r = reason.toLowerCase().trim();
  return CAUTION_REASONS.includes(r) ? r : 'other';
}

export {
  RATE_LIMIT,
  RATE_LIMIT_WINDOW,
  CLAUDE_MODEL,
  CLAUDE_EFFORT,
  claudeSpeed,
  normalizeClaudeSpeed,
  claudeRequestFields,
  OPENROUTER_MODEL,
  OPENROUTER_API_URL,
  OPENROUTER_PROVIDER,
  CLAUDE_ATTEMPT_TIMEOUT_MS,
  CLAUDE_RETRY_DEADLINE_MS,
  CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS,
  ClaudeError,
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
  CAUTION_REASONS,
  normalizeCautionReason,
  _setRateLimitMap,
  _getRateLimitMap,
};
