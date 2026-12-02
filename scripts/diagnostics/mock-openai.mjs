#!/usr/bin/env node
/**
 * Minimal OpenAI-compatible provider used by the end-to-end diagnostics.
 *
 *   node scripts/diagnostics/mock-openai.mjs
 *
 * Endpoints:
 *   GET  /v1/models
 *   POST /v1/chat/completions   (JSON or SSE)
 *
 * The first turn can request a tool call so the gateway + client tool loop can
 * be verified without touching a real provider. Requests are logged (with keys
 * and message bodies redacted) to MOCK_LOG for inspection.
 */
import http from "node:http";
import fs from "node:fs";

const PORT = Number(process.env.MOCK_PORT || 18092);
const LOG = process.env.MOCK_LOG || "/tmp/mock-openai.log";
const MODELS = ["mock-coder", "mock-tools"];

function log(entry) {
  try {
    fs.appendFileSync(LOG, JSON.stringify(entry) + "\n");
  } catch {
    // Logging is diagnostic only.
  }
}

function sseChunk(res, payload) {
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

function completionChunk(id, delta, finish = null) {
  return {
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model: "mock-coder",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
}

/** Picks a write-like tool from the client's tool list and builds arguments. */
function buildToolCall(body) {
  const tools = Array.isArray(body.tools) ? body.tools : [];
  const write =
    tools.find((tool) => tool?.function?.name === "write") ??
    tools.find((tool) => /write|create_file/i.test(tool?.function?.name ?? ""));
  const name = write?.function?.name ?? tools[0]?.function?.name ?? null;
  if (!name) return null;
  const lastUser = [...(body.messages ?? [])].reverse().find((message) => message.role === "user");
  const text = String(lastUser?.content ?? "");
  const file = /named\s+([\w.-]+)/i.exec(text)?.[1] ?? "mock-output.txt";
  const content = /containing\s+(?:exactly\s+)?([^\s]+)/i.exec(text)?.[1] ?? "hello-from-mock";
  const properties = write?.function?.parameters?.properties ?? {};
  const args = write
    ? Object.keys(properties).includes("path")
      ? { path: file, content }
      : Object.keys(properties).includes("file_path")
        ? { file_path: file, content }
        : { filePath: file, content }
    : { command: `printf '%s' '${content}' > ${file}` };
  return { name, args };
}

const server = http.createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");

  if (req.url === "/v1/models") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: MODELS.map((id) => ({ id, object: "model" })) }));
    return;
  }

  if (req.url !== "/v1/chat/completions" || req.method !== "POST") {
    res.writeHead(404).end();
    return;
  }

  let body;
  try {
    body = JSON.parse(raw || "{}");
  } catch {
    res.writeHead(400).end();
    return;
  }
  const hasToolResult = (body.messages ?? []).some((message) => message.role === "tool");
  const tool = body.tools?.length && !hasToolResult ? buildToolCall(body) : null;
  log({
    model: body.model,
    stream: Boolean(body.stream),
    tools: (body.tools ?? []).map((entry) => entry?.function?.name).slice(0, 20),
    writeSchema:
      (body.tools ?? []).find((entry) => entry?.function?.name === "write")?.function?.parameters ?? null,
    hasToolResult,
    decidedTool: tool?.name ?? null,
  });

  const id = `chatcmpl-mock-${Date.now()}`;
  if (!body.stream) {
    const message = tool
      ? {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: `call_${Date.now()}`,
              type: "function",
              function: { name: tool.name, arguments: JSON.stringify(tool.args) },
            },
          ],
        }
      : { role: "assistant", content: hasToolResult ? "DONE" : "OK from mock provider." };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: body.model ?? "mock-coder",
        choices: [{ index: 0, message, finish_reason: tool ? "tool_calls" : "stop" }],
      }),
    );
    return;
  }

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  if (tool) {
    sseChunk(res, completionChunk(id, { role: "assistant", content: "" }));
    sseChunk(
      res,
      completionChunk(id, {
        tool_calls: [
          {
            index: 0,
            id: `call_${Date.now()}`,
            type: "function",
            function: { name: tool.name, arguments: JSON.stringify(tool.args) },
          },
        ],
      }),
    );
    sseChunk(res, completionChunk(id, {}, "tool_calls"));
  } else {
    const text = hasToolResult ? "DONE" : "OK from mock provider.";
    for (const word of text.split(" ")) {
      sseChunk(res, completionChunk(id, { content: word + " " }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    sseChunk(res, completionChunk(id, {}, "stop"));
  }
  res.write("data: [DONE]\n\n");
  res.end();
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`mock OpenAI provider on http://127.0.0.1:${PORT}/v1`);
});
