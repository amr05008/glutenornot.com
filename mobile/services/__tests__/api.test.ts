jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(),
}));

// Constants.expoConfig is null under jest (there is no manifest to read), so
// stub it — otherwise every header assertion below compares undefined to
// undefined and passes without testing anything.
const APP_VERSION = '9.9.9';
jest.mock('expo-constants', () => ({
  __esModule: true,
  default: { expoConfig: { version: '9.9.9' } },
}));

import * as Network from 'expo-network';
import { analyzeImage, lookupBarcode, sendFailureBeacon, sendReviewBeacon, APIError, ScanProgress } from '../api';
import { isRetakeReason, RETAKE_REASONS } from '../../constants/verdicts';

const mockedGetNetworkState = Network.getNetworkStateAsync as jest.Mock;

// ---------------------------------------------------------------------------
// XMLHttpRequest stand-in. analyzeImage sends the photo over XHR rather than
// fetch because only XHR can see the request body going out — on weak signal
// the upload is the leg that takes 10–45 s, and the UI has to say so
// (plans/weak-signal-upload-2026-08-28.md). Scriptable per test via `xhrScript`.
// Everything fires asynchronously, as in the real thing: handlers are attached
// after send() returns. Event ORDER follows RN 0.81's XMLHttpRequest.js: on
// abort and on a network error, readystatechange(4) is dispatched BEFORE the
// abort/error event — an implementation that treats "readyState advanced" as
// "upload done" would report a phantom "reading" on every cancel.
// ---------------------------------------------------------------------------
type UploadEvent = [loaded: number, total: number];
type XhrScript =
  | { kind: 'respond'; status: number; body?: unknown; uploadEvents?: UploadEvent[] }
  | { kind: 'networkError' }
  | { kind: 'timeout' } // RN dispatches `timeout` (not `error`) on kCFURLErrorTimedOut
  | { kind: 'hang'; uploadEvents?: UploadEvent[] };

let xhrScript: XhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' } };

type ProgressHandler = (e: { lengthComputable: boolean; loaded: number; total: number }) => void;

class MockXHR {
  static instances: MockXHR[] = [];
  method = '';
  url = '';
  headers: Record<string, string> = {};
  body: string | undefined;
  status = 0;
  responseText = '';
  readyState = 0;
  onload: null | (() => void) = null;
  onerror: null | (() => void) = null;
  onabort: null | (() => void) = null;
  ontimeout: null | (() => void) = null;
  onreadystatechange: null | (() => void) = null;
  upload: { onprogress: null | ProgressHandler } = { onprogress: null };
  private settled = false;

  constructor() {
    MockXHR.instances.push(this);
  }

  get isSettled() {
    return this.settled;
  }

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
    this.readyState = 1;
  }

  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }

  send(body?: string) {
    this.body = body;
    const script = xhrScript;
    Promise.resolve().then(() => {
      if (this.settled) return;
      const events = 'uploadEvents' in script ? script.uploadEvents || [] : [];
      for (const [loaded, total] of events) {
        this.upload.onprogress?.({ lengthComputable: true, loaded, total });
      }
      if (script.kind === 'hang' || this.settled) return;
      if (script.kind === 'networkError' || script.kind === 'timeout') {
        this.settled = true;
        this.readyState = 4; // RN: DONE is dispatched before the error/timeout event
        this.onreadystatechange?.();
        if (script.kind === 'timeout') this.ontimeout?.();
        else this.onerror?.();
        return;
      }
      this.readyState = 2;
      this.onreadystatechange?.();
      this.status = script.status;
      this.responseText = script.body === undefined ? '' : JSON.stringify(script.body);
      this.readyState = 4;
      this.onreadystatechange?.();
      this.settled = true;
      this.onload?.();
    });
  }

  abort() {
    if (this.settled) return;
    this.settled = true;
    this.readyState = 4; // RN: DONE is dispatched before the abort event
    this.onreadystatechange?.();
    this.onabort?.();
  }
}

