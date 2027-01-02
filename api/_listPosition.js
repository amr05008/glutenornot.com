/**
 * Where the ingredient list sits in the photo (plans/list-end-position-2027-01-01.md,
 * decision 005). SHADOW ONLY: the answer is recorded on `scan` events as
 * `list_end_position` and changes no verdict.
 *
 * Why: the gate's end check wants a line-ending full stop after the heading.
 * A list printed without one ("…carnauba wax, contains: coconut") can never
 * pass it, and when such a label does pass it is because a full stop beside
 * the list vouched for it. What the gate is for is a list cut by the frame,
 * and Vision already says where every paragraph sits.
 *
 * The rule: take the column of text under the ingredients heading. If its
 * lowest edge is well clear of the photo's edge, the bottom of the list was in
 * frame. It never has to decide where the list stops.
 *
 * Two more answers, both from looking at real pack photos:
 * - `open`: the bottom is in frame but the last read line still ends in a
 *   comma or another continuation mark.
 * - `side`: nothing readable sits beside the list beyond its line ends. On a
 *   jar or a can the list curves out of sight and every line loses its tail
 *   well inside the frame (4 of 4 Open Food Facts photos looked at,
 *   2027-01-01); only text beyond the line ends shows the surface reads on.
 *
 * What it still cannot see: a tail that is in frame but unread (glare, blur,
 * a fold), or a list that continues on another panel.
 *
 * Pure: no I/O, no logging. Coordinates and text never leave this module;
 * only the enum does.
 */

// How far the column must stop from the frame's edge, in line heights of the
// list's own text. A cut between two lines leaves the last read line less than
// one line pitch from the edge, and a pitch is up to about twice a word box's
// height. Tuned on the cut fixtures (list-position.test.js).
export const EDGE_CLEARANCE_LINES = 3;

// Vision splits some lists into several paragraphs. When one ends mid-list,
// the next one this close below it (in line heights) continues it.
const CONTINUATION_GAP_LINES = 2.5;
const MAX_CONTINUATIONS = 6;

