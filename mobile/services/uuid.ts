/**
 * Random v4 UUID. Prefers the platform generator when the runtime has one;
 * otherwise a Math.random v4 — these are labels (a recovery flow, a weekly
 * return-visit token), not secrets, and the server only checks the v4 shape.
 */
export function randomUuidV4(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof c?.randomUUID === 'function') {
    try {
      return c.randomUUID().toLowerCase();
    } catch {
      // fall through to the manual generator
    }
  }
  const hex = '0123456789abcdef';
  let out = '';
  for (let i = 0; i < 36; i++) {
    if (i === 8 || i === 13 || i === 18 || i === 23) out += '-';
    else if (i === 14) out += '4';
    else if (i === 19) out += hex[8 + Math.floor(Math.random() * 4)];
    else out += hex[Math.floor(Math.random() * 16)];
  }
  return out;
}
