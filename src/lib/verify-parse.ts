// Server-side document parsing for reproducible verification.
//
// A verification report is only evidence if it is derived from the actual file,
// not from a summary the caller supplied: the caller could describe a perfect
// workbook and have it signed as verified. Every format here is parsed from its
// bytes on the server, the SHA-256 of those bytes is stored with the report, and
// re-verifying the same bytes produces the same checks under the same parser
// version.
import { createHash } from "node:crypto";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import type { DeckSummary, DocSummary, SheetSummary } from "@/lib/verify";

export const PARSER_VERSION = "quillon-parse/1";
export const MAX_PARSE_BYTES = 24 * 1024 * 1024;

export type ParsedDocument =
  | { kind: "xlsx"; sheets: SheetSummary[]; formulaColumns: Record<string, { ref: string; body: string }[]> }
  | { kind: "docx"; doc: DocSummary }
  | { kind: "pptx"; deck: DeckSummary }
  | { kind: "research"; doc: DocSummary };

export class UnsupportedDocumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedDocumentError";
  }
}

export function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

const BROKEN_REF = /#(REF!|NAME\?|VALUE!|DIV\/0!|N\/A|NULL!|NUM!)/;

function columnOf(ref: string): string {
  const m = /^([A-Z]+)\d+$/.exec(ref.replace(/\$/g, ""));
  return m ? m[1] : "";
}

async function parseWorkbook(bytes: Buffer): Promise<Extract<ParsedDocument, { kind: "xlsx" }>> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  const sheets: SheetSummary[] = [];
  const formulaColumns: Record<string, { ref: string; body: string }[]> = {};
  wb.eachSheet((ws) => {
    const formulas: string[] = [];
    const literals: string[] = [];
    const brokenRefs: string[] = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      row.eachCell({ includeEmpty: false }, (cell) => {
        const addr = cell.address;
        const value = cell.value;
        if (value && typeof value === "object" && "formula" in value) {
          const formula = String((value as { formula: string }).formula ?? "");
          formulas.push(addr);
          if (BROKEN_REF.test(formula)) brokenRefs.push(addr);
          const col = columnOf(addr);
          if (col) (formulaColumns[col] ??= []).push({ ref: addr, body: formula });
        } else if (typeof value === "string" && BROKEN_REF.test(value)) {
          brokenRefs.push(addr);
        } else if (value !== null && value !== undefined) {
          literals.push(addr);
        }
      });
    });
    sheets.push({ name: ws.name, formulas, literals, brokenRefs });
  });
  return { kind: "xlsx", sheets, formulaColumns };
}

