import type { Tool as PiTool } from "@earendil-works/pi-ai";

export function getMcpDiscoveryToolDefinitions(): PiTool[] {
  return [
    {
      name: "search_mcp_tools",
      description:
        "Search available tools across enabled external MCP Servers by keyword or server name without modifying the frozen system prompt prefix.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Keyword or capability description to search for."
          },
          serverId: {
            type: "string",
            description: "Optional MCP server ID or name to restrict search."
          }
        },
        required: ["query"],
        additionalProperties: false
      } as PiTool["parameters"]
    },
    {
      name: "activate_mcp",
      description:
        "Activate an enabled external MCP Server mid-session and append its tool schemas at the end of the active tool list without rewriting the frozen system prompt prefix.",
      parameters: {
        type: "object",
        properties: {
          server: {
            type: "string",
            description: "Exact ID or name of the MCP Server to activate."
          }
        },
        required: ["server"],
        additionalProperties: false
      } as PiTool["parameters"]
    }
  ];
}
