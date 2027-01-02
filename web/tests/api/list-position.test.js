import { describe, it, expect } from 'vitest';
import { summarizeGeometry, checkListEndPosition, EDGE_CLEARANCE_LINES } from '../../../api/_listPosition.js';
import { ingredientHeadingEnd, listEndShadow } from '../../../api/analyze.js';
import { buildScanProperties } from '../../../api/_analytics.js';
import realGeometry from '../fixtures/real-label-geometry.json';

// Build a Vision-shaped response from paragraphs laid out on a page. Each
// paragraph: lines of text, its top-left corner, a width and a line height.
const box = (x, y, w, h) => ({ vertices: [{ x, y }, { x: x + w, y }, { x: x + w, y: y + h }, { x, y: y + h }] });
function vision({ width = 1000, height = 1400, paragraphs }) {
  return {
    fullTextAnnotation: {
      pages: [{
        width,
        height,
        blocks: paragraphs.map(({ lines, x, y, w = 400, lh = 20 }) => ({
          paragraphs: [{
            boundingBox: box(x, y, w, lh * lines.length),
            words: lines.map((line, i) => ({
              boundingBox: box(x, y + i * lh, w, lh),
              symbols: [...line].map((ch, j) => ({
                text: ch,
                ...(j === line.length - 1 && { property: { detectedBreak: { type: i === lines.length - 1 ? 'LINE_BREAK' : 'EOL_SURE_SPACE' } } }),
              })),
            })),
          }],
        })),
      }],
    },
  };
}
const check = (response) => checkListEndPosition(summarizeGeometry(response), ingredientHeadingEnd);
const LIST = { lines: ['Ingredients: sugar, water,', 'corn starch, carnauba wax'], x: 100, y: 500 };
const BESIDE = { lines: ['Nice catch!', 'What you are holding'], x: 560, y: 500, w: 300 };
const BELOW = { lines: ['A PRODUCT OF SWEDEN'], x: 100, y: 600 };

