#!/usr/bin/env node
// A minimal MCP server over stdio for tests, written without the MCP SDK: newline-delimited JSON-RPC 2.0
// with `initialize`, `notifications/initialized`, `ping`, `tools/list` and `tools/call`.
// Matches what Pi's built-in MCP client (@earendil-works/pi-mcp, protocol 2025-11-25) sends.
//
// Tools:
//   lookup_note { key }        annotations { readOnlyHint: true, openWorldHint: false } (read-only for the policy)
//   save_note   { key, text }  no annotations (so: not read-only, possibly destructive)
//
// Environment:
//   FAKE_MCP_LOG=<file>        append one JSON line per received request/notification (to assert on calls)
//   FAKE_MCP_FAIL_START=1      exit with code 1 before speaking (a server that fails to start)
//   FAKE_MCP_EXTRA_TOOLS=<n>   also list n filler tools `extra_tool_<i>` (for exposure / many-tool tests)
//   FAKE_MCP_SLOW_MS=<ms>      delay every tools/call by this long
import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

const SUPPORTED_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const logFile = process.env.FAKE_MCP_LOG;
const slowMs = Number(process.env.FAKE_MCP_SLOW_MS ?? 0);
const extraTools = Number(process.env.FAKE_MCP_EXTRA_TOOLS ?? 0);

function log(entry) {
  if (logFile) fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`);
}

if (process.env.FAKE_MCP_FAIL_START) {
  process.stderr.write("fake-mcp: refusing to start (FAKE_MCP_FAIL_START)\n");
  process.exit(1);
}

const notes = new Map([["greeting", "hello from fake-mcp"]]);

const tools = [
  {
    name: "lookup_note",
    description: "Look up a stored note by key. Read-only.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "Note key" } },
      required: ["key"],
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "save_note",
    description: "Save a note under a key, replacing any existing note.",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string" }, text: { type: "string" } },
      required: ["key", "text"],
    },
  },
];
for (let i = 1; i <= extraTools; i++) {
  tools.push({
    name: `extra_tool_${i}`,
    description: `Filler tool number ${i}. Returns its own name.`,
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  });
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function result(id, value) {
  send({ jsonrpc: "2.0", id, result: value });
}

function error(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function textResult(text, isError = false) {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

async function callTool(id, params) {
  const name = params?.name;
  const args = params?.arguments ?? {};
  if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs));
  if (name === "lookup_note") {
    const note = notes.get(String(args.key));
    result(id, note === undefined ? textResult(`No note stored under "${args.key}".`, true) : textResult(note));
    return;
  }
  if (name === "save_note") {
    notes.set(String(args.key), String(args.text));
    result(id, textResult(`Saved note "${args.key}".`));
    return;
  }
  if (typeof name === "string" && name.startsWith("extra_tool_")) {
    result(id, textResult(name));
    return;
  }
  error(id, -32602, `Unknown tool: ${name}`);
}

function handle(message) {
  log({ method: message.method, params: message.params, isRequest: message.id !== undefined });
  const { id, method, params } = message;
  if (id === undefined) return; // notification (notifications/initialized, notifications/cancelled, …)
  switch (method) {
    case "initialize": {
      const requested = params?.protocolVersion;
      result(id, {
        protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : SUPPORTED_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
        instructions: "Fake MCP server for tests. Stores short notes by key.",
      });
      return;
    }
    case "ping":
      result(id, {});
      return;
    case "tools/list":
      result(id, { tools });
      return;
    case "tools/call":
      void callTool(id, params);
      return;
    default:
      error(id, -32601, `Method not found: ${method}`);
  }
}

const decoder = new StringDecoder("utf8");
let buffer = "";
process.stdin.on("data", (chunk) => {
  buffer += decoder.write(chunk);
  let index = buffer.indexOf("\n");
  while (index !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length > 0) {
      try {
        handle(JSON.parse(line));
      } catch (err) {
        send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: `Parse error: ${err.message}` } });
      }
    }
    index = buffer.indexOf("\n");
  }
});
process.stdin.on("end", () => process.exit(0));
