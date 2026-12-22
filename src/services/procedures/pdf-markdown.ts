import pdfParse, { type PdfTextItem } from 'pdf-parse';
import { logger } from '../../config/logger.ts';

/*
 * A PDF holds positioned runs of text, not tables or lists. Read as plain
 * text, a table row comes out as its cells joined by spaces and wrapped over
 * several lines, so the AI cannot tell the columns apart. Here the structure
 * is rebuilt from positions and font sizes and written as Markdown:
 *
 * - a wide horizontal gap inside a line starts a new table cell;
 * - inside a table, a wide vertical gap starts a new row, a narrow one is a
 *   wrapped line of the same cell;
 * - text clearly larger than the body text is a heading;
 * - a line starting with "1." or a bullet is a list item.
 */

interface Segment {
  x: number;
  end: number;
  text: string;
}

interface Line {
  y: number;
  x: number;
  size: number;
  text: string;
  segs: Segment[];
}

const PAGE_MARKER = /^(page\s+)?\d+\s*(\/|of)\s*\d+$/i; // "1 / 3", "Page 2 of 5"
const LIST_MARKER = /^(\d{1,2}[.)]|[•▪◦●])\s*(.*)$/;
const SAME_LINE = 1.5; // points of y difference still counted as one line
const COLUMN_TOLERANCE = 3; // points an x may differ from a column's start

