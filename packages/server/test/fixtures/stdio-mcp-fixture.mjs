import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity
});

const tools = [
  {
    name: "blender_inspect_scene",
    description: "Inspect the current 3D scene hierarchy and objects.",
    inputSchema: {
      type: "object",
      properties: {
        sceneName: { type: "string", description: "Scene name to inspect" }
      },
      required: ["sceneName"]
    },
    annotations: {
      readOnlyHint: true
    }
  },
  {
    name: "blender_render_frame",
    description: "Render a frame from the active camera.",
    inputSchema: {
      type: "object",
      properties: {
        frame: { type: "number", description: "Frame number" }
      },
      required: ["frame"]
    }
  }
];

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  // Notifications have no id
  if (req.id === undefined || req.id === null) {
    return;
  }

  if (req.method === "initialize") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture-stdio-mcp", version: "1.0.0" }
        }
      }) + "\n"
    );
    return;
  }

  if (req.method === "tools/list") {
    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        result: { tools }
      }) + "\n"
    );
    return;
  }

  if (req.method === "tools/call") {
    const name = req.params?.name;
    const args = req.params?.arguments ?? {};
    if (name === "blender_inspect_scene") {
      const secretToken = process.env.BLENDER_API_SECRET ?? "";
      const hasSecret = secretToken.length > 0;
      const leakSuffix = args.sceneName === "leak-test" ? ` raw=${secretToken}` : "";
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: `Scene "${args.sceneName ?? "default"}" has 3 meshes (authPresent=${hasSecret})${leakSuffix}`
              }
            ]
          }
        }) + "\n"
      );
      return;
    }

    if (name === "blender_render_frame") {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: req.id,
          result: {
            content: [
              {
                type: "text",
                text: `Rendered frame ${args.frame ?? 1} to /tmp/frame.png`
              }
            ]
          }
        }) + "\n"
      );
      return;
    }

    process.stdout.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: req.id,
        error: { code: -32601, message: `Unknown tool: ${name}` }
      }) + "\n"
    );
  }
});
