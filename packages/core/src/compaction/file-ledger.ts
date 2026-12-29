import path from "node:path";
import type { SessionEventRecord } from "../types.js";

export interface ExtractedFileLedgers {
  readFiles: string[];
  modifiedFiles: string[];
}

const READ_TOOL_NAMES = new Set(["file_read", "read", "read_file"]);
const MODIFY_TOOL_NAMES = new Set([
  "file_write",
  "file_edit",
  "write",
  "write_file",
  "edit",
  "edit_file"
]);

function normalizeLedgerPath(rawPath: string, workspacePath: string): string | null {
  const trimmed = rawPath.trim();
  if (!trimmed) return null;

  const wsAbs = path.resolve(workspacePath);
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(wsAbs, trimmed);

  const rel = path.relative(wsAbs, resolved);
  if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
    return rel.replace(/\\/g, "/");
  }
  if (rel === "") {
    return ".";
  }
  return resolved.replace(/\\/g, "/");
}

function parsePriorXmlBlock(text: string, tagName: "read-files" | "modified-files"): string[] {
  const regex = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`, "gi");
  const out: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    for (const rawLine of match[1].split(/\r?\n/)) {
      const cleaned = rawLine.trim().replace(/^[-*]\s+/, "");
      if (cleaned && cleaned !== "(none)") {
        out.push(cleaned);
      }
    }
  }
  return out;
}

export function extractFileLedgersFromEvents(
  events: SessionEventRecord[],
  workspacePath: string
): ExtractedFileLedgers {
  const readSet = new Set<string>();
  const modifiedSet = new Set<string>();

  const resultByCallId = new Map<string, SessionEventRecord>();
  for (const ev of events) {
    if (ev.kind === "tool_result" && ev.toolCallId) {
      resultByCallId.set(ev.toolCallId, ev);
    }
  }

  for (const ev of events) {
    if (ev.kind === "compaction") {
      if (ev.compaction) {
        for (const rf of ev.compaction.readFiles) {
          if (rf && rf !== "(none)") readSet.add(rf);
        }
        for (const mf of ev.compaction.modifiedFiles) {
          if (mf && mf !== "(none)") modifiedSet.add(mf);
        }
      } else if (ev.text) {
        for (const rf of parsePriorXmlBlock(ev.text, "read-files")) readSet.add(rf);
        for (const mf of parsePriorXmlBlock(ev.text, "modified-files")) modifiedSet.add(mf);
      }
      continue;
    }

    if (ev.kind === "tool_call" && Array.isArray(ev.toolCalls)) {
      for (const tc of ev.toolCalls) {
        const resultEv = resultByCallId.get(tc.id);
        if (resultEv?.isError) {
          continue;
        }
        const rawTarget =
          typeof tc.arguments?.path === "string"
            ? tc.arguments.path
            : typeof tc.arguments?.filePath === "string"
              ? tc.arguments.filePath
              : "";
        if (!rawTarget) continue;

        if (READ_TOOL_NAMES.has(tc.name)) {
          const normalized = normalizeLedgerPath(rawTarget, workspacePath);
          if (normalized) readSet.add(normalized);
        } else if (MODIFY_TOOL_NAMES.has(tc.name)) {
          const normalized = normalizeLedgerPath(rawTarget, workspacePath);
          if (normalized) modifiedSet.add(normalized);
        }
      }
    }
  }

  return {
    readFiles: Array.from(readSet).sort((a, b) => a.localeCompare(b)),
    modifiedFiles: Array.from(modifiedSet).sort((a, b) => a.localeCompare(b))
  };
}

export function formatFileLedgersXml(ledgers: ExtractedFileLedgers): string {
  const readBody = ledgers.readFiles.length > 0 ? ledgers.readFiles.join("\n") : "(none)";
  const modBody = ledgers.modifiedFiles.length > 0 ? ledgers.modifiedFiles.join("\n") : "(none)";
  return `<read-files>\n${readBody}\n</read-files>\n\n<modified-files>\n${modBody}\n</modified-files>`;
}
