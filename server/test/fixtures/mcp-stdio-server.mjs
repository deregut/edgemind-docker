// Tiny stdio MCP server for tests: newline-delimited JSON-RPC on stdin/stdout.
// Tools: echo { text }, env (returns this process's environment), fail (isError result), ping_client (server→client ping).
import { createInterface } from "node:readline";

const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
process.stdout.write("this line is not JSON and must be ignored\n");
process.stderr.write("fixture server started\n");

const tools = [
  { name: "echo", description: "Echo text", inputSchema: { type: "object", properties: { text: { type: "string" } } }, annotations: { readOnlyHint: true } },
  { name: "env", description: "Show environment", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "fail", description: "Always fails", inputSchema: { type: "object", properties: {} } },
];
let initialized = false;
let pid = process.pid;

createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  if (m.method === "notifications/initialized") {
    initialized = true;
    send({ jsonrpc: "2.0", id: "srv-1", method: "ping" }); // server→client request: the client must answer {}
    return;
  }
  if (m.id === "srv-1") return; // the client's answer to our ping
  if (m.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: m.id, result });
  switch (m.method) {
    case "initialize":
      return reply({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "stdio-fixture", version: "1.0" }, instructions: "Fixture over stdio" });
    case "tools/list":
      return reply({ tools });
    case "tools/call": {
      const { name, arguments: args } = m.params ?? {};
      if (name === "echo") return reply({ content: [{ type: "text", text: `echo:${args?.text ?? ""} (initialized=${initialized}, pid=${pid})` }] });
      if (name === "env") return reply({ content: [{ type: "text", text: JSON.stringify(process.env) }] });
      if (name === "fail") return reply({ content: [{ type: "text", text: "boom" }], isError: true });
      return send({ jsonrpc: "2.0", id: m.id, error: { code: -32602, message: `Unknown tool ${name}` } });
    }
    default:
      return send({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "method not found" } });
  }
});
