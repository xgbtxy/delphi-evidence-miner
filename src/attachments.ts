import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { EvidenceFileAttachment, FileCheckResult, QuantDataPoint } from "./types.js";

/**
 * Exact file formats accepted by `POST https://delphi.fyi/v1/submissions`
 * per `@gensyn-ai/gensyn-delphi-sdk@2.6.2` (`SubmitEvidenceParams.files`) and OpenAPI 3.1.0:
 * PNG, JPEG, WebP, PDF, TXT, DOC, DOCX, CSV; 10 MB in total; 20 pages per PDF.
 */
export const EXTENSION_TO_MIME: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".csv": "text/csv",
};

export const ALLOWED_ATTACHMENT_MIMES: ReadonlySet<string> = new Set(
  Object.values(EXTENSION_TO_MIME),
);

export const MAX_TOTAL_ATTACHMENT_BYTES = 10 * 1024 * 1024; // 10 MB total across all files
export const MAX_PDF_PAGES = 20;

const TEXT_INSPECTABLE_MIMES = new Set(["text/plain", "text/csv"]);

/**
 * Per Delphi official `skill.md`:
 * "If a submission gets an HTML 403 page instead of JSON, a firewall refused the upload,
 * usually because an attached file contains SQL-like text."
 */
const WAF_SQL_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "UNION SELECT", re: /\bUNION\s+(?:ALL\s+)?SELECT\b/i },
  { label: "SELECT ... FROM", re: /\bSELECT\s+[\w*,\s.`'"]{1,160}\s+FROM\s+[a-zA-Z_][\w.]*/i },
  { label: "INSERT INTO", re: /\bINSERT\s+INTO\s+[a-zA-Z_][\w.]*\s*\(/i },
  { label: "DROP TABLE/DATABASE", re: /\bDROP\s+(?:TABLE|DATABASE)\s+[a-zA-Z_]/i },
  { label: "DELETE FROM", re: /\bDELETE\s+FROM\s+[a-zA-Z_][\w.]*\s+WHERE\b/i },
  { label: "CREATE/ALTER/TRUNCATE TABLE", re: /\b(?:CREATE|ALTER|TRUNCATE)\s+TABLE\s+[a-zA-Z_]/i },
  { label: "HTML <script> tag", re: /<script\b[^>]*>/i },
];

export function resolveMimeTypeFromFilename(filename: string): string | null {
  const ext = extname(filename).toLowerCase();
  return EXTENSION_TO_MIME[ext] ?? null;
}

/**
 * Counts PDF `/Type /Page` dictionary objects (excluding `/Type /Pages` tree nodes).
 * Returns undefined if no uncompressed page markers are visible (e.g. compressed object stream without `/Count`),
 * or reads the root `/Pages` `/Count N` fallback when `/Type /Page` objects are compressed.
 */
export function countPdfPages(bytes: Uint8Array): number | undefined {
  const latin1 = Buffer.from(bytes).toString("latin1");
  if (!latin1.startsWith("%PDF-")) {
    return undefined;
  }
  const pageMatches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  if (pageMatches && pageMatches.length > 0) {
    return pageMatches.length;
  }
  const pagesNodeCounts = [...latin1.matchAll(/\/Type\s*\/Pages\b[\s\S]{0,240}?\/Count\s+(\d+)/g)]
    .map((m) => Number(m[1]))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (pagesNodeCounts.length > 0) {
    return Math.max(...pagesNodeCounts);
  }
  return undefined;
}

export function detectSqlLikeFirewallTrigger(text: string): string | null {
  for (const pat of WAF_SQL_PATTERNS) {
    if (pat.re.test(text)) {
      return pat.label;
    }
  }
  return null;
}

export async function loadAttachmentFile(filePath: string): Promise<EvidenceFileAttachment> {
  const trimmed = filePath.trim();
  if (!trimmed) {
    throw new Error("Attachment file path cannot be empty.");
  }

  const info = await stat(trimmed);
  if (!info.isFile()) {
    throw new Error(`Attachment path "${trimmed}" is not a regular file.`);
  }

  const name = basename(trimmed);
  const contentType = resolveMimeTypeFromFilename(name);
  if (!contentType) {
    const allowedExts = Object.keys(EXTENSION_TO_MIME).join(", ");
    throw new Error(
      `Unsupported attachment extension for "${name}". Delphi accepts only: ${allowedExts}.`,
    );
  }

  const buf = await readFile(trimmed);
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const pdfPageCount = contentType === "application/pdf" ? countPdfPages(buf) : undefined;
  const textSample = TEXT_INSPECTABLE_MIMES.has(contentType)
    ? buf.subarray(0, Math.min(buf.byteLength, 256_000)).toString("utf8")
    : undefined;

  // Use Web File (subclass of Blob in Node >=20) so FormData.append("files", blob) inside
  // @gensyn-ai/gensyn-delphi-sdk preserves both filename and Content-Type in multipart headers.
  const fileBlob: Blob = new File([buf], name, { type: contentType });

  return {
    name,
    contentType,
    sizeBytes: buf.byteLength,
    sourcePath: trimmed,
    blob: fileBlob,
    pdfPageCount,
    sha256,
    textPreview: textSample,
  };
}

export async function loadAttachmentFiles(filePaths: string[]): Promise<EvidenceFileAttachment[]> {
  const results: EvidenceFileAttachment[] = [];
  for (const p of filePaths) {
    results.push(await loadAttachmentFile(p));
  }
  return results;
}

function escapeCsvCell(raw: string | number | boolean | undefined): string {
  if (raw === undefined) return "";
  let str = String(raw).replace(/\r?\n/g, " ").trim();
  if (/^[=+@]/.test(str) || (/^-/.test(str) && !/^-\d+(?:\.\d+)?%?$/.test(str))) {
    str = `'${str}`;
  }
  if (/[",]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

const MAX_CSV_SNAPSHOT_BYTES = 3800;

/**
 * Generates an in-memory, WAF-safe, judge-visible (`<4 KB`) `.csv` EvidenceFileAttachment
 * from quantitative dataPoints so decisive primary figures sit at line 1 without disk orphans.
 */
export function buildCsvSnapshotAttachment(
  filename: string,
  dataPoints: readonly QuantDataPoint[],
): EvidenceFileAttachment {
  if (dataPoints.length === 0) {
    throw new Error("buildCsvSnapshotAttachment requires at least 1 quantitative data point");
  }
  const safeName = filename.toLowerCase().endsWith(".csv") ? basename(filename) : `${basename(filename)}.csv`;
  const header = "observed_at,metric_label,value,unit,threshold,derived,source_url";
  const lines = [header];
  let currentBytes = Buffer.byteLength(`${header}\n`, "utf8");
  for (const dp of dataPoints) {
    const row = [
      escapeCsvCell(dp.observedAt),
      escapeCsvCell(dp.label),
      escapeCsvCell(dp.value),
      escapeCsvCell(dp.unit),
      escapeCsvCell(dp.threshold),
      escapeCsvCell(dp.derived === true ? "true" : "false"),
      escapeCsvCell(dp.sourceUrl),
    ].join(",");
    const rowBytes = Buffer.byteLength(`${row}\n`, "utf8");
    if (lines.length > 1 && currentBytes + rowBytes > MAX_CSV_SNAPSHOT_BYTES) break;
    lines.push(row);
    currentBytes += rowBytes;
  }
  const csvText = `${lines.join("\n")}\n`;
  const buf = Buffer.from(csvText, "utf8");
  const sha256 = createHash("sha256").update(buf).digest("hex");
  const blob: Blob = new File([buf], safeName, { type: "text/csv" });
  return {
    name: safeName,
    contentType: "text/csv",
    sizeBytes: buf.byteLength,
    blob,
    sha256,
    textPreview: csvText,
  };
}

export function validateAttachments(files: EvidenceFileAttachment[]): {
  checks: FileCheckResult[];
  errors: string[];
  warnings: string[];
  totalBytes: number;
} {
  const checks: FileCheckResult[] = [];
  const errors: string[] = [];
  const warnings: string[] = [];
  let totalBytes = 0;

  for (const f of files) {
    totalBytes += f.sizeBytes;
    const reasons: string[] = [];

    if (!f.name || !f.name.trim()) {
      reasons.push("Missing filename");
    }
    if (!ALLOWED_ATTACHMENT_MIMES.has(f.contentType)) {
      reasons.push(
        `MIME type "${f.contentType}" is not accepted by Delphi (allowed: ${[...ALLOWED_ATTACHMENT_MIMES].join(", ")})`,
      );
    }
    if (f.sizeBytes <= 0) {
      reasons.push("File is empty (0 bytes)");
    }
    if (f.sizeBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
      reasons.push(
        `File size ${(f.sizeBytes / (1024 * 1024)).toFixed(2)} MB exceeds Delphi 10 MB total limit`,
      );
    }
    if (f.contentType === "application/pdf") {
      if (f.pdfPageCount !== undefined && f.pdfPageCount > MAX_PDF_PAGES) {
        reasons.push(
          `PDF has ${f.pdfPageCount} pages, exceeding Delphi maximum of ${MAX_PDF_PAGES} pages per PDF`,
        );
      }
    }
    if (f.textPreview) {
      const sqlTrigger = detectSqlLikeFirewallTrigger(f.textPreview);
      if (sqlTrigger) {
        reasons.push(
          `Attached text/CSV contains SQL-like pattern (${sqlTrigger}) which triggers Delphi's WAF HTML 403 block; summarize key facts in note instead`,
        );
      }
    }
    if (f.sizeBytes > 64_000 && TEXT_INSPECTABLE_MIMES.has(f.contentType)) {
      warnings.push(
        `Attachment "${f.name}" is ${(f.sizeBytes / 1024).toFixed(1)} KB; Delphi OpenAPI notes "Only the first part of a long document or page is read" — ensure decisive facts appear near the top.`,
      );
    }

    const valid = reasons.length === 0;
    if (!valid) {
      errors.push(`Attachment "${f.name}" failed validation: ${reasons.join("; ")}`);
    }
    checks.push({
      name: f.name,
      contentType: f.contentType,
      sizeBytes: f.sizeBytes,
      valid,
      pdfPageCount: f.pdfPageCount,
      reason: valid ? undefined : reasons.join("; "),
    });
  }

  if (files.length > 1 && totalBytes > MAX_TOTAL_ATTACHMENT_BYTES) {
    errors.push(
      `Combined attachment size ${(totalBytes / (1024 * 1024)).toFixed(2)} MB exceeds Delphi 10 MB total submission cap.`,
    );
  }

  return { checks, errors, warnings, totalBytes };
}
