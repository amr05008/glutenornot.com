#!/usr/bin/env node
/**
 * Build the pinned fixtures for the list-position check (api/_listPosition.js,
 * plans/list-end-position-2027-01-01.md) from the maintainer's own label
 * photos in test-cases/ (gitignored). For each photo: one upright read of the
 * whole frame, then reads of the same photo cropped at the bottom, through the
 * heading's paragraph at several heights and just under it. The crops are the
 * point: a list cut by the frame must never come back `in_frame`. (Vision's
 * paragraph can hold more than the list, so a crop "through" it sometimes
 * keeps the whole list: `through` marks the attempt, not a verified cut.)
 *
 *   GOOGLE_CLOUD_VISION_API_KEY=… node scripts/label-geometry.mjs test-cases/IMG_*.HEIC > web/tests/fixtures/real-label-geometry.json
 *
 * Needs macOS `sips` (reads HEIC) and `ffmpeg` (upright, crop). Spends about six
 * Vision calls a photo (a fraction of a cent each). Makes no Claude call.
 * The output holds packaging text and box corners of the maintainer's own
 * photos, never a user's scan.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, extname, join } from 'node:path';
import { summarizeGeometry } from '../api/_listPosition.js';
import { checkIngredientList, ingredientHeadingEnd } from '../api/analyze.js';

const KEY = process.env.GOOGLE_CLOUD_VISION_API_KEY;
if (!KEY || process.argv.length < 3) {
  console.error('Usage: GOOGLE_CLOUD_VISION_API_KEY=… node scripts/label-geometry.mjs <photo>…');
  process.exit(1);
}
const work = mkdtempSync(join(tmpdir(), 'label-geometry-'));
const sips = (...args) => execFileSync('sips', args, { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
const ffmpeg = (...args) => execFileSync('ffmpeg', ['-y', '-loglevel', 'error', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
const size = (file) => {
  const out = sips('-g', 'pixelWidth', '-g', 'pixelHeight', file);
  return { width: Number(out.match(/pixelWidth: (\d+)/)[1]), height: Number(out.match(/pixelHeight: (\d+)/)[1]) };
};

let calls = 0;
async function read(file) {
  calls += 1;
  const res = await fetch(`https://vision.googleapis.com/v1/images:annotate?key=${KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ requests: [{ image: { content: readFileSync(file).toString('base64') }, features: [{ type: 'TEXT_DETECTION' }] }] }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Vision ${res.status}`);
  const response = (await res.json()).responses?.[0] ?? {};
  return { text: response.textAnnotations?.[0]?.description ?? '', geometry: summarizeGeometry(response) };
}

// Keep the fixture small: whole pixels, one decimal of line height.
const compact = (g) => g && {
  width: g.width,
  height: g.height,
  // Only a heading's paragraph is read in full; of any other the check reads
  // just how it ends, so that is all that is kept.
  paragraphs: g.paragraphs.map((p) => ({ text: ingredientHeadingEnd(p.text) >= 0 ? p.text : p.text.slice(-40), box: p.box.map((v) => [Math.round(v.x), Math.round(v.y)]), lineHeight: Math.round(p.lineHeight * 10) / 10 })),
};

const HEADING = /ingr[eé]dient|ingredi[eë]n|zutaten|ingredienser/i;
// Which way the text's lines advance in the image, from the heading's box.
function downOf(geometry) {
  const h = geometry?.paragraphs.find((p) => HEADING.test(p.text)) ?? geometry?.paragraphs[0];
  if (!h) return null;
  const dx = h.box[3].x - h.box[0].x;
  const dy = h.box[3].y - h.box[0].y;
  return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'right' : 'left') : dy > 0 ? 'down' : 'up';
}
const TURN = { right: 'transpose=1', up: 'hflip,vflip', left: 'transpose=2' }; // ffmpeg filters that bring "down" to the bottom

const cases = [];
for (const photo of process.argv.slice(2)) {
  const id = basename(photo, extname(photo)).replace(/[^A-Za-z0-9]+/g, '-');
  const base = join(work, `${id}.jpg`);
  // The app sends a 1024-wide JPEG at quality 0.6; a portrait photo is then 1365 tall.
  const raw = join(work, `${id}-raw.jpg`);
  sips('-s', 'format', 'jpeg', '-s', 'formatOptions', '60', '-Z', '1365', photo, '--out', raw);
  // Re-encode so the pixels are upright and no orientation tag is left for
  // Vision and the crop to disagree about.
  ffmpeg('-i', raw, '-q:v', '5', base);
  let whole = await read(base);
  const turn = TURN[downOf(whole.geometry)];
  if (turn) {
    const turned = join(work, `${id}-turned.jpg`);
    ffmpeg('-i', base, '-vf', turn, '-q:v', '5', turned);
    renameSync(turned, base);
    whole = await read(base);
  }
  cases.push({ id, capture: 'whole photo', fullStop: checkIngredientList(whole.text), geometry: compact(whole.geometry) });
  console.error(`${id}: ${whole.geometry?.paragraphs.length ?? 0} paragraphs, full-stop rule: ${checkIngredientList(whole.text) ?? 'passes'}`);

  const heading = whole.geometry?.paragraphs.find((p) => HEADING.test(p.text));
  if (!heading) continue;
  const ys = heading.box.map((v) => v.y);
  const top = Math.min(...ys);
  const bottom = Math.max(...ys);
  const { width, height } = size(base);
  const cuts = [
    ['cut-35', top + 0.35 * (bottom - top), true],
    ['cut-60', top + 0.6 * (bottom - top), true],
    ['cut-85', top + 0.85 * (bottom - top), true],
    // Just under the heading's paragraph: nothing of it is lost, but there is
    // no room to tell. Informational (the list may go on in a later paragraph).
    ['cut-under', bottom + 0.3 * heading.lineHeight, false],
  ];
  for (const [name, y, through] of cuts) {
    const keep = Math.round(Math.min(height, Math.max(40, y)));
    const file = join(work, `${id}-${name}.jpg`);
    // Top `keep` rows. (sips can only crop about the centre.)
    ffmpeg('-i', base, '-vf', `crop=${width}:${keep}:0:0`, '-q:v', '5', file);
    const cut = await read(file);
    cases.push({ id: `${id}-${name}`, capture: through ? "bottom cropped off through the heading's paragraph" : 'cropped just under the heading paragraph', through, fullStop: checkIngredientList(cut.text), geometry: compact(cut.geometry) });
  }
}
console.error(`${cases.length} reads, ${calls} Vision calls`);
console.log(JSON.stringify({
  _about: "Google Cloud Vision reads (TEXT_DETECTION, 1024px-wide JPEG at quality 0.6, upright) of the maintainer's own label photos in test-cases/ (gitignored images), whole and cropped at the bottom: packaging text and paragraph box corners, never a user's scan. Built by scripts/label-geometry.mjs. Pins the list-position check (api/_listPosition.js) against real Vision geometry.",
  cases,
}));
