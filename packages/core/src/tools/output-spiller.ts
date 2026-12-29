import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export interface ToolOutputLimits {
  maxBytes?: number;
  maxLines?: number;
  headLines?: number;
  tailLines?: number;
}

export interface SpillResult {
  text: string;
  spilled: boolean;
  spilledPath?: string;
  totalBytes: number;
  totalLines: number;
}

const DEFAULT_MAX_BYTES = 8192;
const DEFAULT_MAX_LINES = 120;
const DEFAULT_HEAD_LINES = 30;
const DEFAULT_TAIL_LINES = 20;

export function spillToolOutputIfNeeded(params: {
  homeDir: string;
  toolName: string;
  content: string;
  limits?: ToolOutputLimits;
}): SpillResult {
  const maxBytes = params.limits?.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxLines = params.limits?.maxLines ?? DEFAULT_MAX_LINES;
  const headLines = params.limits?.headLines ?? Math.min(DEFAULT_HEAD_LINES, Math.max(2, Math.floor(maxLines / 3)));
  const tailLines = params.limits?.tailLines ?? Math.min(DEFAULT_TAIL_LINES, Math.max(2, Math.floor(maxLines / 4)));

  const totalBytes = Buffer.byteLength(params.content, "utf8");
  const lines = params.content.split(/\r?\n/);
  const totalLines = lines.length;

  if (totalBytes <= maxBytes && totalLines <= maxLines) {
    return {
      text: params.content,
      spilled: false,
      totalBytes,
      totalLines
    };
  }

  const spillDir = path.join(params.homeDir, "scratch", "tool-outputs");
  fs.mkdirSync(spillDir, { recursive: true });
  const safeTool = params.toolName.replace(/[^a-z0-9_-]+/gi, "_");
  const fileName = `${safeTool}-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.log`;
  const spilledPath = path.join(spillDir, fileName);
  fs.writeFileSync(spilledPath, params.content, "utf8");

  let preview: string;
  if (totalLines > headLines + tailLines + 1) {
    const head = lines.slice(0, headLines).join("\n");
    const tail = lines.slice(totalLines - tailLines).join("\n");
    const omittedLines = totalLines - headLines - tailLines;
    preview = [
      head,
      `\n... [Output spilled: ${totalBytes} bytes, ${totalLines} lines (${omittedLines} middle lines omitted). Full output saved to: ${spilledPath}] ...\n`,
      tail
    ].join("\n");
  } else {
    // Single or few very long lines: take head and tail byte slices
    const sliceChars = Math.max(128, Math.floor(maxBytes / 3));
    const head = params.content.slice(0, sliceChars);
    const tail = params.content.slice(Math.max(sliceChars, params.content.length - sliceChars));
    preview = [
      head,
      `\n... [Output spilled: ${totalBytes} bytes, ${totalLines} lines. Full output saved to: ${spilledPath}] ...\n`,
      tail
    ].join("\n");
  }

  return {
    text: preview,
    spilled: true,
    spilledPath,
    totalBytes,
    totalLines
  };
}
