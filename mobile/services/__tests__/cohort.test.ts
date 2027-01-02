jest.mock('@react-native-async-storage/async-storage', () =>
  require('@react-native-async-storage/async-storage/jest/async-storage-mock')
);

import AsyncStorage from '@react-native-async-storage/async-storage';
import { cohortHeaders, lastCohortHeaders, weekStart, _resetCohortCache, STORAGE_WAIT_MS } from '../cohort';
import { incrementLifetimeScanCount } from '../storage';

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
// Wednesday; its week starts Monday 2027-01-11.
const WED = Date.parse('2027-01-13T12:00:00Z');
const WEEK = 7 * 24 * 60 * 60 * 1000;

beforeEach(async () => {
  await (AsyncStorage as any).clear();
  _resetCohortCache();
  jest.restoreAllMocks();
});

describe('weekStart', () => {
  it('is the UTC Monday of the week, Sunday included', () => {
    expect(weekStart(WED)).toBe('2027-01-11');
    expect(weekStart(Date.parse('2027-01-11T00:00:00Z'))).toBe('2027-01-11');
    expect(weekStart(Date.parse('2027-01-17T23:59:59Z'))).toBe('2027-01-11');
    expect(weekStart(Date.parse('2027-01-18T00:00:00Z'))).toBe('2027-01-18');
    expect(weekStart(Date.parse('2027-01-01T08:00:00Z'))).toBe('2026-12-28');
  });
});

describe('cohortHeaders', () => {
  it('a new install mints a v4 token and takes this week as its first week', async () => {
    const h = await cohortHeaders(WED);
    expect(h['X-Week-Id']).toMatch(UUID_V4);
    expect(h['X-First-Week']).toBe('2027-01-11');
  });

  it('an install that already counted a scan says `before`', async () => {
    await incrementLifetimeScanCount();
    expect((await cohortHeaders(WED))['X-First-Week']).toBe('before');
  });

  it('keeps the same token all week, across launches', async () => {
    const first = await cohortHeaders(WED);
    _resetCohortCache(); // a relaunch
    const later = await cohortHeaders(WED + 3 * 24 * 60 * 60 * 1000);
    expect(later).toEqual(first);
  });

  it('replaces the token the next week and keeps the first week', async () => {
    const first = await cohortHeaders(WED);
    const next = await cohortHeaders(WED + WEEK);
    expect(next['X-Week-Id']).toMatch(UUID_V4);
    expect(next['X-Week-Id']).not.toBe(first['X-Week-Id']);
    expect(next['X-First-Week']).toBe('2027-01-11');
    _resetCohortCache();
    expect(await cohortHeaders(WED + WEEK)).toEqual(next);
  });

  it('a first-week install is not turned into `before` by its own scans', async () => {
    await cohortHeaders(WED);
    await incrementLifetimeScanCount();
    _resetCohortCache();
    expect((await cohortHeaders(WED + WEEK))['X-First-Week']).toBe('2027-01-11');
  });

  it('concurrent calls mint one token', async () => {
    const [a, b] = await Promise.all([cohortHeaders(WED), cohortHeaders(WED)]);
    expect(a).toEqual(b);
  });

  it('sends nothing when the token cannot be saved, and never throws', async () => {
    jest.spyOn(AsyncStorage, 'setItem').mockRejectedValueOnce(new Error('disk full'));
    expect(await cohortHeaders(WED)).toEqual({});
    expect(lastCohortHeaders()).toEqual({});
  });

  it('gives up on storage that hangs, so a scan is never held', async () => {
    jest.useFakeTimers();
    try {
      (AsyncStorage.getItem as jest.Mock).mockReturnValueOnce(new Promise(() => {}));
      const headers = cohortHeaders(WED);
      jest.advanceTimersByTime(STORAGE_WAIT_MS);
      expect(await headers).toEqual({});
    } finally {
      jest.useRealTimers();
    }
  });

  it('starts over from malformed stored state', async () => {
    await AsyncStorage.setItem('glutenornot_cohort', '{"weekId":7}');
    const h = await cohortHeaders(WED);
    expect(h['X-Week-Id']).toMatch(UUID_V4);
  });
});

describe('lastCohortHeaders', () => {
  it('is empty before the first attempt, then what that attempt sent', async () => {
    expect(lastCohortHeaders()).toEqual({});
    const h = await cohortHeaders(WED);
    expect(lastCohortHeaders()).toEqual(h);
  });
});
