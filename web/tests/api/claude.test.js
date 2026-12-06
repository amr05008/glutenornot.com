import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { inspect } from 'node:util';
import {
  callClaude,
  claudeErrorResponse,
  describeClaudeError,
  ClaudeError,
  CLAUDE_MODEL,
  CLAUDE_EFFORT,
  claudeSpeed,
  normalizeClaudeSpeed,
  buildCachedContent,
  OPENROUTER_MODEL,
  OPENROUTER_API_URL,
  OPENROUTER_PROVIDER,
  CLAUDE_ATTEMPT_TIMEOUT_MS,
  CLAUDE_RETRY_DEADLINE_MS,
  CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS,
} from '../../../api/_utils.js';

// Build a minimal fetch Response stand-in.
function makeResponse({ ok, status, json, text }) {
  return {
    ok,
    status,
    json: async () => {
      if (typeof json === 'function') return json();
      return json;
    },
    text: async () => (typeof text === 'string' ? text : ''),
  };
}

function okWithText(textContent) {
  return makeResponse({ ok: true, status: 200, json: { content: [{ type: 'text', text: textContent }] } });
}

// No-op sleep + zero backoff so retry tests don't actually wait.
const fast = { baseDelayMs: 0, sleepImpl: async () => {} };

describe('callClaude', () => {
  const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    // These pin the direct path; the fallback has its own block below.
    vi.stubEnv('OPENROUTER_API_KEY', '');
    // Pin the default speed, so a CLAUDE_SPEED in the shell can't change these
    // tests' request counts (PR #56 review).
    vi.stubEnv('CLAUDE_SPEED', 'fast');
  });

  afterEach(() => {
    process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('returns the text content on a successful response', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okWithText('hello world'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'hello world', via: 'anthropic' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('finds the text block when a non-text block precedes it', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: { content: [{ type: 'thinking', thinking: 'hmm' }, { type: 'text', text: 'the verdict' }] },
    }));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('the verdict');
  });

  it('skips an empty-string text block and returns a later non-empty one', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: { content: [{ type: 'text', text: '' }, { type: 'text', text: 'real content' }] },
    }));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('real content');
  });

  it('throws empty ClaudeError when the only text-bearing block lacks a type', async () => {
    // Intentionally strict: the real Messages API always sets type on blocks,
    // so a type-less block is a malformed response, not content to trust.
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: { content: [{ text: 'no type field' }] },
    }));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ name: 'ClaudeError', kind: 'empty' });
  });

  it('throws empty ClaudeError when content is not an array', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: { content: 'oops' },
    }));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ name: 'ClaudeError', kind: 'empty' });
  });

  it('warns when the response was truncated at max_tokens', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: {
        content: [{ type: 'text', text: '{"verdict": "cau' }],
        stop_reason: 'max_tokens',
        usage: { output_tokens: 16 },
      },
    }));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('{"verdict": "cau');
    expect(warnSpy).toHaveBeenCalledWith(
      'Claude response truncated at max_tokens',
      { maxTokens: 16, outputTokens: 16 }
    );
  });

  it('sends the configured model and api key headers', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okWithText('ok'));
    await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    const [url, opts] = fetchImpl.mock.calls[0];
    expect(url).toBe('https://api.anthropic.com/v1/messages');
    expect(opts.headers['x-api-key']).toBe('test-key');
    const body = JSON.parse(opts.body);
    expect(body.model).toBe(CLAUDE_MODEL);
    expect(body.max_tokens).toBe(8);
  });

  it('throws auth ClaudeError without calling fetch when key is missing', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const fetchImpl = vi.fn();
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ name: 'ClaudeError', kind: 'auth' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('retries on 529 (overloaded) and succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(makeResponse({ ok: false, status: 529, text: 'overloaded' }))
      .mockResolvedValueOnce(okWithText('recovered'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('recovered');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // Pre-release review 2026-07-27 #2: a hung Anthropic connection held the
  // serverless function until Vercel's 300s kill while the client gave up at
  // 60s. Every attempt must carry an abort signal, and an aborted attempt is
  // transient (overloaded) — it takes the existing retry path.
  it('passes an abort signal to fetch on every attempt', async () => {
    const fetchImpl = vi.fn()
      .mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }))
      .mockResolvedValueOnce(okWithText('ok'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    for (const call of fetchImpl.mock.calls) {
      expect(call[1].signal).toBeInstanceOf(AbortSignal);
    }
  });

  // Grill follow-up to #2: per-attempt timeouts alone let 3 hung attempts run
  // ~76s, past the OCR client's 60s budget. A total retry deadline stops
  // launching new attempts once the budget is spent, so a fully hung upstream
  // resolves in ~50s of Claude time instead.
  it('stops launching retries once the total retry deadline has passed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      makeResponse({ ok: false, status: 529, text: 'overloaded' }),
    );
    const sleepImpl = vi.fn(async () => {});
    await expect(
      callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast, sleepImpl, retryDeadlineMs: 0 }),
    ).rejects.toMatchObject({ name: 'ClaudeError', kind: 'overloaded' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    // Grill round 2 (PR #37): out of budget means fail now, not after one more backoff.
    expect(sleepImpl).not.toHaveBeenCalled();
  });

  it('exhausts retries when every attempt times out and throws overloaded', async () => {
    const fetchImpl = vi.fn().mockRejectedValue(
      Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }),
    );
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ name: 'ClaudeError', kind: 'overloaded' });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('retries on a network error then succeeds', async () => {
    const fetchImpl = vi
      .fn()
      .mockRejectedValueOnce(new Error('network down'))
      .mockResolvedValueOnce(okWithText('back'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('back');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('exhausts retries on persistent 529 and throws overloaded', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(makeResponse({ ok: false, status: 529, text: 'overloaded' }));
    await expect(
      callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, maxRetries: 2, ...fast })
    ).rejects.toMatchObject({ name: 'ClaudeError', kind: 'overloaded', status: 529 });
    expect(fetchImpl).toHaveBeenCalledTimes(3); // initial + 2 retries
  });

  // 2026-07-22: a Cloudflare 522 in front of api.anthropic.com reached a user
  // as CLAUDE_ERROR, unretried. Every 5xx is the server's side of the wire.
  it.each([501, 505, 520, 521, 522, 523, 524, 525, 526, 527])(
    'treats a %i as overloaded and retries it',
    async (s) => {
      const fetchImpl = vi.fn().mockResolvedValue(
        makeResponse({ ok: false, status: s, text: '<html>error code: 522</html>' }),
      );
      await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
        .rejects.toMatchObject({ kind: 'overloaded', status: s });
      expect(fetchImpl).toHaveBeenCalledTimes(3);
    },
  );

  it.each([402, 408, 409, 413, 422])('keeps a %i as error, unretried', async (s) => {
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({ ok: false, status: s, text: 'nope' }));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'error', status: s });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('classifies 401 as auth and does not retry', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(makeResponse({ ok: false, status: 401, text: 'invalid x-api-key' }));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'auth', status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('classifies a 400 credit-balance error as credit', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      makeResponse({
        ok: false,
        status: 400,
        text: 'Your credit balance is too low to access the Anthropic API.',
      })
    );
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'credit', status: 400 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // 2026-09-24: a Console spend limit answers 400 "specified API usage limits"
  // — billing, like a credit run-out, not our malformed request.
  it('classifies a 400 usage-limit error as credit', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      makeResponse({
        ok: false,
        status: 400,
        text: 'You have reached your specified API usage limits. You will regain access on 2026-10-01 at 00:00 UTC.',
      })
    );
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'credit', status: 400 });
  });

  // 2026-06-17: a retired pin answers 404 not_found_error.
  it('classifies a 404 as model_retired and does not retry', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      makeResponse({ ok: false, status: 404, text: '{"type":"error","error":{"type":"not_found_error","message":"model: claude-old"}}' })
    );
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'model_retired', status: 404 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('classifies other 400s as bad_request', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(makeResponse({ ok: false, status: 400, text: 'invalid model' }));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'bad_request', status: 400 });
  });

  it('throws empty when a 200 response has no text content', async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(makeResponse({ ok: true, status: 200, json: { content: [] } }));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'empty' });
  });
});

