import { getCohortState, setCohortState, getLifetimeScanCount, CohortState } from './storage';
import { randomUuidV4 } from './uuid';

/**
 * Return visits (plans/return-visits-2026-12-23.md). Two values ride on each
 * scan request so the server can count a week's active installs and how many
 * of a week's new installs come back:
 *
 *   X-Week-Id     a random v4 UUID, replaced every Monday (UTC)
 *   X-First-Week  the Monday of the week this install first scanned, or
 *                 `before` if it already had scans when this shipped
 *
 * Deliberately NOT an install id: the token changes weekly, so no one can
 * follow an install from one week to the next (the privacy policy's "No
 * device IDs" stands). Nothing here is derived from the device or a scan.
 * Never add a longer-lived identifier without amending the policy first.
 */

/** Monday (UTC) of the week containing `now`, as YYYY-MM-DD. */
export function weekStart(now: number = Date.now()): string {
  const d = new Date(now);
  const sinceMonday = (d.getUTCDay() + 6) % 7;
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - sinceMonday))
    .toISOString()
    .slice(0, 10);
}

// AsyncStorage answers in a few ms; this is only a ceiling for a stuck read.
export const STORAGE_WAIT_MS = 500;

let cached: CohortState | null = null;
let pending: Promise<Record<string, string>> | null = null;

const toHeaders = (s: CohortState): Record<string, string> => ({
  'X-Week-Id': s.weekId,
  'X-First-Week': s.firstWeek,
});

async function resolve(now: number): Promise<Record<string, string>> {
  const week = weekStart(now);
  if (cached?.weekOf === week) return toHeaders(cached);

  const stored = cached ?? (await getCohortState());
  // First scan attempt with this feature. An install that has already counted
  // a scan predates it: its real first week is unknown, so it says `before`
  // rather than posing as new in the week it updated.
  const firstWeek = stored?.firstWeek ?? ((await getLifetimeScanCount()) > 0 ? 'before' : week);
  const next: CohortState =
    stored?.weekOf === week ? stored : { firstWeek, weekId: randomUuidV4(), weekOf: week };
  // Persist before use: a token that was sent but not saved would be minted
  // again on the next launch and count this install twice in one week.
  if (next !== stored) await setCohortState(next);
  cached = next;
  return toHeaders(next);
}

/**
 * The two headers for a scan request, minting or rotating as needed. Called
 * only when a scan is about to go out, so the first-scan week is set by the
 * first attempt, not the first launch. Never throws: on any storage failure
 * the headers are omitted and the scan goes ahead without them.
 */
export function cohortHeaders(now: number = Date.now()): Promise<Record<string, string>> {
  const week = weekStart(now);
  if (!pending) {
    pending = resolve(now)
      .catch(() => ({}))
      .finally(() => {
        pending = null;
      });
  }
  // Storage that hangs must not hold a scan: after STORAGE_WAIT_MS the request
  // goes without the headers (the server then records neither value).
  let timer: ReturnType<typeof setTimeout>;
  const giveUp = new Promise<Record<string, string>>((done) => {
    timer = setTimeout(() => done({}), STORAGE_WAIT_MS);
  });
  // A lookup already in flight may belong to another week (a scan either side
  // of Monday 00:00 UTC). Never hand this caller that week's token: it goes
  // without headers, and the next attempt rotates.
  const mine = pending.then(() => (cached?.weekOf === week ? toHeaders(cached) : {}));
  return Promise.race([mine, giveUp]).finally(() => clearTimeout(timer));
}

/**
 * This week's headers from memory, for the fire-and-forget failure beacon
 * (which can't await). Empty before the first attempt of this launch, and
 * empty when the cached token is from an earlier week (a rotation that
 * failed): last week's token is never sent this week.
 */
export function lastCohortHeaders(now: number = Date.now()): Record<string, string> {
  return cached?.weekOf === weekStart(now) ? toHeaders(cached) : {};
}

/** Test-only: forget the in-memory copy. */
export function _resetCohortCache(): void {
  cached = null;
  pending = null;
}