function lastXhr(): MockXHR {
  return MockXHR.instances[MockXHR.instances.length - 1];
}

// Let the XHR mock's microtask run so a pending request is "on the wire".
async function flush() {
  await new Promise((resolve) => setImmediate(resolve));
}

// The beacon and the barcode lookup still go through fetch. Discriminate by
// URL: /api/track succeeds (or fails, per `beaconError`); /api/barcode behaves
// per `barcode`.
function mockFetch({
  barcode = Promise.resolve({ ok: true, json: async () => ({ verdict: 'safe' }) }) as Promise<unknown>,
  beaconError,
}: { barcode?: Promise<unknown>; beaconError?: Error } = {}) {
  const fetchMock = jest.fn().mockImplementation((url: string) => {
    if (String(url).includes('/api/track')) {
      return beaconError ? Promise.reject(beaconError) : Promise.resolve({ ok: true, status: 204 });
    }
    return barcode;
  });
  (global as any).fetch = fetchMock;
  return fetchMock;
}

function beaconCalls(fetchMock: jest.Mock) {
  return fetchMock.mock.calls.filter(([url]) => String(url).includes('/api/track'));
}

function beaconBody(fetchMock: jest.Mock, index = 0) {
  return JSON.parse(beaconCalls(fetchMock)[index][1].body);
}

beforeEach(() => {
  mockedGetNetworkState.mockReset();
  mockedGetNetworkState.mockResolvedValue({ isConnected: true, isInternetReachable: true });
  (global as any).fetch = undefined;
  (global as any).XMLHttpRequest = MockXHR;
  MockXHR.instances = [];
  xhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' } };
});

describe('pre-flight connectivity guard', () => {
  it('analyzeImage fails fast with a network error when offline — never hits the network', async () => {
    mockedGetNetworkState.mockResolvedValue({ isConnected: false, isInternetReachable: false });
    const fetchMock = mockFetch();

    await expect(analyzeImage('base64data')).rejects.toMatchObject({
      name: 'APIError',
      type: 'network',
    });
    expect(MockXHR.instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled(); // no beacon either — nothing was sent
  });

  it('lookupBarcode fails fast with a network error when offline — never hits the network', async () => {
    mockedGetNetworkState.mockResolvedValue({ isConnected: false, isInternetReachable: false });
    const fetchMock = mockFetch();

    await expect(lookupBarcode('012345678905')).rejects.toBeInstanceOf(APIError);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('proceeds to the request when connected', async () => {
    await expect(analyzeImage('base64data')).resolves.toEqual({ verdict: 'safe' });
    expect(MockXHR.instances).toHaveLength(1);
  });

  it('does not block when reachability is unknown (isInternetReachable null)', async () => {
    mockedGetNetworkState.mockResolvedValue({ isConnected: true, isInternetReachable: null });

    await expect(analyzeImage('base64data')).resolves.toBeDefined();
    expect(MockXHR.instances).toHaveLength(1);
  });

  it('never lets a failing connectivity probe block a scan — falls through to the request', async () => {
    mockedGetNetworkState.mockRejectedValue(new Error('probe unavailable'));

    await expect(analyzeImage('base64data')).resolves.toBeDefined();
    expect(MockXHR.instances).toHaveLength(1);
  });
});

describe('analyzeImage request', () => {
  it('POSTs the image as JSON with the client headers', async () => {
    await analyzeImage('base64data');

    const xhr = lastXhr();
    expect(xhr.method).toBe('POST');
    expect(xhr.url).toContain('/api/analyze');
    expect(JSON.parse(xhr.body!)).toEqual({ image: 'base64data' });
    expect(xhr.headers['Content-Type']).toBe('application/json');
    // Without X-Client the server buckets platform as "unknown" and the
    // per-platform dashboards silently miscount; without the version a
    // release is unattributable (analytics is server-side).
    expect(xhr.headers['X-Client']).toBe('ios');
    expect(xhr.headers['X-Client-Version']).toBe(APP_VERSION);
  });

  it('sends retake_after in the body only when given (decision 009)', async () => {
    await analyzeImage('base64data', undefined, undefined, 'no_heading');
    expect(JSON.parse(lastXhr().body!)).toEqual({ image: 'base64data', retake_after: 'no_heading' });
    await analyzeImage('base64data');
    expect(JSON.parse(lastXhr().body!)).toEqual({ image: 'base64data' });
  });

  it('maps 429 to rate_limit with retryAfter', async () => {
    xhrScript = { kind: 'respond', status: 429, body: { message: 'Slow down', retryAfter: '3h' } };
    await expect(analyzeImage('base64data')).rejects.toMatchObject({
      type: 'rate_limit',
      message: 'Slow down',
      retryAfter: '3h',
    });
  });

  it('maps a 400 OCR_FAILED to ocr_failed', async () => {
    xhrScript = { kind: 'respond', status: 400, body: { code: 'OCR_FAILED', message: 'Blurry' } };
    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'ocr_failed', message: 'Blurry' });
  });

  it('maps any other non-2xx to server_error, even with an unparseable body', async () => {
    xhrScript = { kind: 'respond', status: 503 };
    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'server_error' });
  });
});