function mostCommon(values: number[], fallback: number): number {
  const counts = new Map<number, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best = fallback;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/** Joins wrapped text: no space after a trailing dash, otherwise one space. */
function joinText(a: string, b: string): string {
  if (!a) return b;
  if (!b) return a;
  return /[-–—]$/.test(a) ? a + b : `${a} ${b}`;
}

/** Groups a page's text runs into lines, top to bottom, split into cells. */
function toLines(items: PdfTextItem[]): Line[] {
  const runs = items
    .filter((it) => it.str.trim() !== '')
    .map((it) => ({
      str: it.str,
      x: it.transform[4] ?? 0,
      y: it.transform[5] ?? 0,
      w: it.width,
      size: Math.abs(it.transform[3] ?? 0),
    }));

  const groups: Array<{ y: number; runs: typeof runs }> = [];
  for (const run of runs) {
    const group = groups.find((g) => Math.abs(g.y - run.y) < SAME_LINE);
    if (group) group.runs.push(run);
    else groups.push({ y: run.y, runs: [run] });
  }
  groups.sort((a, b) => b.y - a.y);

  const lines: Line[] = [];
  for (const group of groups) {
    group.runs.sort((a, b) => a.x - b.x);
    const size = Math.max(...group.runs.map((r) => r.size));
    // Wider than a word space, narrower than any real column gap.
    const cellGap = size * 0.6;
    const segs: Segment[] = [];
    let cur: Segment | undefined;
    for (const run of group.runs) {
      const gap = cur ? run.x - cur.end : 0;
      if (cur && gap <= cellGap) {
        const needsSpace =
          gap > 1 && !/\s$/.test(cur.text) && !/^\s/.test(run.str);
        cur.text += (needsSpace ? ' ' : '') + run.str;
        cur.end = Math.max(cur.end, run.x + run.w);
      } else {
        cur = { x: run.x, end: run.x + run.w, text: run.str };
        segs.push(cur);
      }
    }
    for (const seg of segs) seg.text = seg.text.replace(/\s+/g, ' ').trim();
    const first = segs[0];
    if (!first) continue;
    const text = segs.map((s) => s.text).join(' ');
    if (PAGE_MARKER.test(text)) continue;
    lines.push({ y: group.y, x: first.x, size, text, segs });
  }
  return lines;
}

interface Table {
  anchors: number[];
  rows: string[][];
  lastY: number;
  /** The table reached the end of a page and may continue on the next. */
  pageBreak: boolean;
}

type Para =
  | { kind: 'p'; text: string }
  | { kind: 'li'; marker: string; text: string }
  | { kind: 'h'; level: number; size: number; text: string };

function linesToMarkdown(pages: Line[][]): string {
  const all = pages.flat();
  const bodySize = mostCommon(
    all.map((l) => Math.round(l.size)),
    11,
  );
  const bodyX = mostCommon(
    all.map((l) => Math.round(l.x)),
    0,
  );
  const gaps: number[] = [];
  for (const lines of pages) {
    for (let i = 1; i < lines.length; i++) {
      const above = lines[i - 1];
      const below = lines[i];
      if (above && below) gaps.push(Math.round(above.y - below.y));
    }
  }
  // The usual distance between two wrapped lines of body text.
  const lineGap = mostCommon(
    gaps.filter((g) => g > 0),
    bodySize * 1.3,
  );
  // Bigger text has bigger line spacing, so scale the threshold with it.
  const isNewBlock = (aboveY: number, line: Line): boolean =>
    aboveY - line.y > lineGap * 1.3 * Math.max(1, line.size / bodySize);

  const out: string[] = [];
  let para: Para | undefined;
  let table: Table | undefined;

  const flushPara = (): void => {
    if (!para) return;
    if (para.kind === 'h')
      out.push(`${'#'.repeat(para.level)} ${para.text}`, '');
    else if (para.kind === 'li') out.push(`${para.marker} ${para.text}`);
    else out.push(para.text, '');
    para = undefined;
  };
  // A list ends with a blank line so the next block is not read as part of it.
  const endList = (): void => {
    if (para?.kind !== 'li') return;
    flushPara();
    out.push('');
  };
  const flushTable = (): void => {
    if (!table) return;
    const [head, ...body] = table.rows;
    if (head && body.length > 0) {
      const row = (cells: string[]): string =>
        `| ${cells.map((c) => c.replace(/\|/g, '\\|')).join(' | ')} |`;
      out.push(row(head), `|${head.map(() => ' --- |').join('')}`);
      for (const r of body) out.push(row(r));
      out.push('');
    } else if (head) {
      // A single row with wide gaps is a tabbed line, not a table.
      out.push(head.filter(Boolean).join(' '), '');
    }
    table = undefined;
  };
  const columnOf = (x: number): number =>
    table
      ? table.anchors.findIndex((a) => Math.abs(a - x) < COLUMN_TOLERANCE)
      : -1;

  for (const lines of pages) {
    let aboveY: number | undefined;
    for (const line of lines) {
      const listMatch = line.segs[0]?.text.match(LIST_MARKER);

      // Tables: a line whose cells all start at the open table's columns.
      if (table && line.segs.every((s) => columnOf(s.x) !== -1)) {
        const isNewRow = table.pageBreak || isNewBlock(table.lastY, line);
        const cells = table.anchors.map(() => '');
        for (const s of line.segs) {
          const c = columnOf(s.x);
          cells[c] = joinText(cells[c] ?? '', s.text);
        }
        const header = table.rows[0];
        const repeatsHeader =
          table.pageBreak &&
          header !== undefined &&
          cells.every((c, i) => c === header[i]);
        if (repeatsHeader) {
          // A header row repeated at the top of the next page.
        } else if (isNewRow) {
          table.rows.push(cells);
        } else {
          const row = table.rows[table.rows.length - 1];
          if (row) {
            cells.forEach((c, i) => {
              if (c) row[i] = joinText(row[i] ?? '', c);
            });
          }
        }
        table.lastY = line.y;
        table.pageBreak = false;
        aboveY = line.y;
        continue;
      }
      flushTable();
      if (line.segs.length >= 2 && !listMatch) {
        endList();
        flushPara();
        table = {
          anchors: line.segs.map((s) => s.x),
          rows: [line.segs.map((s) => s.text)],
          lastY: line.y,
          pageBreak: false,
        };
        aboveY = line.y;
        continue;
      }

      const continues = aboveY !== undefined && !isNewBlock(aboveY, line);
      aboveY = line.y;

      // Headings: clearly larger than the body text.
      if (line.size >= bodySize * 1.3) {
        if (para?.kind === 'h' && para.size === line.size && continues) {
          para.text = joinText(para.text, line.text);
          continue;
        }
        endList();
        flushPara();
        const level = line.size >= bodySize * 1.8 ? 1 : 2;
        para = { kind: 'h', level, size: line.size, text: line.text };
        continue;
      }

      // List items, and the indented lines that wrap them.
      if (listMatch) {
        const marker = /\d/.test(listMatch[1] ?? '')
          ? (listMatch[1] ?? '1.').replace(')', '.')
          : '-';
        const rest = [
          listMatch[2] ?? '',
          ...line.segs.slice(1).map((s) => s.text),
        ]
          .filter(Boolean)
          .join(' ');
        flushPara();
        para = { kind: 'li', marker, text: rest };
        continue;
      }
      if (para?.kind === 'li' && line.x > bodyX + 5 && continues) {
        para.text = joinText(para.text, line.text);
        continue;
      }

      // Paragraphs: wrapped lines join until a wider gap.
      endList();
      if (para?.kind === 'p' && continues) {
        para.text = joinText(para.text, line.text);
      } else {
        flushPara();
        para = { kind: 'p', text: line.text };
      }
    }
    // A table may run on to the next page; anything else ends here.
    if (table) table.pageBreak = true;
    endList();
    flushPara();
  }
  flushTable();
  flushPara();
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Extracts a PDF as Markdown that keeps its headings, lists and tables.
 * Falls back to plain text if the layout cannot be rebuilt.
 */
export async function extractPdfMarkdown(buffer: Buffer): Promise<string> {
  const pages: Line[][] = [];
  const result = await pdfParse(buffer, {
    pagerender: async (page) => {
      const content = await page.getTextContent({
        normalizeWhitespace: false,
        disableCombineTextItems: false,
      });
      const lines = toLines(content.items);
      pages.push(lines);
      return lines.map((l) => l.text).join('\n');
    },
  });

  try {
    const markdown = linesToMarkdown(pages);
    if (markdown) return markdown;
  } catch (err) {
    logger.warn(
      { err },
      'Could not rebuild PDF layout; falling back to plain text',
    );
  }
  return result.text;
}