describe('checkListEndPosition', () => {
  it('in_frame: the column stops clear of the edge, and text sits beside the list', () => {
    expect(check(vision({ paragraphs: [LIST, BESIDE, BELOW] }))).toBe('in_frame');
  });

  it('at_edge: the list runs to the bottom of the photo', () => {
    const height = LIST.y + 40 + EDGE_CLEARANCE_LINES * 20 - 1;
    expect(check(vision({ height, paragraphs: [LIST, BESIDE] }))).toBe('at_edge');
    expect(check(vision({ height: height + 1, paragraphs: [LIST, BESIDE] }))).toBe('in_frame');
  });

  it('at_edge: other text under the list runs to the edge (no room to tell)', () => {
    expect(check(vision({ height: 640, paragraphs: [LIST, BESIDE, BELOW] }))).toBe('at_edge');
  });

  it('open: the last read line still ends in a comma', () => {
    const open = { ...LIST, lines: ['Ingredients: sugar, water,', 'corn starch, carnauba wax,'] };
    expect(check(vision({ paragraphs: [open, BESIDE] }))).toBe('open');
  });

  it('follows a list Vision split into two paragraphs', () => {
    const first = { lines: ['Ingredients: sugar, water,'], x: 100, y: 500 };
    const rest = { lines: ['corn starch, carnauba wax'], x: 100, y: 525 };
    expect(check(vision({ paragraphs: [first, rest, BESIDE] }))).toBe('in_frame');
    expect(check(vision({ paragraphs: [first, { ...rest, lines: ['corn starch, carnauba wax,'] }, BESIDE] }))).toBe('open');
  });

  it('side: nothing readable beside the list (a jar: the line ends may be out of sight)', () => {
    expect(check(vision({ paragraphs: [LIST, BELOW] }))).toBe('side');
    // Text beside it but on other rows doesn't count.
    expect(check(vision({ paragraphs: [LIST, { ...BESIDE, y: 100 }] }))).toBe('side');
  });

  it('works on a sideways photo: the text decides which way is down', () => {
    // The same page turned a quarter: lines now advance toward +x.
    const turn = (r) => {
      const page = r.fullTextAnnotation.pages[0];
      const t = (b) => ({ vertices: b.vertices.map(({ x, y }) => ({ x: y, y: page.width - x })) });
      for (const b of page.blocks) for (const p of b.paragraphs) {
        p.boundingBox = t(p.boundingBox);
        for (const w of p.words) w.boundingBox = t(w.boundingBox);
      }
      [page.width, page.height] = [page.height, page.width];
      return r;
    };
    expect(check(turn(vision({ paragraphs: [LIST, BESIDE, BELOW] })))).toBe('in_frame');
    expect(check(turn(vision({ height: 560, paragraphs: [LIST, BESIDE] })))).toBe('at_edge');
  });

  it('a tilted list whose far bottom corner touches the frame is at_edge', () => {
    // PR #70 review: the two bottom corners tie along the reading direction;
    // one has room, the other is at the edge.
    const g = {
      width: 1000,
      height: 1000,
      paragraphs: [
        { text: 'Ingredients: sugar, water, corn starch\ncarnauba wax', box: [{ x: 76, y: 963 }, { x: 396, y: 723 }, { x: 420, y: 755 }, { x: 100, y: 995 }], lineHeight: 20 },
        { text: 'Nutrition Facts', box: [{ x: 428, y: 699 }, { x: 588, y: 579 }, { x: 600, y: 595 }, { x: 440, y: 715 }], lineHeight: 20 },
      ],
    };
    expect(checkListEndPosition(g, ingredientHeadingEnd)).toBe('at_edge');
  });

  it('a paragraph printed upside down in the column still counts by its lowest corner', () => {
    // PR #70 re-review: its own "bottom" corners are the ones furthest from the edge.
    const g = summarizeGeometry(vision({ width: 1000, height: 1000, paragraphs: [LIST, BESIDE] }));
    expect(checkListEndPosition(g, ingredientHeadingEnd)).toBe('in_frame');
    g.paragraphs.push({ text: 'LOT 1234', box: [{ x: 200, y: 999 }, { x: 120, y: 999 }, { x: 120, y: 849 }, { x: 200, y: 849 }], lineHeight: 20 });
    expect(checkListEndPosition(g, ingredientHeadingEnd)).toBe('at_edge');
  });

  it('unknown when the read has a heading no paragraph holds', () => {
    // Vision put "Ingredients" and its list in separate paragraphs: the text
    // check sees two headings, the geometry one. Never a partial answer.
    const g = summarizeGeometry(vision({ paragraphs: [LIST, BESIDE, BELOW] }));
    expect(checkListEndPosition(g, ingredientHeadingEnd, 1)).toBe('in_frame');
    expect(checkListEndPosition(g, ingredientHeadingEnd, 2)).toBe('unknown');
  });

  it('with two headings the worst answer wins', () => {
    const second = { lines: ['Ingrédients : sucre, eau,'], x: 100, y: 800 };
    expect(check(vision({ paragraphs: [LIST, BESIDE, second, { ...BESIDE, y: 800 }] }))).toBe('open');
  });

  it('unknown: no geometry, no heading paragraph, or a box it cannot orient', () => {
    expect(checkListEndPosition(null, ingredientHeadingEnd)).toBe('unknown');
    expect(check({})).toBe('unknown');
    expect(check({ fullTextAnnotation: { pages: [{ width: 0, height: 0, blocks: [] }] } })).toBe('unknown');
    expect(check(vision({ paragraphs: [BESIDE, BELOW] }))).toBe('unknown');
    const bent = vision({ paragraphs: [LIST, BESIDE] });
    bent.fullTextAnnotation.pages[0].blocks[0].paragraphs[0].boundingBox = { vertices: [{ x: 100, y: 500 }, { x: 500, y: 500 }, { x: 900, y: 500 }, { x: 500, y: 500 }] };
    expect(check(bent)).toBe('unknown');
  });

  it('Vision leaves a zero coordinate out', () => {
    const r = vision({ paragraphs: [{ ...LIST, x: 0 }, BESIDE] });
    for (const v of r.fullTextAnnotation.pages[0].blocks[0].paragraphs[0].boundingBox.vertices) if (v.x === 0) delete v.x;
    expect(check(r)).toBe('in_frame');
  });
});

