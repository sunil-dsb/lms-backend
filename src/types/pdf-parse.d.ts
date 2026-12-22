declare module 'pdf-parse' {
  interface PdfParseResult {
    text: string;
    numpages?: number;
    info?: Record<string, unknown>;
    metadata?: unknown;
    version?: string;
  }
  /** One run of text on a page; transform[4] / [5] are its x / y. */
  export interface PdfTextItem {
    str: string;
    transform: number[];
    width: number;
    height: number;
    fontName: string;
  }
  export interface PdfPageData {
    getTextContent(options?: {
      normalizeWhitespace?: boolean;
      disableCombineTextItems?: boolean;
    }): Promise<{ items: PdfTextItem[] }>;
  }
  interface PdfParseOptions {
    /** Called once per page, in page order; returns that page's text. */
    pagerender?: (pageData: PdfPageData) => Promise<string>;
    max?: number;
  }
  type PdfParseFn = (
    buffer: Buffer | Uint8Array,
    options?: PdfParseOptions,
  ) => Promise<PdfParseResult>;
  const pdfParse: PdfParseFn;
  export default pdfParse;
}
