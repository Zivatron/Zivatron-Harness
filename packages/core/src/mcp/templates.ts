import type { BuiltInMcpTemplateId, McpServerConfig } from "./types.js";

export const BUILTIN_MCP_TEMPLATES: ReadonlyArray<McpServerConfig> = [
  {
    id: "playwright-mcp",
    name: "Playwright MCP",
    description:
      "Automate real web browsers, navigate pages, click elements, fill forms, and capture screenshots via Playwright.",
    transport: "stdio",
    enabled: false,
    isBuiltInTemplate: true,
    templateId: "playwright-mcp",
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", "@playwright/mcp@latest"],
    auth: { type: "none" }
  },
  {
    id: "chrome-devtools-mcp",
    name: "Chrome DevTools MCP",
    description:
      "Inspect live Chrome tabs, DOM, console logs, network requests, and performance traces via Chrome DevTools Protocol.",
    transport: "stdio",
    enabled: false,
    isBuiltInTemplate: true,
    templateId: "chrome-devtools-mcp",
    command: process.platform === "win32" ? "npx.cmd" : "npx",
    args: ["-y", "chrome-devtools-mcp@latest"],
    auth: { type: "none" }
  }
];

export function isBuiltInMcpTemplateId(id: string): id is BuiltInMcpTemplateId {
  return id === "playwright-mcp" || id === "chrome-devtools-mcp";
}
