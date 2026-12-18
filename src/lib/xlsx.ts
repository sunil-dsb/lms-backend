/**
 * Minimal dependency-free .xlsx writer: inline strings, numbers, a fixed
 * style table, column widths, frozen header rows. Zip uses STORE (no
 * compression) — reports are small and this keeps the code short.
 */

export const XS = {
  normal: 0,
  title: 1,
  section: 2,
  header: 3,
  wrap: 4,
  percent: 5,
  ok: 6,
  warn: 7,
  bad: 8,
  muted: 9,
  bigNumber: 10,
  bigPercent: 11,
  bold: 12,
  percentDone: 13,
  count: 14,
  titleCenter: 15,
  mutedCenter: 16,
} as const;
export type XStyle = (typeof XS)[keyof typeof XS];

export type XCell =
  | string
  | number
  | null
  | undefined
  | { v: string | number | null | undefined; s: XStyle };

export interface XSheet {
  name: string;
  /** Width in characters, per column. */
  widths: number[];
  rows: XCell[][];
  /** Rows above this (1-based) stay frozen while scrolling. */
  freezeRows?: number;
  /** Merged ranges, e.g. "A1:G1". */
  merges?: string[];
}

const esc = (s: string): string =>
  s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    // strip characters XML 1.0 forbids
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');

export function colName(i: number): string {
  let n = i + 1;
  let s = '';
  while (n > 0) {
    const m = (n - 1) % 26;
    s = String.fromCharCode(65 + m) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function sheetXml(sheet: XSheet): string {
  const rows = sheet.rows
    .map((cells, r) => {
      const xs = cells
        .map((cell, c) => {
          const ref = `${colName(c)}${r + 1}`;
          const { v, s } =
            cell !== null && typeof cell === 'object'
              ? cell
              : { v: cell, s: XS.normal as XStyle };
          if (v === null || v === undefined || v === '') {
            return s ? `<c r="${ref}" s="${s}"/>` : '';
          }
          if (typeof v === 'number' && Number.isFinite(v)) {
            return `<c r="${ref}" s="${s}"><v>${v}</v></c>`;
          }
          return `<c r="${ref}" s="${s}" t="inlineStr"><is><t xml:space="preserve">${esc(String(v))}</t></is></c>`;
        })
        .join('');
      return `<row r="${r + 1}">${xs}</row>`;
    })
    .join('');
  const pane = sheet.freezeRows
    ? `<sheetViews><sheetView workbookViewId="0"><pane ySplit="${sheet.freezeRows}" topLeftCell="A${sheet.freezeRows + 1}" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>`
    : `<sheetViews><sheetView workbookViewId="0"/></sheetViews>`;
  const cols = `<cols>${sheet.widths
    .map(
      (w, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`,
    )
    .join('')}</cols>`;
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">${pane}${cols}<sheetData>${rows}</sheetData>${sheet.merges?.length ? `<mergeCells count="${sheet.merges.length}">${sheet.merges.map((m) => `<mergeCell ref="${m}"/>`).join('')}</mergeCells>` : ''}</worksheet>`;
}

// Colours follow DESIGN.md: ink, --ok, --warn-ink, --bad, brand terracotta.
const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
<fonts count="10">
<font><sz val="11"/><name val="Calibri"/></font>
<font><b/><sz val="16"/><color rgb="FF1C1B19"/><name val="Calibri"/></font>
<font><b/><sz val="12"/><color rgb="FFA8371F"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF166534"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF92400E"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FFB91C1C"/><name val="Calibri"/></font>
<font><sz val="10"/><color rgb="FF7A776F"/><name val="Calibri"/></font>
<font><b/><sz val="14"/><color rgb="FF1C1B19"/><name val="Calibri"/></font>
<font><b/><sz val="11"/><color rgb="FF1C1B19"/><name val="Calibri"/></font>
</fonts>
<fills count="7">
<fill><patternFill patternType="none"/></fill>
<fill><patternFill patternType="gray125"/></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FF4A4843"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFEF3C7"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFFEE2E2"/></patternFill></fill>
<fill><patternFill patternType="solid"><fgColor rgb="FFF2F1EC"/></patternFill></fill>
</fills>
<borders count="3">
<border/>
<border><bottom style="thin"><color rgb="FFE5E4E0"/></bottom></border>
<border><left style="thin"><color rgb="FFD0CEC8"/></left><right style="thin"><color rgb="FFD0CEC8"/></right><top style="thin"><color rgb="FFD0CEC8"/></top><bottom style="thin"><color rgb="FFD0CEC8"/></bottom></border>
</borders>
<cellStyleXfs count="1"><xf/></cellStyleXfs>
<cellXfs count="17">
<xf fontId="0" borderId="1" applyBorder="1"><alignment vertical="top"/></xf>
<xf fontId="8" applyFont="1"/>
<xf fontId="2" applyFont="1"/>
<xf fontId="9" fillId="6" borderId="2" applyFont="1" applyFill="1" applyBorder="1"><alignment vertical="center" wrapText="1"/></xf>
<xf fontId="0" borderId="2" applyBorder="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="0" numFmtId="9" borderId="2" applyNumberFormat="1" applyBorder="1"><alignment horizontal="center" vertical="top"/></xf>
<xf fontId="0" borderId="1" applyBorder="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="0" borderId="1" applyBorder="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="0" borderId="1" applyBorder="1"><alignment vertical="top" wrapText="1"/></xf>
<xf fontId="7" borderId="1" applyFont="1" applyBorder="1"><alignment vertical="center"/></xf>
<xf fontId="8" borderId="1" applyFont="1" applyBorder="1"><alignment horizontal="left" vertical="center"/></xf>
<xf fontId="8" numFmtId="9" borderId="1" applyFont="1" applyNumberFormat="1" applyBorder="1"><alignment horizontal="left" vertical="center"/></xf>
<xf fontId="9" borderId="1" applyFont="1" applyBorder="1"><alignment vertical="center"/></xf>
<xf fontId="4" numFmtId="9" borderId="2" applyFont="1" applyNumberFormat="1" applyBorder="1"><alignment horizontal="center" vertical="top"/></xf>
<xf fontId="0" borderId="2" applyBorder="1"><alignment horizontal="center" vertical="top"/></xf>
<xf fontId="8" applyFont="1"><alignment horizontal="center" vertical="center"/></xf>
<xf fontId="7" applyFont="1"><alignment horizontal="center" vertical="center"/></xf>
</cellXfs>
</styleSheet>`;

// ---- zip (STORE) ----------------------------------------------------------

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function zip(files: Array<{ name: string; data: string }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.name, 'utf8');
    const data = Buffer.from(f.data, 'utf8');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6); // UTF-8 names
    local.writeUInt16LE(0, 8); // STORE
    local.writeUInt32LE(0, 10); // time/date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt32LE(0, 12);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += 30 + name.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

export function buildXlsx(sheets: XSheet[]): Buffer {
  const sheetEntries = sheets.map((s, i) => ({
    name: `xl/worksheets/sheet${i + 1}.xml`,
    data: sheetXml(s),
  }));
  return zip([
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${sheets
        .map(
          (_, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join('')}</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: 'xl/workbook.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets
        .map(
          (s, i) =>
            `<sheet name="${esc(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
        )
        .join('')}</sheets></workbook>`,
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join(
          '',
        )}<Relationship Id="rId${sheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: 'xl/styles.xml', data: STYLES },
    ...sheetEntries,
  ]);
}
