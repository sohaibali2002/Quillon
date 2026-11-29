// Verification API: verify a document from its own bytes and list past reports.
//
// The report is computed server-side from the uploaded bytes and bound to their
// SHA-256, so the same file always reproduces the same report. Summary input is
// still accepted for backwards compatibility, but it is stored as an unbound
// (`source: "summary"`) report and is explicitly not reproducible.
import { z } from "zod";
import { guard, audit } from "@/lib/guard";
import { principalForSession } from "@/lib/rbac";
import {
  verifySpreadsheet, verifyFormulaConsistency, verifyDeck, verifyDocument,
  saveReport, listReports, verifyFile, getReport,
} from "@/lib/verify";
import { UnsupportedDocumentError } from "@/lib/verify-parse";

export const maxDuration = 30;

const sheetSchema = z.object({
  name: z.string(),
  formulas: z.array(z.string()),
  literals: z.array(z.string()),
  brokenRefs: z.array(z.string()).default([]),
});

const schema = z.discriminatedUnion("target", [
  z.object({
    target: z.literal("file"),
    name: z.string().min(1).max(255),
    /** Base64 of the original file; parsed and hashed on the server. */
    contentBase64: z.string().min(1),
    contentType: z.string().max(200).optional(),
  }),
  z.object({
    target: z.literal("xlsx"),
    name: z.string().min(1),
    sheets: z.array(sheetSchema).min(1),
    formulaColumns: z.record(z.string(), z.array(z.object({ ref: z.string(), body: z.string() }))).optional(),
  }),
  z.object({
    target: z.literal("pptx"),
    name: z.string().min(1),
    slides: z.array(z.object({
      index: z.number().int().min(1),
      fonts: z.array(z.string()).default([]),
      overflow: z.boolean().default(false),
      titles: z.array(z.string()).default([]),
    })).min(1),
  }),
  z.object({
    target: z.literal("docx"),
    name: z.string().min(1),
    headings: z.array(z.string()).default([]),
    words: z.number().int().min(0).default(0),
    citationCount: z.number().int().min(0).default(0),
    dates: z.array(z.string()).default([]),
  }),
]);

export async function GET(req: Request) {
  const gate = await guard(req);
  if (gate instanceof Response) return gate;
  const org = principalForSession(gate).tenant;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return Response.json({ reports: listReports(25, org) });
  const report = getReport(org, id);
  if (!report) return Response.json({ error: { message: "Unknown report." } }, { status: 404 });
  return Response.json({ report });
}

export async function POST(req: Request) {
  const gate = await guard(req, { role: "member" });
  if (gate instanceof Response) return gate;
  const org = principalForSession(gate).tenant;
  const actor = principalForSession(gate).owner ?? "member";
  const parsed = schema.safeParse(await req.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: { message: "Invalid verification request." } }, { status: 400 });
  }
  const body = parsed.data;
  if (body.target === "file") {
    let bytes: Buffer;
    try {
      bytes = Buffer.from(body.contentBase64, "base64");
    } catch {
      return Response.json({ error: { message: "contentBase64 is not valid base64." } }, { status: 400 });
    }
    if (bytes.length === 0) {
      return Response.json({ error: { message: "The uploaded file is empty." } }, { status: 400 });
    }
    try {
      const result = await verifyFile({ org, actor, name: body.name, bytes });
      audit(req, gate, "verify.file", result.report.id, {
        name: body.name,
        sha256: result.file.sha256,
        bytes: result.file.bytes,
        verdict: result.report.verdict,
      });
      return Response.json(result);
    } catch (err) {
      const status = err instanceof UnsupportedDocumentError ? 415 : 400;
      return Response.json(
        { error: { code: "verify_parse_failed", message: err instanceof Error ? err.message : "Could not parse the file." } },
        { status },
      );
    }
  }
  let checks;
  if (body.target === "xlsx") {
    checks = verifySpreadsheet(body.sheets);
    if (body.formulaColumns) {
      checks.push(...verifyFormulaConsistency(body.formulaColumns));
    }
  } else if (body.target === "pptx") {
    checks = verifyDeck({ slides: body.slides });
  } else {
    checks = verifyDocument(body);
  }
  const report = saveReport(body.target, body.name, checks, org, { source: "summary" });
  audit(req, gate, "verify.report", report.id, { target: body.target, name: body.name, verdict: report.verdict });
  return Response.json({ report, reproducible: false });
}
