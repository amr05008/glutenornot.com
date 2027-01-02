#!/usr/bin/env node
/**
 * Collect real label reads from Open Food Facts, to see how the ingredient-list
 * gate (decision 005) does on packs nobody here can buy. Shoppers' photos and
 * the Google Cloud Vision text of each one are public on AWS, so this needs no
 * key and makes no Vision or Claude call.
 *
 *   node scripts/collect-label-ocr.mjs --prefix 005/830,006/278 [--packs 60] [--word ingr] > reads.json
 *   (behind a proxy: NODE_USE_ENV_PROXY=1 node scripts/...)
 *
 * --prefix  barcode prefixes as the bucket spells them: the first 3 digits of
 *           the 13-digit barcode, then the next 3. Canadian brands are mostly
 *           under 005/5.. to 006/9.., French ones under 300/... to 379/...
 * --packs   packs to read per prefix, in barcode order (default 60)
 * --word    keep only reads that contain this text, any case (default "ingr")
 *
 * Prints [{ source, gate, position, text }] (`position` is the shadow check of
 * api/_listPosition.js) and a tally on stderr. `source` opens the
 * photo: https://openfoodfacts-images.s3.eu-west-3.amazonaws.com/data/<source>.jpg
 * LOOK AT THE PHOTO before pinning a read: only the photo says whether the list
 * was whole. Photos and text are CC BY-SA 3.0, credit Open Food Facts.
 */
import { gunzipSync } from 'node:zlib';
import { parseArgs } from 'node:util';
import { checkIngredientList, ingredientHeadingEnd } from '../api/analyze.js';
import { summarizeGeometry, checkListEndPosition } from '../api/_listPosition.js';

const BUCKET = 'https://openfoodfacts-images.s3.eu-west-3.amazonaws.com';
const CONCURRENCY = 16;
const { values: opts } = parseArgs({
  options: { prefix: { type: 'string' }, packs: { type: 'string', default: '60' }, word: { type: 'string', default: 'ingr' } },
});
if (!opts.prefix) {
  console.error('Usage: collect-label-ocr.mjs --prefix 005/830,006/278 [--packs 60] [--word ingr]');
  process.exit(1);
}

async function get(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(40_000) });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

// Listings come in pages of 1,000 keys: read on until there are enough packs.
async function ocrKeys(prefix, maxPacks) {
  const keys = [];
  const packs = new Set();
  let after = '';
  for (;;) {
    const query = new URLSearchParams({ 'list-type': '2', prefix: `data/${prefix}/`, ...(after && { 'start-after': after }) });
    const page = (await get(`${BUCKET}/?${query}`)).toString();
    const all = [...page.matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]);
    for (const key of all) {
      const pack = key.match(/^(data\/.+)\/\d+\.json\.gz$/)?.[1];
      if (!pack) continue;
      if (!packs.has(pack) && packs.size === maxPacks) return keys;
      packs.add(pack);
      keys.push(key);
    }
    if (!page.includes('<IsTruncated>true') || all.length === 0) return keys;
    after = all.at(-1);
  }
}

const queue = (await Promise.all(opts.prefix.split(',').map((p) => ocrKeys(p.trim(), Number(opts.packs))))).flat();
const reads = [];
let failed = 0;
await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
  for (let key = queue.pop(); key; key = queue.pop()) {
    try {
      const response = JSON.parse(gunzipSync(await get(`${BUCKET}/${key}`))).responses?.[0];
      const text = response?.fullTextAnnotation?.text ?? '';
      if (!text.toLowerCase().includes(opts.word.toLowerCase())) continue;
      reads.push({ source: key.slice('data/'.length, -'.json.gz'.length), gate: checkIngredientList(text), position: checkListEndPosition(summarizeGeometry(response), ingredientHeadingEnd), text });
    } catch {
      failed += 1;
    }
  }
}));

reads.sort((a, b) => a.source.localeCompare(b.source));
const tally = Object.groupBy(reads, (r) => r.gate ?? 'passes');
const cross = Object.groupBy(reads.filter((r) => r.gate !== 'no_heading'), (r) => `${r.gate ?? 'passes'} / ${r.position}`);
console.error('full-stop rule / position (shadow):', Object.fromEntries(Object.entries(cross).map(([k, v]) => [k, v.length])));
console.error(`${reads.length} reads:`, Object.fromEntries(Object.entries(tally).map(([k, v]) => [k, v.length])), failed ? `(${failed} failed)` : '');
console.log(JSON.stringify(reads, null, 2));