// Decision 008: when the direct Anthropic call fails, the same model answers
// through OpenRouter (Bedrock / Vertex) — "same brain, different pipe".
// 2026-09-29: Anthropic answered every keyed call from our org with 503
// "credential validation failed" on every model.
describe('callClaude OpenRouter fallback', () => {
  const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;
  const ORIGINAL_OR_KEY = process.env.OPENROUTER_API_KEY;
  const ANTHROPIC = 'https://api.anthropic.com/v1/messages';

  beforeEach(() => {
    process.env.ANTHROPIC_API_KEY = 'test-key';
    process.env.OPENROUTER_API_KEY = 'or-key';
    vi.stubEnv('CLAUDE_SPEED', 'fast');
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY;
    if (ORIGINAL_OR_KEY === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = ORIGINAL_OR_KEY;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  // Anthropic answers with `primary`; OpenRouter with `fallback`.
  function routedFetch(primary, fallback) {
    return vi.fn(async (url) => (url === ANTHROPIC ? primary() : fallback()));
  }
  const status = (s, text = '') => () => makeResponse({ ok: false, status: s, text });

  it('pairs the fallback model with CLAUDE_MODEL', () => {
    // OpenRouter spells the version with a dot: claude-opus-5-5 → anthropic/claude-opus-5.5.
    expect(OPENROUTER_MODEL).toBe(`anthropic/${CLAUDE_MODEL.replace(/-(\d+)-(\d+)$/, '-$1.$2')}`);
  });

  it('never calls OpenRouter while Anthropic answers', async () => {
    const fetchImpl = routedFetch(() => okWithText('direct'), () => okWithText('fallback'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'direct', via: 'anthropic' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('falls back after the Anthropic retries are spent on a persistent 503', async () => {
    const fetchImpl = routedFetch(status(503), () => okWithText('via bedrock'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'via bedrock', via: 'openrouter' });
    const urls = fetchImpl.mock.calls.map(([url]) => url);
    expect(urls).toEqual([ANTHROPIC, ANTHROPIC, ANTHROPIC, OPENROUTER_API_URL]);
  });

  it('falls back on a Cloudflare 522 once the Anthropic retries are spent', async () => {
    const fetchImpl = routedFetch(status(522, '<html>error code: 522</html>'), () => okWithText('via bedrock'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'via bedrock', via: 'openrouter' });
    expect(fetchImpl.mock.calls.map(([url]) => url))
      .toEqual([ANTHROPIC, ANTHROPIC, ANTHROPIC, OPENROUTER_API_URL]);
  });

  it('sends the same model and message to OpenRouter, routed to Bedrock or Vertex only', async () => {
    const fetchImpl = routedFetch(status(503), () => okWithText('ok'));
    const content = buildCachedContent('STATIC', 'dynamic');
    await callClaude({ maxTokens: 16, content }, { fetchImpl, ...fast });
    const [url, opts] = fetchImpl.mock.calls.at(-1);
    expect(url).toBe('https://openrouter.ai/api/v1/messages');
    expect(opts.headers.Authorization).toBe('Bearer or-key');
    expect(opts.headers['x-api-key']).toBeUndefined();
    expect(opts.signal).toBeInstanceOf(AbortSignal);
    expect(JSON.parse(opts.body)).toEqual({
      model: OPENROUTER_MODEL,
      max_tokens: 16,
      messages: [{ role: 'user', content }],
      provider: OPENROUTER_PROVIDER,
    });
    expect(OPENROUTER_PROVIDER.only).toEqual(['amazon-bedrock', 'google-vertex']);
  });

  it.each([
    ['auth (401)', status(401, 'invalid x-api-key')],
    ['credit', status(400, 'Your credit balance is too low')],
    ['a usage limit', status(400, 'You have reached your specified API usage limits.')],
    ['model_retired (404)', status(404, 'not_found_error')],
    ['empty', () => makeResponse({ ok: true, status: 200, json: { content: [] } })],
  ])('falls back at once on %s, without retrying Anthropic', async (_label, primary) => {
    const fetchImpl = routedFetch(primary, () => okWithText('fallback'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'fallback', via: 'openrouter' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('falls back when the Anthropic key is missing', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const fetchImpl = routedFetch(() => okWithText('direct'), () => okWithText('fallback'));
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'fallback', via: 'openrouter' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  // Our own malformed request fails on any pipe; masking it helps no one.
  it('does not fall back on a bad_request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = routedFetch(status(400, 'messages: field required'), () => okWithText('fallback'));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'bad_request' });
    // Fast mode is dropped once (decision 010), then the error surfaces; OpenRouter is never asked.
    expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([ANTHROPIC, ANTHROPIC]);
  });

  it('surfaces the Anthropic error when OpenRouter fails too', async () => {
    const fetchImpl = routedFetch(status(503), status(502, 'no provider'));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ name: 'ClaudeError', kind: 'overloaded', status: 503 });
    expect(fetchImpl).toHaveBeenCalledTimes(4); // 3 Anthropic + 1 OpenRouter, no fallback retry
  });

  it('surfaces the Anthropic error when OpenRouter throws on the network', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (url === ANTHROPIC) return makeResponse({ ok: false, status: 401, text: 'bad key' });
      throw new Error('fetch failed');
    });
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'auth', status: 401 });
  });

  it('leaves the fallback one attempt inside the old worst case', () => {
    // A hung Anthropic attempt can start just before the retry deadline and
    // run a full attempt timeout; the fallback then gets one more attempt.
    // With a fallback configured that path must fit where the no-fallback
    // path already ended (deadline + one hung attempt).
    expect(CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS + 2 * CLAUDE_ATTEMPT_TIMEOUT_MS)
      .toBeLessThanOrEqual(CLAUDE_RETRY_DEADLINE_MS + CLAUDE_ATTEMPT_TIMEOUT_MS);
  });

  it('stops retrying Anthropic at the shorter deadline when a fallback is configured', async () => {
    // The client's clock is monotonic and injectable (nowImpl), not Date.now.
    let now = 0;
    const nowImpl = () => now;
    const fetchImpl = vi.fn(async (url) => {
      if (url !== ANTHROPIC) return okWithText('fallback');
      now += CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS; // each Anthropic attempt burns the whole budget
      return makeResponse({ ok: false, status: 503 });
    });
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast, nowImpl });
    expect(result.via).toBe('openrouter');
    expect(fetchImpl.mock.calls.filter(([url]) => url === ANTHROPIC)).toHaveLength(1);
  });

  // Grill (PR #37): the deadline was checked before the backoff sleep, so an
  // attempt could launch up to ~1 s past it and break the stated bound.
  it('does not launch an Anthropic retry that the backoff pushed past the deadline', async () => {
    let now = 0;
    const nowImpl = () => now;
    const fetchImpl = vi.fn(async (url) => {
      if (url !== ANTHROPIC) return okWithText('fallback');
      now = CLAUDE_RETRY_DEADLINE_WITH_FALLBACK_MS - 1; // fails just inside the deadline
      return makeResponse({ ok: false, status: 503 });
    });
    const sleepImpl = async (ms) => { now += ms; };
    const result = await callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, baseDelayMs: 400, sleepImpl, nowImpl });
    expect(result.via).toBe('openrouter');
    expect(fetchImpl.mock.calls.filter(([url]) => url === ANTHROPIC)).toHaveLength(1);
  });

  it('keeps the old behavior when no OpenRouter key is set', async () => {
    delete process.env.OPENROUTER_API_KEY;
    const fetchImpl = routedFetch(status(503), () => okWithText('fallback'));
    await expect(callClaude({ maxTokens: 8, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'overloaded', status: 503 });
    expect(fetchImpl.mock.calls.every(([url]) => url === ANTHROPIC)).toBe(true);
  });
});

describe('claudeErrorResponse', () => {
  it('maps overloaded to a retryable 503 busy response', () => {
    const { status, body } = claudeErrorResponse(new ClaudeError('overloaded', 529));
    expect(status).toBe(503);
    expect(body.code).toBe('ANALYSIS_BUSY');
    expect(body.retryable).toBe(true);
  });

  it('maps auth to a non-retryable 503 unavailable response', () => {
    const { status, body } = claudeErrorResponse(new ClaudeError('auth', 401));
    expect(status).toBe(503);
    expect(body.code).toBe('ANALYSIS_UNAVAILABLE');
    expect(body.retryable).toBe(false);
  });

  it('maps credit to a non-retryable 503 unavailable response', () => {
    const { body } = claudeErrorResponse(new ClaudeError('credit', 400));
    expect(body.code).toBe('ANALYSIS_UNAVAILABLE');
    expect(body.retryable).toBe(false);
  });

  it('defaults unknown/non-Claude errors to the non-retryable response', () => {
    const { body } = claudeErrorResponse(new Error('boom'));
    expect(body.code).toBe('ANALYSIS_UNAVAILABLE');
    expect(body.retryable).toBe(false);
  });
});

describe('describeClaudeError', () => {
  it('summarizes a ClaudeError', () => {
    expect(describeClaudeError(new ClaudeError('auth', 401, 'bad key'))).toEqual({
      kind: 'auth',
      status: 401,
      detail: 'bad key',
    });
  });

  it('summarizes a generic error', () => {
    expect(describeClaudeError(new Error('boom'))).toEqual({ kind: 'unknown', message: 'boom' });
  });
});

// Prompt caching (2026-09-16 credit incident): the static prompt travels as
// its own content block with a cache breakpoint so the ~4K-token prefix is
// read from cache on every scan after the first, instead of billed in full.
describe('buildCachedContent', () => {
  it('puts the static text in a cache-marked block and the dynamic text after it', () => {
    const blocks = buildCachedContent('STATIC PROMPT', '### OCR Text:\nflour');
    expect(blocks).toEqual([
      { type: 'text', text: 'STATIC PROMPT', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: '### OCR Text:\nflour' },
    ]);
  });

  it('keeps the static block byte-identical across different dynamic inputs', () => {
    const a = buildCachedContent('STATIC PROMPT', 'first');
    const b = buildCachedContent('STATIC PROMPT', 'second');
    expect(JSON.stringify(a[0])).toBe(JSON.stringify(b[0]));
    expect(a[1].text).toBe('first');
    expect(b[1].text).toBe('second');
  });
});

describe('callClaude with block content', () => {
  const ORIGINAL_KEY = process.env.ANTHROPIC_API_KEY;
  beforeEach(() => { process.env.ANTHROPIC_API_KEY = 'test-key'; vi.stubEnv('CLAUDE_SPEED', 'fast'); });
  afterEach(() => { process.env.ANTHROPIC_API_KEY = ORIGINAL_KEY; vi.unstubAllEnvs(); vi.restoreAllMocks(); });

  it('sends an array of content blocks through unchanged as the user message', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okWithText('ok'));
    const content = buildCachedContent('STATIC', 'dynamic');
    await callClaude({ maxTokens: 16, content }, { fetchImpl, ...fast });
    const body = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(body.messages).toEqual([{ role: 'user', content }]);
  });
});

