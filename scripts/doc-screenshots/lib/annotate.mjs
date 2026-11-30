// Draws annotations (an outline, a label pill, optionally an arrow) straight into the page as a
// fixed-position SVG overlay, so annotated screenshots are as reproducible as plain ones - no
// hand-editing in an image editor. Works on any Playwright page (a headless Chrome tab or the VS
// Code workbench). All coordinates are CSS pixels in the viewport.

const COLOR = '#e11d48';

/** Bounding box (viewport CSS px) of the first element matching the locator. */
export async function rectOf(locator) {
  const box = await locator.first().boundingBox();
  if (!box) throw new Error(`annotate: no visible box for ${locator}`);
  return box;
}

/** Smallest rect containing all the given rects. */
export function union(...rects) {
  const x = Math.min(...rects.map((r) => r.x));
  const y = Math.min(...rects.map((r) => r.y));
  const right = Math.max(...rects.map((r) => r.x + r.width));
  const bottom = Math.max(...rects.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

/** Grows (or, if negative, shrinks) a rect by `p` on every side. */
export const grow = (r, p) => ({ x: r.x - p, y: r.y - p, width: r.width + 2 * p, height: r.height + 2 * p });

/**
 * Draws one annotation per entry (replacing any previous overlay):
 *
 *   { rect, text, edge = 'top', align = 'left', inset = 14, at, outline = true, arrowTo }
 *
 * - `rect` is outlined (unless `outline: false` or there is no rect);
 * - `text` becomes a pill centred on the rect's `edge` ('top' | 'bottom'), `align`ed 'left' | 'center' |
 *   'right' along it (`inset` px in from the corner) - or centred exactly on `at: [x, y]` if given;
 * - `arrowTo: [x, y]` also draws an arrow from the pill to that point.
 * Omit `text` for a bare outline.
 */
export async function annotate(page, entries) {
  await page.evaluate(
    ({ entries, color }) => {
      document.getElementById('__shot_overlay')?.remove();
      const NS = 'http://www.w3.org/2000/svg';
      const FONT = '-apple-system, "Segoe UI", Helvetica, Arial, sans-serif';
      const svg = document.createElementNS(NS, 'svg');
      svg.id = '__shot_overlay';
      svg.setAttribute('width', String(window.innerWidth));
      svg.setAttribute('height', String(window.innerHeight));
      svg.style.cssText = 'position:fixed;left:0;top:0;pointer-events:none;z-index:2147483647;';
      // No innerHTML: VS Code's workbench enforces Trusted Types.
      const defs = document.createElementNS(NS, 'defs');
      const marker = document.createElementNS(NS, 'marker');
      for (const [k, v] of Object.entries({
        id: '__shot_head', viewBox: '0 0 10 10', refX: 9, refY: 5, markerWidth: 7, markerHeight: 7, orient: 'auto-start-reverse'
      })) marker.setAttribute(k, String(v));
      const head = document.createElementNS(NS, 'path');
      head.setAttribute('d', 'M 0 0 L 10 5 L 0 10 z');
      head.setAttribute('fill', color);
      marker.appendChild(head);
      defs.appendChild(marker);
      svg.appendChild(defs);
      document.body.appendChild(svg);
      const measure = document.createElement('canvas').getContext('2d');
      measure.font = `600 13px ${FONT}`;
      const el = (name, attrs) => {
        const node = document.createElementNS(NS, name);
        for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
        svg.appendChild(node);
        return node;
      };

      for (const { rect: r, text, edge = 'top', align = 'left', inset = 14, outline = true, arrowTo, at } of entries) {
        if (outline && r) {
          el('rect', { x: r.x, y: r.y, width: r.width, height: r.height, rx: 6, fill: 'none', stroke: color, 'stroke-width': 2 });
        }
        if (!text) continue;
        const w = measure.measureText(text).width + 18;
        const h = 24;
        let px, py;
        if (at) {
          px = at[0] - w / 2;
          py = at[1] - h / 2;
        } else {
          py = (edge === 'top' ? r.y : r.y + r.height) - h / 2;
          px = align === 'left' ? r.x + inset : align === 'right' ? r.x + r.width - inset - w : r.x + (r.width - w) / 2;
        }
        if (arrowTo) {
          const [tx, ty] = arrowTo;
          const cx = px + w / 2;
          const cy = py + h / 2;
          const dx = tx - cx;
          const dy = ty - cy;
          let sx, sy;
          if (Math.abs(dx) - w / 2 > Math.abs(dy) - h / 2) {
            sx = dx > 0 ? px + w : px;
            sy = Math.min(Math.max(ty, py + 6), py + h - 6);
          } else {
            sx = Math.min(Math.max(tx, px + 12), px + w - 12);
            sy = dy > 0 ? py + h : py;
          }
          el('line', { x1: sx, y1: sy, x2: tx, y2: ty, stroke: color, 'stroke-width': 2, 'marker-end': 'url(#__shot_head)' });
        }
        el('rect', { x: px, y: py, width: w, height: h, rx: 12, fill: color });
        const label = el('text', {
          x: px + w / 2, y: py + h / 2 + 4.5, 'text-anchor': 'middle', fill: '#fff',
          'font-size': 13, 'font-weight': 600, 'font-family': FONT
        });
        label.textContent = text;
      }
    },
    { entries, color: COLOR }
  );
}

export async function clearOverlay(page) {
  await page.evaluate(() => document.getElementById('__shot_overlay')?.remove());
}