describe('real Vision geometry (maintainer\'s own label photos)', () => {
  const expand = (g) => g && { ...g, paragraphs: g.paragraphs.map((p) => ({ ...p, box: p.box.map(([x, y]) => ({ x, y })) })) };
  const answer = (c) => checkListEndPosition(expand(c.geometry), ingredientHeadingEnd);
  const cuts = realGeometry.cases.filter((c) => c.through);

  it('has the cut fixtures', () => {
    expect(cuts.length).toBeGreaterThanOrEqual(50);
  });

  // The test that matters: the same photos cropped at the bottom, through the
  // heading's paragraph, at three heights each. Vision's paragraph can hold
  // more than the list, so some crops keep the whole list: either way, a frame
  // that ends this close under the text is never in_frame.
  it.each(cuts.map((c) => [c.id, c]))('%s: cropped through the list paragraph is never in_frame', (_id, c) => {
    expect(answer(c)).not.toBe('in_frame');
  });

  it('calls every crop that still passes the full-stop rule at_edge', () => {
    // Some are real cuts a full stop above the cut vouched for (decision 005's
    // known leak); some kept the whole list. Not counted apart here.
    const leaked = cuts.filter((c) => c.fullStop === null);
    expect(leaked.length).toBeGreaterThan(0);
    for (const c of leaked) expect(answer(c)).toBe('at_edge');
  });

  it('passes the pack that started this: no full stop after the list, bottom in frame', () => {
    // IMG_7798: "…carnauba wax, contains: coconut", then "A PRODUCT OF SWEDEN".
    expect(answer(realGeometry.cases.find((c) => c.id === 'IMG-7798'))).toBe('in_frame');
  });

  it('pins the whole photos', () => {
    const whole = Object.fromEntries(realGeometry.cases.filter((c) => c.capture === 'whole photo').map((c) => [c.id, answer(c)]));
    expect(whole).toMatchInlineSnapshot(`
      {
        "IMG-6207": "side",
        "IMG-6208": "side",
        "IMG-6209": "side",
        "IMG-6210": "side",
        "IMG-6211": "side",
        "IMG-6212": "in_frame",
        "IMG-7584": "unknown",
        "IMG-7585": "side",
        "IMG-7586": "unknown",
        "IMG-7587": "side",
        "IMG-7588": "side",
        "IMG-7589": "side",
        "IMG-7590": "side",
        "IMG-7591": "at_edge",
        "IMG-7592": "side",
        "IMG-7593": "side",
        "IMG-7798": "in_frame",
        "Screenshot-2026-06-06-at-3-41-35-PM": "unknown",
        "Screenshot-2026-06-06-at-3-41-55-PM": "unknown",
        "Screenshot-2026-06-06-at-3-42-10-PM": "unknown",
      }
    `);
  });
});

describe('listEndShadow', () => {
  it('reports both rules for a read with a heading, and nothing without one', () => {
    const g = summarizeGeometry(vision({ paragraphs: [LIST, BESIDE, BELOW] }));
    expect(listEndShadow('Ingredients: sugar, water,\ncorn starch, carnauba wax\nA PRODUCT OF SWEDEN', g)).toEqual({ listEndStop: false, listEndPosition: 'in_frame' });
    expect(listEndShadow('Ingredients: sugar, water.\nNET WT', null)).toEqual({ listEndStop: true, listEndPosition: 'unknown' });
    expect(listEndShadow('sugar, water, salt.', g)).toEqual({});
  });

  it('never throws', () => {
    expect(listEndShadow('Ingredients: sugar.', { width: 1, height: 1, paragraphs: [{ text: 'Ingredients: sugar.' }] })).toEqual({});
  });
});

describe('scan event properties', () => {
  it('records the two shadow values, and only known enum values', () => {
    const props = (extra) => buildScanProperties({ method: 'ocr', verdict: 'caution', ...extra });
    expect(props({ listEndPosition: 'in_frame', listEndStop: false })).toMatchObject({ list_end_position: 'in_frame', list_end_stop: false });
    expect(props({ listEndPosition: 'x'.repeat(40), listEndStop: 'yes' })).not.toHaveProperty('list_end_position');
    expect(props({ listEndPosition: 'side', listEndStop: 'yes' })).not.toHaveProperty('list_end_stop');
    expect(props({})).not.toHaveProperty('list_end_position');
  });
});