// Decision 010: Opus 5.5 always thinks, so effort is set explicitly (the API
// default is medium), and fast mode is on unless CLAUDE_SPEED says otherwise.
// Fast mode is an optimization: when it's refused, the scan runs at standard
// speed instead of failing.
describe('claudeSpeed', () => {
  it('reads the environment it is given, not the shell (PR #56 review)', () => {
    expect(claudeSpeed({})).toBe('fast');
    expect(claudeSpeed({ CLAUDE_SPEED: 'standard' })).toBe('standard');
  });

  it.each([
    [undefined, 'fast'],
    ['fast', 'fast'],
    [' FAST ', 'fast'],
    ['standard', 'standard'],
    ['Standard', 'standard'],
    // Anything else is a typo: read it as the cheaper speed, never as fast.
    // A set-but-empty value too (PR #56 review, Sol): only unset means fast.
    ['', 'standard'],
    ['   ', 'standard'],
    ['off', 'standard'],
    ['turbo', 'standard'],
    ['true', 'standard'],
  ])('reads CLAUDE_SPEED=%j as %s', (raw, expected) => {
    expect(normalizeClaudeSpeed(raw)).toBe(expected);
  });
});

describe('callClaude on Opus 5.5 (decision 010)', () => {
  beforeEach(() => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    vi.stubEnv('OPENROUTER_API_KEY', '');
    vi.stubEnv('CLAUDE_SPEED', 'fast');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const bodyOf = (fetchImpl, i) => JSON.parse(fetchImpl.mock.calls[i][1].body);
  const okWithSpeed = (text, speed) =>
    makeResponse({ ok: true, status: 200, json: { content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { speed } } });
  const failing = (status, text = '') => makeResponse({ ok: false, status, text });
  // An API error body: the shape the Messages API answers a 4xx with.
  const apiError = (message) => JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message } });
  // The API's real rejection of `speed` on a model without fast mode: `speed:
  // fast` sent to Opus 4.8, captured 2026-12-06 (request id dropped).
  const REAL_SPEED_REJECTION = apiError(
    "'claude-opus-4-8' does not support the `speed` parameter. This feature is only available on supported models."
  );

  it('pins Opus 5.5 at low effort', () => {
    expect(CLAUDE_MODEL).toBe('claude-opus-5-5');
    expect(CLAUDE_EFFORT).toBe('low');
  });

  it('asks for low effort and fast mode by default', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okWithSpeed('ok', 'fast'));
    await callClaude({ maxTokens: 4096, content: 'hi' }, { fetchImpl, ...fast });
    expect(bodyOf(fetchImpl, 0)).toMatchObject({
      model: CLAUDE_MODEL,
      max_tokens: 4096,
      output_config: { effort: 'low' },
      speed: 'fast',
    });
  });

  it('leaves fast mode out at CLAUDE_SPEED=standard, keeping low effort', async () => {
    vi.stubEnv('CLAUDE_SPEED', 'standard');
    const fetchImpl = vi.fn().mockResolvedValue(okWithSpeed('ok', 'standard'));
    await callClaude({ maxTokens: 4096, content: 'hi' }, { fetchImpl, ...fast });
    const body = bodyOf(fetchImpl, 0);
    expect(body.output_config).toEqual({ effort: 'low' });
    expect('speed' in body).toBe(false);
  });

  it('returns the speed that answered, from usage', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(okWithSpeed('ok', 'fast'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'ok', via: 'anthropic', speed: 'fast' });
  });

  it('retries at standard speed when fast mode is rate limited (429)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(429, 'rate_limit_error'))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'ok', via: 'anthropic', speed: 'standard' });
    expect(bodyOf(fetchImpl, 0).speed).toBe('fast');
    expect('speed' in bodyOf(fetchImpl, 1)).toBe(false);
    expect(bodyOf(fetchImpl, 1).output_config).toEqual({ effort: 'low' });
    expect(warnSpy).toHaveBeenCalledWith('Claude fast mode refused; retrying at standard speed', expect.objectContaining({ status: 429 }));
  });

  it('retries once at standard speed when a fast request is a bad request (fast mode withdrawn)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(400, 'invalid_request_error: speed is not supported'))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.text).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect('speed' in bodyOf(fetchImpl, 1)).toBe(false);
  });

  it('retries at standard speed when fast mode is forbidden (403), before any fallback', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(403, 'permission_error'))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'ok', via: 'anthropic', speed: 'standard' });
    expect('speed' in bodyOf(fetchImpl, 1)).toBe(false);
  });

  it('does not retry a 401 (a bad key) at standard speed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(failing(401, 'invalid x-api-key'));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'auth', status: 401 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('surfaces a bad request that fails at standard speed too, without a third call', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn().mockResolvedValue(failing(400, 'invalid_request_error'));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'bad_request' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  // PR #56 review, round 1: the standard request used to wait for a next
  // attempt, which the attempt cap or the deadline could rule out, losing the
  // scan to a fast-only 400. It now goes out at once, inside the same attempt.
  it('sends the standard request even when fast mode is refused on the last attempt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(503))
      .mockResolvedValueOnce(failing(503))
      .mockResolvedValueOnce(failing(400, 'invalid_request_error: speed is not supported'))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'ok', via: 'anthropic', speed: 'standard' });
    expect([0, 1, 2].map((i) => bodyOf(fetchImpl, i).speed)).toEqual(['fast', 'fast', 'fast']);
    expect('speed' in bodyOf(fetchImpl, 3)).toBe(false);
  });

  it('sends the standard request even when the retry deadline has passed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(400, 'invalid_request_error: speed is not supported'))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast, retryDeadlineMs: 0 });
    expect(result.text).toBe('ok');
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('only logs a standard retry that it sends', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(429))
      .mockResolvedValueOnce(okWithSpeed('ok', 'standard'));
    await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast, maxRetries: 0 });
    const retries = warnSpy.mock.calls.filter(([m]) => m === 'Claude fast mode refused; retrying at standard speed');
    expect(retries).toHaveLength(1);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries a standard-speed 429 as an overload, then surfaces it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn().mockResolvedValue(failing(429));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'overloaded', status: 429 });
    // fast + standard at once, then two more standard attempts (the retry cap).
    expect(fetchImpl).toHaveBeenCalledTimes(4);
    expect([1, 2, 3].every((i) => !('speed' in bodyOf(fetchImpl, i)))).toBe(true);
  });

  // PR #56 review, round 2: the resend gets what's left of the attempt's budget,
  // not a fresh 25 s, so the documented 70 s worst case still holds. A fake
  // clock drives every timing below; `budgets` records each request's timeout.
  function fakeTime() {
    let now = 0;
    const budgets = [];
    return {
      now: () => now,
      advance: (ms) => { now += ms; },
      budgets,
      timeoutSignal: (ms) => { budgets.push(ms); return new AbortController().signal; },
      sleepImpl: async () => { now += 400; },
    };
  }
  const isOpenRouter = (url) => String(url).includes('openrouter');

  it('keeps the reviewer\'s slow-429 sequence inside the 70 s worst case', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    const t = fakeTime();
    const direct = [[19_500, 503], [24_900, 429]];
    const fetchImpl = vi.fn(async (url) => {
      if (isOpenRouter(url)) { t.advance(24_900); return okWithText('via bedrock'); }
      const [ms, status] = direct.shift();
      t.advance(ms);
      return failing(status);
    });
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    });
    expect(result.via).toBe('openrouter');
    // The 429 left 0.1 s of its attempt: no standard resend, straight to the fallback.
    expect(fetchImpl.mock.calls.map(([u]) => isOpenRouter(u))).toEqual([false, false, true]);
    expect(t.now()).toBeLessThanOrEqual(70_000);
  });

  it('gives the standard resend only what is left of the attempt', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    const t = fakeTime();
    const fetchImpl = vi.fn(async (url, init) => {
      if (isOpenRouter(url)) { t.advance(20_000); return okWithText('via bedrock'); }
      const fastReq = JSON.parse(init.body).speed === 'fast';
      t.advance(fastReq ? 10_000 : 15_000);
      return fastReq ? failing(400, REAL_SPEED_REJECTION) : failing(503);
    });
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    });
    expect(result.via).toBe('openrouter');
    // fast: the full 25 s; the standard resend: the 15 s left; the fallback: its own 25 s.
    expect(t.budgets).toEqual([25_000, 15_000, 25_000]);
    expect(t.now()).toBeLessThanOrEqual(70_000);
  });

  // PR #56 review, round 3: with no time to confirm at standard speed, only a
  // 400 that names fast mode may count as transient. Everything else keeps
  // its own kind, so a malformed request never reaches the fallback.
  it.each([
    // Positive: the API's real rejection, and wordings in the same family.
    ['the real rejection of `speed`', 400, REAL_SPEED_REJECTION, ['direct', 'openrouter'], null],
    ['a 400 naming fast mode', 400, apiError('Fast mode is not available for this model.'), ['direct', 'openrouter'], null],
    ['a speed rejection past the 300-character log cut', 400, apiError(`${'x'.repeat(320)} The requested speed is not supported.`), ['direct', 'openrouter'], null],
    ['a plain-text body', 400, 'speed is not supported', ['direct', 'openrouter'], null],
    // Negative (PR #56 review, rounds 3–4): our own request, never the fallback.
    ['an unrelated 400', 400, apiError('messages: field required'), ['direct'], 'bad_request'],
    ['a 400 about the fast model', 400, apiError('max_tokens: exceeds the output limit of the fast model'), ['direct'], 'bad_request'],
    ['a 400 validating the speed value', 400, apiError("speed: Input should be 'standard' or 'fast'"), ['direct'], 'bad_request'],
    // Sol: both signals present, but the refusal isn't about fast mode.
    ['an unrelated refusal that mentions speed', 400, apiError('messages: unsupported content block type. Request diagnostics: speed=fast.'), ['direct'], 'bad_request'],
    ['an unrelated refusal that mentions fast mode', 400, apiError('tools: this tool type is not supported. Note: fast mode was requested.'), ['direct'], 'bad_request'],
    // Sol: a JSON body without a string error.message isn't searched as text.
    ['JSON with the words in another field', 400, JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', note: 'speed is not supported' } }), ['direct'], 'bad_request'],
    ['a 403', 403, 'permission_error: access to this model is denied', ['direct', 'openrouter'], null],
  ])('late fast refusal with a fallback configured: %s', async (_label, status, detail, route, thrownKind) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    const t = fakeTime();
    const fetchImpl = vi.fn(async (url) => {
      if (isOpenRouter(url)) return okWithText('via bedrock');
      t.advance(22_000);
      return failing(status, detail);
    });
    const call = callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    });
    if (thrownKind) {
      const err = await call.catch((e) => e);
      expect(err).toMatchObject({ name: 'ClaudeError', kind: thrownKind });
      // What the client sees: the non-retryable response, not "busy, try again".
      expect(claudeErrorResponse(err).body.retryable).toBe(false);
    } else {
      expect((await call).via).toBe('openrouter');
    }
    expect(fetchImpl.mock.calls.map(([u]) => (isOpenRouter(u) ? 'openrouter' : 'direct'))).toEqual(route);
  });

  // PR #56 review, Sol: the handlers log the whole error, so the error may
  // carry the provider's text only as the 300-character detail, never in full.
  it('keeps provider text past the 300-character cut off the thrown error', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const SENTINEL = 'SENTINEL-PAST-THE-LOG-CUT';
    const body = apiError(`${'x'.repeat(350)} ${SENTINEL} speed is not supported`);
    const fetchImpl = vi.fn().mockResolvedValue(failing(400, body));
    const err = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ClaudeError', kind: 'bad_request' });
    expect(inspect(err, { depth: 5 })).not.toContain(SENTINEL);
    expect(JSON.stringify(err)).not.toContain(SENTINEL);
    expect(Object.keys(err)).not.toContain('upstreamMessage');
  });

  it('keeps a late fast 403 as auth when no fallback is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = fakeTime();
    const fetchImpl = vi.fn(async () => { t.advance(22_000); return failing(403, 'permission_error'); });
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    })).rejects.toMatchObject({ kind: 'auth', status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('treats a late fast 400 as transient, never as an unconfirmed bad request', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = fakeTime();
    const fetchImpl = vi.fn(async () => { t.advance(22_000); return failing(400, REAL_SPEED_REJECTION); });
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, maxRetries: 0, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    })).rejects.toMatchObject({ kind: 'overloaded', status: 400 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('answers a late fast 400 with the next attempt, at standard speed', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const t = fakeTime();
    const fetchImpl = vi.fn()
      .mockImplementationOnce(async () => { t.advance(22_000); return failing(400, REAL_SPEED_REJECTION); })
      .mockImplementationOnce(async () => { t.advance(2_000); return okWithSpeed('ok', 'standard'); });
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, {
      fetchImpl, baseDelayMs: 0, sleepImpl: t.sleepImpl, nowImpl: t.now, timeoutSignal: t.timeoutSignal,
    });
    expect(result).toEqual({ text: 'ok', via: 'anthropic', speed: 'standard' });
    expect('speed' in bodyOf(fetchImpl, 1)).toBe(false);
  });

  it('falls back to OpenRouter when standard speed is forbidden too (403 is auth)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    const fetchImpl = vi.fn(async (url) => (String(url).includes('openrouter')
      ? okWithText('via bedrock')
      : failing(403, 'permission_error')));
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result).toEqual({ text: 'via bedrock', via: 'openrouter' });
    expect(fetchImpl.mock.calls.map(([u]) => String(u).includes('openrouter'))).toEqual([false, false, true]);
  });

  it('falls back to OpenRouter after a fast 429 and standard-speed overloads', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.stubEnv('OPENROUTER_API_KEY', 'or-key');
    let direct = 0;
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('openrouter')) return okWithText('via bedrock');
      direct += 1;
      return direct === 1 ? failing(429) : failing(503);
    });
    const result = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(result.via).toBe('openrouter');
  });

  it('surfaces auth when standard speed is forbidden too and no fallback is set', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchImpl = vi.fn().mockResolvedValue(failing(403, 'permission_error'));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'auth', status: 403 });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('does not retry a standard-speed bad request', async () => {
    vi.stubEnv('CLAUDE_SPEED', 'standard');
    const fetchImpl = vi.fn().mockResolvedValue(failing(400, 'invalid_request_error'));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'bad_request' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not retry a spend limit at standard speed', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(failing(400, 'You have reached your specified API usage limits.'));
    await expect(callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }))
      .rejects.toMatchObject({ kind: 'credit' });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('keeps fast mode on an overload (529), which is not about fast mode', async () => {
    const fetchImpl = vi.fn()
      .mockResolvedValueOnce(failing(529))
      .mockResolvedValueOnce(okWithSpeed('ok', 'fast'));
    await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast });
    expect(bodyOf(fetchImpl, 1).speed).toBe('fast');
  });

  it('treats a safety refusal as no answer, naming its category', async () => {
    const fetchImpl = vi.fn().mockResolvedValue(makeResponse({
      ok: true,
      status: 200,
      json: {
        content: [{ type: 'text', text: '{"verdict": "sa' }],
        stop_reason: 'refusal',
        stop_details: { type: 'refusal', category: 'bio', explanation: null },
      },
    }));
    const err = await callClaude({ maxTokens: 16, content: 'hi' }, { fetchImpl, ...fast }).catch((e) => e);
    expect(err).toMatchObject({ name: 'ClaudeError', kind: 'empty' });
    expect(err.detail).toMatch(/refusal.*bio/);
  });
});
