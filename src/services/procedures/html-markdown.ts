import mammoth from 'mammoth';

/*
 * mammoth's raw-text mode drops tables, list numbers and heading levels: every
 * table cell comes out as its own paragraph. Its HTML mode keeps them, and its
 * output is small and well formed (headings, p, lists, tables, links, inline
 * emphasis), so a short converter turns it into Markdown for the AI without
 * pulling in a general HTML library.
 *
 * Bold and italics are dropped: procedure blocks hold plain text, and Markdown
 * markers would otherwise be copied into them. Links keep their address in
 * brackets, as plain text.
 */

interface Element {
  tag: string;
  attrs: Record<string, string>;
  children: Node[];
}
type Node = Element | string;

const VOID_TAGS = new Set(['br', 'img', 'hr']);
const TOKEN =
  /<(\/?)([a-zA-Z][a-zA-Z0-9]*)((?:\s+[a-zA-Z-]+(?:="[^"]*")?)*)\s*\/?>|([^<]+)/g;
const ATTR = /([a-zA-Z-]+)(?:="([^"]*)")?/g;

function decodeEntities(text: string): string {
  return text.replace(
    /&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/g,
    (_, e: string) => {
      if (e === 'amp') return '&';
      if (e === 'lt') return '<';
      if (e === 'gt') return '>';
      if (e === 'quot') return '"';
      if (e === 'apos') return "'";
      if (e === 'nbsp') return ' ';
      const code = e.startsWith('#x')
        ? parseInt(e.slice(2), 16)
        : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : '';
    },
  );
}

function parseHtml(html: string): Element {
  const root: Element = { tag: 'root', attrs: {}, children: [] };
  const stack: Element[] = [root];
  for (const match of html.matchAll(TOKEN)) {
    const [, closing, rawTag, rawAttrs, text] = match;
    const parent = stack[stack.length - 1] ?? root;
    if (text !== undefined) {
      parent.children.push(decodeEntities(text));
      continue;
    }
    const tag = (rawTag ?? '').toLowerCase();
    if (closing) {
      // Close up to the matching tag; ignore a stray closing tag.
      const index = stack.map((e) => e.tag).lastIndexOf(tag);
      if (index > 0) stack.length = index;
      continue;
    }
    const attrs: Record<string, string> = {};
    for (const [, name, value] of (rawAttrs ?? '').matchAll(ATTR)) {
      if (name) attrs[name.toLowerCase()] = decodeEntities(value ?? '');
    }
    const element: Element = { tag, attrs, children: [] };
    parent.children.push(element);
    if (!VOID_TAGS.has(tag)) stack.push(element);
  }
  return root;
}

const clean = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** The text of a node, with links written as "text (address)". */
function inlineText(node: Node): string {
  if (typeof node === 'string') return node;
  if (node.tag === 'br') return '\n';
  if (node.tag === 'img') return '';
  const inner = node.children.map(inlineText).join('');
  if (node.tag === 'a') {
    const href = node.attrs.href ?? '';
    const label = clean(inner);
    const address = href.replace(/^mailto:/i, '');
    // "cybercrime.gov.in" linking to https://cybercrime.gov.in needs no repeat.
    const bare = (s: string) =>
      s
        .toLowerCase()
        .replace(/^https?:\/\/(www\.)?/, '')
        .replace(/\/$/, '');
    if (
      /^(https?:|mailto:)/i.test(href) &&
      label &&
      !bare(label).includes(bare(address))
    ) {
      return `${inner} (${address})`;
    }
    return inner;
  }
  // Separate block children (paragraphs in a cell or list item) by a space.
  if (/^(p|h[1-6]|li|div)$/.test(node.tag)) return ` ${inner} `;
  return inner;
}

function renderTable(table: Element, out: string[]): void {
  const rows: string[][] = [];
  const collectRows = (el: Element): void => {
    for (const child of el.children) {
      if (typeof child === 'string') continue;
      if (child.tag === 'tr') {
        const cells: string[] = [];
        for (const cell of child.children) {
          if (typeof cell === 'string' || !/^t[hd]$/.test(cell.tag)) continue;
          cells.push(clean(inlineText(cell)));
          // Keep later cells under their own columns.
          const span = Number(cell.attrs.colspan ?? '1');
          for (let i = 1; i < span && i < 50; i++) cells.push('');
        }
        rows.push(cells);
      } else if (child.tag !== 'table') {
        collectRows(child); // thead, tbody, tfoot
      }
    }
  };
  collectRows(table);

  const width = Math.max(0, ...rows.map((r) => r.length));
  const [head, ...body] = rows;
  if (!head || width === 0) return;
  if (body.length === 0) {
    out.push(head.filter(Boolean).join(' '), '');
    return;
  }
  const line = (cells: string[]): string =>
    `| ${Array.from({ length: width }, (_, i) =>
      (cells[i] ?? '').replace(/\|/g, '\\|'),
    ).join(' | ')} |`;
  out.push(line(head), `|${' --- |'.repeat(width)}`);
  for (const r of body) out.push(line(r));
  out.push('');
}

function renderList(list: Element, out: string[], indent: string): void {
  let number = 1;
  for (const item of list.children) {
    if (typeof item === 'string' || item.tag !== 'li') continue;
    const marker = list.tag === 'ol' ? `${number++}.` : '-';
    const text = clean(
      item.children
        .filter((c) => typeof c === 'string' || !/^(ul|ol)$/.test(c.tag))
        .map(inlineText)
        .join(''),
    );
    out.push(`${indent}${marker} ${text}`);
    for (const child of item.children) {
      if (typeof child !== 'string' && /^(ul|ol)$/.test(child.tag)) {
        renderList(child, out, `${indent}   `);
      }
    }
  }
  if (!indent) out.push('');
}

function renderBlocks(el: Element, out: string[]): void {
  for (const child of el.children) {
    if (typeof child === 'string') {
      const text = clean(child);
      if (text) out.push(text, '');
      continue;
    }
    const heading = child.tag.match(/^h([1-6])$/);
    if (heading) {
      const text = clean(inlineText(child));
      if (text) out.push(`${'#'.repeat(Number(heading[1]))} ${text}`, '');
    } else if (child.tag === 'p') {
      const text = inlineText(child)
        .split('\n')
        .map(clean)
        .filter(Boolean)
        .join('\n');
      if (text) out.push(text, '');
    } else if (child.tag === 'ul' || child.tag === 'ol') {
      renderList(child, out, '');
    } else if (child.tag === 'table') {
      renderTable(child, out);
    } else {
      renderBlocks(child, out);
    }
  }
}

/** Converts the HTML that mammoth produces into Markdown. */
export function htmlToMarkdown(html: string): string {
  const out: string[] = [];
  renderBlocks(parseHtml(html), out);
  return out
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Extracts a .docx file as Markdown that keeps its headings, lists and tables. */
export async function extractDocxMarkdown(buffer: Buffer): Promise<string> {
  const result = await mammoth.convertToHtml(
    { buffer },
    {
      // Images are not sent to the AI; skip encoding them as base64.
      convertImage: mammoth.images.imgElement(async () => ({ src: '' })),
    },
  );
  return htmlToMarkdown(result.value);
}