describe('analyzeImage upload progress', () => {
  it('reports upload percentage, then "reading" once the body is fully sent', async () => {
    xhrScript = {
      kind: 'respond',
      status: 200,
      body: { verdict: 'safe' },
      uploadEvents: [
        [100, 1000],
        [400, 1000],
        [1000, 1000],
      ],
    };
    const seen: ScanProgress[] = [];

    await analyzeImage('base64data', undefined, (p) => seen.push(p));

    expect(seen).toEqual([
      { phase: 'uploading', pct: 10 },
      { phase: 'uploading', pct: 40 },
      { phase: 'reading' },
    ]);
  });

  it('never shows 100% while still uploading — the last byte is what flips the phase', async () => {
    xhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' }, uploadEvents: [[999, 1000]] };
    const seen: ScanProgress[] = [];

    await analyzeImage('base64data', undefined, (p) => seen.push(p));

    expect(seen).toEqual([{ phase: 'uploading', pct: 99 }, { phase: 'reading' }]);
  });

  it('does not report "reading" when the request dies mid-upload (RN advances readyState before the error)', async () => {
    xhrScript = { kind: 'networkError' };
    // networkError has no uploadEvents field, so script a partial upload by hand:
    const seen: ScanProgress[] = [];
    (xhrScript as any).uploadEvents = [[300, 1000]];

    await expect(analyzeImage('base64data', undefined, (p) => seen.push(p))).rejects.toMatchObject({ type: 'network' });

    expect(seen).toEqual([{ phase: 'uploading', pct: 30 }]);
  });

  it('reports "reading" exactly once even when the response arrives without a final upload event', async () => {
    // Headers arriving (readyState 2) also mean the upload is done — but a
    // second "reading" after a 100% progress event would flicker the UI.
    xhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' }, uploadEvents: [[500, 1000]] };
    const seen: ScanProgress[] = [];

    await analyzeImage('base64data', undefined, (p) => seen.push(p));

    expect(seen).toEqual([{ phase: 'uploading', pct: 50 }, { phase: 'reading' }]);
  });

  it('never lets a throwing progress callback break the scan', async () => {
    xhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' }, uploadEvents: [[1, 2]] };

    await expect(
      analyzeImage('base64data', undefined, () => {
        throw new Error('UI exploded');
      })
    ).resolves.toEqual({ verdict: 'safe' });
  });
});