function xmlText(xml: string): string {
  return xml
    .replace(/<[^>]+>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ")
    .trim();
}

async function parseDocx(bytes: Buffer): Promise<Extract<ParsedDocument, { kind: "docx" }>> {
  const zip = await JSZip.loadAsync(bytes);
  const documentXml = await zip.file("word/document.xml")?.async("string");
  if (!documentXml) throw new UnsupportedDocumentError("word/document.xml is missing: not a Word document.");
  const headings: string[] = [];
  for (const para of documentXml.split(/<w:p\b/).slice(1)) {
    if (!/w:pStyle[^>]*w:val="Heading/i.test(para)) continue;
    const text = xmlText(para);
    if (text) headings.push(text);
  }
  const text = xmlText(documentXml);
  const words = text ? text.split(/\s+/).length : 0;
  const citationCount = (text.match(/\[\d+\]|\([A-Z][A-Za-z .&]+,\s*\d{4}\)|https?:\/\/\S+/g) ?? []).length;
  const dates = text.match(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b|\b\d{1,2}\/\d{1,2}\/(?:19|20)\d{2}\b/g) ?? [];
  return { kind: "docx", doc: { headings, words, citationCount, dates } };
}

const TITLE_PLACEHOLDER = /<p:ph[^>]*type="(?:title|ctrTitle)"/;

async function parsePptx(bytes: Buffer): Promise<Extract<ParsedDocument, { kind: "pptx" }>> {
  const zip = await JSZip.loadAsync(bytes);
  const slideNames = Object.keys(zip.files)
    .filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
    .sort((a, b) => Number(a.match(/(\d+)/)![1]) - Number(b.match(/(\d+)/)![1]));
  if (slideNames.length === 0) throw new UnsupportedDocumentError("no slides found: not a PowerPoint file.");
  const slides: DeckSummary["slides"] = [];
  for (const [i, name] of slideNames.entries()) {
    const xml = await zip.file(name)!.async("string");
    const fonts = [...new Set([...xml.matchAll(/<a:latin[^>]*typeface="([^"]+)"/g)].map((m) => m[1]))].filter(
      (f) => f && f !== "+mn-lt" && f !== "+mj-lt",
    );
    const titles: string[] = [];
    let titleChars = 0;
    let bodyChars = 0;
    for (const shape of xml.split(/<p:sp>/).slice(1)) {
      const text = xmlText(shape);
      if (!text) continue;
      if (TITLE_PLACEHOLDER.test(shape)) {
        titles.push(text);
        titleChars += text.length;
      } else {
        bodyChars += text.length;
      }
    }
    // Structural proxy for overflow: real overflow depends on rendered geometry,
    // which is unavailable server-side. The thresholds are conservative and part
    // of the parser version, so the same bytes always yield the same verdict.
    slides.push({ index: i + 1, fonts, overflow: titleChars > 160 || bodyChars > 1200, titles });
  }
  return { kind: "pptx", deck: { slides } };
}

function parseText(kind: "docx" | "research", bytes: Buffer): Extract<ParsedDocument, { kind: "docx" | "research" }> {
  const text = bytes.toString("utf8");
  const lines = text.split(/\r?\n/);
  const headings = lines.filter((l) => /^#{1,6}\s+\S/.test(l)).map((l) => l.replace(/^#+\s+/, ""));
  return {
    kind,
    doc: {
      headings,
      words: text.split(/\s+/).filter(Boolean).length,
      citationCount: (text.match(/\[\d+\]|https?:\/\/\S+/g) ?? []).length,
      dates: text.match(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/g) ?? [],
    },
  };
}

function parseDelimited(bytes: Buffer): Extract<ParsedDocument, { kind: "xlsx" }> {
  const rows = bytes
    .toString("utf8")
    .split(/\r?\n/)
    .filter((r) => r.trim().length > 0)
    .map((r) => r.split(/[,\t]/));
  const literals: string[] = [];
  const formulas: string[] = [];
  const brokenRefs: string[] = [];
  rows.forEach((row, r) => {
    row.forEach((cell, c) => {
      const ref = `${String.fromCharCode(65 + (c % 26))}${r + 1}`;
      if (cell.trim().startsWith("=")) {
        formulas.push(ref);
        if (BROKEN_REF.test(cell)) brokenRefs.push(ref);
      } else if (cell.trim()) literals.push(ref);
    });
  });
  return { kind: "xlsx", sheets: [{ name: "sheet1", formulas, literals, brokenRefs }], formulaColumns: {} };
}

/** Parse an uploaded file from its bytes. The format is decided by content first. */
export async function parseDocument(name: string, bytes: Buffer): Promise<ParsedDocument> {
  if (bytes.length === 0) throw new UnsupportedDocumentError("The file is empty.");
  if (bytes.length > MAX_PARSE_BYTES) throw new UnsupportedDocumentError(`File exceeds ${MAX_PARSE_BYTES} bytes.`);
  const ext = (name.split(".").pop() ?? "").toLowerCase();
  const isZip = bytes.length > 4 && bytes[0] === 0x50 && bytes[1] === 0x4b;
  if (isZip) {
    // Content sniffing beats the extension: a .xlsx renamed to .docx still parses
    // as the workbook it is, so a report cannot be attached to the wrong parser.
    const zip = await JSZip.loadAsync(bytes);
    if (zip.file("xl/workbook.xml")) return parseWorkbook(bytes);
    if (zip.file("word/document.xml")) return parseDocx(bytes);
    if (Object.keys(zip.files).some((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))) return parsePptx(bytes);
    throw new UnsupportedDocumentError("Unrecognised ZIP container: not a supported Office document.");
  }
  if (ext === "csv" || ext === "tsv") return parseDelimited(bytes);
  if (ext === "md" || ext === "txt" || ext === "markdown") return parseText("research", bytes);
  throw new UnsupportedDocumentError(`Unsupported file type ".${ext}"; supported: xlsx, csv, docx, pptx, md, txt.`);
}

/** The document kind a parsed input maps to for reporting. */
export function reportKind(parsed: ParsedDocument): "xlsx" | "docx" | "pptx" | "research" {
  return parsed.kind;
}