// A last line that ends like this says more list follows.
const OPEN_END = /(?:[,;:(\[{&/\-–—]|\b(?:and|or|et|ou|y|und|oder|en|of|e)\b)\s*$/iu;

const SPACE_BREAKS = new Set(['SPACE', 'SURE_SPACE']);
const LINE_BREAKS = new Set(['EOL_SURE_SPACE', 'LINE_BREAK', 'HYPHEN']);

const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y });
const dot = (a, b) => a.x * b.x + a.y * b.y;
const len = (a) => Math.hypot(a.x, a.y);
const unit = (a) => {
  const l = len(a);
  return l > 0 ? { x: a.x / l, y: a.y / l } : null;
};

/** Vision leaves a zero coordinate out. Four real corners, or null. */
function corners(boundingBox) {
  const v = boundingBox?.vertices;
  if (!Array.isArray(v) || v.length !== 4) return null;
  const pts = v.map((p) => ({ x: Number(p?.x ?? 0), y: Number(p?.y ?? 0) }));
  return pts.every((p) => Number.isFinite(p.x) && Number.isFinite(p.y)) ? pts : null;
}

function median(values) {
  if (values.length === 0) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = s.length >> 1;
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * The part of a Vision response the check needs: page size, and each
 * paragraph's text, corners (ordered by Vision relative to the text: top-left,
 * top-right, bottom-right, bottom-left) and typical word height. Null when the
 * response has no usable page.
 */
export function summarizeGeometry(response) {
  const page = response?.fullTextAnnotation?.pages?.[0];
  if (!page || !(page.width > 0) || !(page.height > 0)) return null;
  const paragraphs = [];
  for (const block of page.blocks ?? []) {
    for (const para of block.paragraphs ?? []) {
      const box = corners(para.boundingBox);
      if (!box) continue;
      let text = '';
      const heights = [];
      for (const word of para.words ?? []) {
        const wb = corners(word.boundingBox);
        if (wb) heights.push(len(sub(wb[3], wb[0])));
        for (const symbol of word.symbols ?? []) {
          text += symbol.text ?? '';
          const br = symbol.property?.detectedBreak?.type;
          if (SPACE_BREAKS.has(br)) text += ' ';
          else if (LINE_BREAKS.has(br)) text += '\n';
        }
      }
      const lineHeight = median(heights.filter((h) => h > 0));
      if (text.trim() && lineHeight) paragraphs.push({ text: text.trimEnd(), box, lineHeight });
    }
  }
  return paragraphs.length ? { width: page.width, height: page.height, paragraphs } : null;
}

/** Distance from `point` along `dir` to the page's edge; negative if outside. */
function distanceToEdge(point, dir, width, height) {
  if (point.x < 0 || point.y < 0 || point.x > width || point.y > height) return -1;
  let t = Infinity;
  if (dir.x > 0) t = Math.min(t, (width - point.x) / dir.x);
  if (dir.x < 0) t = Math.min(t, -point.x / dir.x);
  if (dir.y > 0) t = Math.min(t, (height - point.y) / dir.y);
  if (dir.y < 0) t = Math.min(t, -point.y / dir.y);
  return t;
}

const range = (box, axis) => {
  const p = box.map((v) => dot(v, axis));
  return [Math.min(...p), Math.max(...p)];
};

function checkHeading(geometry, heading, headingEnd) {
  const { box, lineHeight } = heading;
  // Reading directions from the heading's own box, so a sideways photo works.
  const across = unit(sub(box[1], box[0]));
  const downRaw = { x: (box[3].x - box[0].x + box[2].x - box[1].x) / 2, y: (box[3].y - box[0].y + box[2].y - box[1].y) / 2 };
  const down = unit(downRaw);
  // A box that isn't roughly a rectangle can't be oriented: fail closed.
  if (!across || !down || Math.abs(dot(across, down)) > 0.3) return 'unknown';

  const [hA0, hA1] = range(box, across);
  const [hTop] = range(box, down);
  const column = geometry.paragraphs.filter((p) => {
    const [a0, a1] = range(p.box, across);
    const overlap = Math.min(a1, hA1) - Math.max(a0, hA0);
    const narrower = Math.min(a1 - a0, hA1 - hA0);
    return narrower > 0 && overlap >= 0.2 * narrower && range(p.box, down)[1] >= hTop;
  });

  // The least room under any corner in the column. Every corner, not the
  // lowest one: on a tilted photo two corners tie along the reading direction
  // and one can sit at the frame's edge while the other has room to spare; and
  // a paragraph printed another way up has its own idea of "bottom".
  let room = Infinity;
  for (const p of column) {
    for (const v of p.box) {
      room = Math.min(room, distanceToEdge(v, down, geometry.width, geometry.height));
    }
  }
  if (room < EDGE_CLEARANCE_LINES * lineHeight) return 'at_edge';

  // The bottom is in frame. Walk from the heading's paragraph through any
  // continuation paragraphs just below it: together they are the list as read.
  const list = [heading];
  let tailText = heading.text.slice(headingEnd);
  for (let i = 0; i < MAX_CONTINUATIONS; i += 1) {
    if (tailText.trim() && !OPEN_END.test(tailText)) break;
    const tail = list.at(-1);
    const tailBottom = range(tail.box, down)[1];
    const next = column
      .filter((p) => !list.includes(p) && range(p.box, down)[0] >= tailBottom - lineHeight)
      .sort((x, y) => range(x.box, down)[0] - range(y.box, down)[0])[0];
    if (!next || range(next.box, down)[0] - tailBottom > CONTINUATION_GAP_LINES * lineHeight) break;
    list.push(next);
    tailText = next.text;
  }
  // Does the last read line say more follows?
  if (!tailText.trim() || OPEN_END.test(tailText)) return 'open';

  // Are the line ends really the ends? On a jar or can the list curves out of
  // sight and every line loses its tail, well inside the frame. The evidence
  // that the surface reads on past the list: other text beside it, beyond its
  // line ends, on the same rows. Without that, position can't vouch.
  const listRight = Math.max(...list.map((p) => range(p.box, across)[1]));
  const listTop = Math.min(...list.map((p) => range(p.box, down)[0]));
  const listBottom = Math.max(...list.map((p) => range(p.box, down)[1]));
  const beside = geometry.paragraphs.some((p) => {
    if (list.includes(p)) return false;
    const [d0, d1] = range(p.box, down);
    return range(p.box, across)[0] >= listRight - lineHeight && Math.min(d1, listBottom) - Math.max(d0, listTop) >= lineHeight;
  });
  return beside ? 'in_frame' : 'side';
}

/**
 * Is the bottom of the ingredient list in frame?
 *
 * @param {ReturnType<typeof summarizeGeometry>} geometry
 * @param {(text: string) => number} headingEnd index just past the last
 *   ingredients heading in a paragraph's text, or -1 when it has none
 * @param {number} [expectedHeadings] how many headings the whole read has. A
 *   heading Vision split across paragraphs is found in the text but not here;
 *   when the counts differ the answer is `unknown`, never a partial one.
 * @returns {'in_frame'|'at_edge'|'open'|'side'|'unknown'} `unknown` when there is no
 *   geometry, no paragraph holds a heading, or a heading can't be oriented.
 *   With several headings every one must be in frame (a complete first list
 *   must not vouch for a cut second one); the worst answer wins.
 */
export function checkListEndPosition(geometry, headingEnd, expectedHeadings) {
  if (!geometry || typeof headingEnd !== 'function') return 'unknown';
  const answers = [];
  for (const p of geometry.paragraphs) {
    const end = headingEnd(p.text);
    if (end >= 0) answers.push(checkHeading(geometry, p, end));
  }
  if (answers.length === 0) return 'unknown';
  if (expectedHeadings != null && answers.length !== expectedHeadings) return 'unknown';
  for (const worst of ['unknown', 'at_edge', 'open', 'side']) {
    if (answers.includes(worst)) return worst;
  }
  return 'in_frame';
}