describe('failure beacon (timeout/network/cancelled → POST /api/track)', () => {
  it('fires an ocr/timeout beacon with the elapsed time when the analyze request times out', async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = mockFetch();
      xhrScript = { kind: 'hang' };

      const pending = analyzeImage('base64data');
      const rejection = expect(pending).rejects.toMatchObject({ type: 'timeout' });
      await jest.advanceTimersByTimeAsync(60000);
      await rejection;

      expect(lastXhr().isSettled).toBe(true); // the request was aborted, not left dangling
      const beacons = beaconCalls(fetchMock);
      expect(beacons).toHaveLength(1);
      expect(beaconBody(fetchMock)).toEqual({ method: 'ocr', reason: 'timeout', elapsed_ms: 60000 });
      expect(beacons[0][1].headers['X-Client']).toBe('ios');
      expect(beacons[0][1].headers['X-Client-Version']).toBe(APP_VERSION);
    } finally {
      jest.useRealTimers();
    }
  });

  it('carries retake_after on the ocr/timeout beacon of a retake attempt (decision 009)', async () => {
    jest.useFakeTimers();
    try {
      const fetchMock = mockFetch();
      xhrScript = { kind: 'hang' };

      const pending = analyzeImage('base64data', undefined, undefined, 'no_end');
      const rejection = expect(pending).rejects.toMatchObject({ type: 'timeout' });
      await jest.advanceTimersByTimeAsync(60000);
      await rejection;

      expect(beaconCalls(fetchMock)).toHaveLength(1);
      expect(beaconBody(fetchMock)).toEqual({ method: 'ocr', reason: 'timeout', elapsed_ms: 60000, retake_after: 'no_end' });
    } finally {
      jest.useRealTimers();
    }
  });

  it('carries retake_after on the ocr/network beacon of a retake attempt (decision 009)', async () => {
    const fetchMock = mockFetch();
    xhrScript = { kind: 'networkError' };

    await expect(analyzeImage('base64data', undefined, undefined, 'no_end')).rejects.toMatchObject({ type: 'network' });

    expect(beaconCalls(fetchMock)).toHaveLength(1);
    expect(beaconBody(fetchMock)).toMatchObject({ method: 'ocr', reason: 'network', elapsed_ms: expect.any(Number), retake_after: 'no_end' });
  });

  it('sends the app version on the barcode request so releases are attributable', async () => {
    const fetchMock = mockFetch({ barcode: Promise.reject(new Error('Network request failed')) });
    await expect(lookupBarcode('012345678905')).rejects.toBeDefined();

    const call = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/barcode'));
    expect(call[1].headers['X-Client-Version']).toBe(APP_VERSION);
    expect(call[1].headers['X-Client']).toBe('ios');
  });

  it('fires an ocr/network beacon when the analyze request hits a network error', async () => {
    const fetchMock = mockFetch();
    xhrScript = { kind: 'networkError' };

    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'network' });

    expect(beaconCalls(fetchMock)).toHaveLength(1);
    expect(beaconBody(fetchMock)).toMatchObject({ method: 'ocr', reason: 'network', elapsed_ms: expect.any(Number) });
  });

  it('treats an OS-level timeout (RN dispatches `timeout`, not `error`) as a network failure — never a hang', async () => {
    // Unhandled, the XHR promise never settles: the user sits on the spinner
    // until they tap Cancel, which would then beacon `cancelled` for what was
    // a dead connection.
    const fetchMock = mockFetch();
    xhrScript = { kind: 'timeout' };

    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'network' });

    expect(beaconCalls(fetchMock)).toHaveLength(1);
    expect(beaconBody(fetchMock)).toMatchObject({ method: 'ocr', reason: 'network' });
  });

  it('fires a barcode/network beacon when the barcode lookup hits a network error', async () => {
    const fetchMock = mockFetch({ barcode: Promise.reject(new Error('Network request failed')) });

    await expect(lookupBarcode('012345678905')).rejects.toMatchObject({ type: 'network' });

    expect(beaconCalls(fetchMock)).toHaveLength(1);
    expect(beaconBody(fetchMock)).toMatchObject({ method: 'barcode', reason: 'network' });
  });

  it('does not fire a beacon for server errors — the server already records those', async () => {
    const fetchMock = mockFetch();
    xhrScript = { kind: 'respond', status: 500, body: {} };

    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'server_error' });
    expect(beaconCalls(fetchMock)).toHaveLength(0);
  });

  it('does not beacon an external abort itself — only the screen knows whether the user cancelled or the app was backgrounded', async () => {
    // The screen fires `cancelled` (user) or `interrupted` (AppState resume)
    // via sendFailureBeacon; api.ts cannot tell the two apart from the signal.
    const fetchMock = mockFetch();
    xhrScript = { kind: 'hang', uploadEvents: [[200, 1000]] };
    const controller = new AbortController();
    const seen: ScanProgress[] = [];

    const pending = analyzeImage('base64data', controller.signal, (p) => seen.push(p));
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    controller.abort();
    await rejection;

    expect(beaconCalls(fetchMock)).toHaveLength(0);
    expect(lastXhr().isSettled).toBe(true);
    // RN advances readyState to DONE before dispatching abort — that must not
    // read as "upload finished" on the screen.
    expect(seen).toEqual([{ phase: 'uploading', pct: 20 }]);
  });

  it('does not beacon an external abort of a barcode lookup either', async () => {
    let rejectBarcode: (e: Error) => void = () => {};
    const barcode = new Promise((_, reject) => {
      rejectBarcode = reject;
    });
    const fetchMock = mockFetch({ barcode });
    const controller = new AbortController();

    const pending = lookupBarcode('012345678905', controller.signal);
    const rejection = expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    await flush();
    controller.abort();
    const e = new Error('Aborted');
    e.name = 'AbortError';
    rejectBarcode(e);
    await rejection;

    expect(beaconCalls(fetchMock)).toHaveLength(0);
  });

  it('honors a signal that was aborted during the pre-flight probe — nothing is sent, nothing is beaconed', async () => {
    // The probe is async; a cancel that lands inside it used to be ignored and
    // the request went out anyway (then the screen navigated to a result the
    // user had cancelled).
    const fetchMock = mockFetch();
    const controller = new AbortController();
    mockedGetNetworkState.mockImplementation(async () => {
      controller.abort();
      return { isConnected: true, isInternetReachable: true };
    });

    await expect(analyzeImage('base64data', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(lookupBarcode('012345678905', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });

    expect(MockXHR.instances).toHaveLength(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a failing beacon never changes the error surfaced to the user', async () => {
    const fetchMock = mockFetch({ beaconError: new Error('beacon also failed') });
    xhrScript = { kind: 'networkError' };

    await expect(analyzeImage('base64data')).rejects.toMatchObject({
      name: 'APIError',
      type: 'network',
    });
    expect(beaconCalls(fetchMock)).toHaveLength(1);
  });

  it('a missing fetch implementation cannot break a scan either', async () => {
    (global as any).fetch = undefined;
    xhrScript = { kind: 'networkError' };

    await expect(analyzeImage('base64data')).rejects.toMatchObject({ type: 'network' });
  });
});

describe('sendFailureBeacon (used by the screen for cancelled / interrupted)', () => {
  it('sends method, reason and a rounded elapsed_ms with the client headers', () => {
    const fetchMock = mockFetch();

    sendFailureBeacon('ocr', 'cancelled', 31449.6);

    expect(beaconCalls(fetchMock)).toHaveLength(1);
    expect(beaconBody(fetchMock)).toEqual({ method: 'ocr', reason: 'cancelled', elapsed_ms: 31450 });
    expect(beaconCalls(fetchMock)[0][1].headers['X-Client']).toBe('ios');
    expect(beaconCalls(fetchMock)[0][1].headers['X-Client-Version']).toBe(APP_VERSION);
  });

  it('omits elapsed_ms when none is given — an interrupted scan has no meaningful wait', () => {
    const fetchMock = mockFetch();

    sendFailureBeacon('barcode', 'interrupted');

    expect(beaconBody(fetchMock)).toEqual({ method: 'barcode', reason: 'interrupted' });
  });

  it('carries retake_after when given and omits it otherwise', () => {
    const fetchMock = mockFetch();
    sendFailureBeacon('ocr', 'cancelled', 1200, 'too_little_text');
    expect(beaconBody(fetchMock)).toEqual({ method: 'ocr', reason: 'cancelled', elapsed_ms: 1200, retake_after: 'too_little_text' });
    sendFailureBeacon('ocr', 'interrupted');
    expect(beaconBody(fetchMock, 1)).toEqual({ method: 'ocr', reason: 'interrupted' });
  });

  it('never throws, even with no fetch at all', () => {
    (global as any).fetch = undefined;
    expect(() => sendFailureBeacon('ocr', 'cancelled', 10)).not.toThrow();
  });
});

describe('sendReviewBeacon (review ask stages, plans/review-prompt-visibility-2026-09-15.md)', () => {
  it('posts the stage to /api/review with the client headers and nothing else', () => {
    const fetchMock = mockFetch();

    sendReviewBeacon('requested');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://www.glutenornot.com/api/review');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({ stage: 'requested' });
    expect(init.headers['X-Client']).toBe('ios');
    expect(init.headers['X-Client-Version']).toBe(APP_VERSION);
  });

  it('never touches /api/track — a review ask is not a scan failure', () => {
    const fetchMock = mockFetch();
    sendReviewBeacon('store_opened');
    expect(fetchMock.mock.calls[0][0]).not.toContain('/api/track');
  });

  it('never throws, even with no fetch at all', () => {
    (global as any).fetch = undefined;
    expect(() => sendReviewBeacon('requested')).not.toThrow();
  });
});

describe('isRetakeReason (decision 009)', () => {
  it('accepts exactly the four server reasons and nothing else', () => {
    expect(RETAKE_REASONS).toEqual(['no_heading', 'no_end', 'too_little_text', 'unclear']);
    for (const r of RETAKE_REASONS) expect(isRetakeReason(r)).toBe(true);
    expect(isRetakeReason('nope')).toBe(false);
    expect(isRetakeReason('NO_HEADING')).toBe(false);
    expect(isRetakeReason(undefined)).toBe(false);
    expect(isRetakeReason(null)).toBe(false);
    expect(isRetakeReason({ reason: 'no_end' })).toBe(false);
  });
});

describe('return-visit headers (plans/return-visits-2026-12-23.md)', () => {
  const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('rides on the photo request, the barcode request and the failure beacon, as one token', async () => {
    xhrScript = { kind: 'respond', status: 200, body: { verdict: 'safe' } };
    await analyzeImage('base64data');
    const photo = lastXhr().headers;
    expect(photo['X-Week-Id']).toMatch(UUID_V4);
    expect(photo['X-First-Week']).toMatch(/^(before|\d{4}-\d{2}-\d{2})$/);

    const fetchMock = mockFetch({ barcode: Promise.reject(new Error('Network request failed')) });
    await expect(lookupBarcode('012345678905')).rejects.toBeDefined();
    const barcode = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/barcode'))[1].headers;
    expect(barcode['X-Week-Id']).toBe(photo['X-Week-Id']);
    expect(barcode['X-First-Week']).toBe(photo['X-First-Week']);

    const beacon = beaconCalls(fetchMock)[0][1].headers;
    expect(beacon['X-Week-Id']).toBe(photo['X-Week-Id']);
    expect(beacon['X-First-Week']).toBe(photo['X-First-Week']);
  });

  it('never rides on the review beacon — activity means a scan attempt', () => {
    const fetchMock = mockFetch();
    sendReviewBeacon('store_opened');
    const { headers } = fetchMock.mock.calls[0][1];
    expect(headers).not.toHaveProperty('X-Week-Id');
    expect(headers).not.toHaveProperty('X-First-Week');
  });
});
