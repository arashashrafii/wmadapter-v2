import type { Express } from "express";

import type { AppContext } from "../context";
import { HttpError } from "../../../validation";
import { redact } from "../../../security";
import { completedChatResponse, resolveRequestOrigin, sse } from "../../http/helpers";
import { DomDriftReportError } from "../../routerV2";
import { ChallengeHoldExpiredError } from "../../resilience/challengeLinks";

/** Dashboard prompt playground (JSON + SSE), routed through the same engine. */
export function registerPlaygroundRoutes(app: Express, ctx: AppContext): void {
  const { store, router: gatewayRouter } = ctx;

  app.post("/admin/playground/chat", async (req, res) => {
    const body = (req.body ?? {}) as {
      model?: string;
      prompt?: string;
      enableTestTool?: boolean;
      taskHeader?: string;
      conversationId?: string;
      simulateChallenge?: boolean;
      simulateDomDrift?: boolean;
    };
    const model = String(body.model ?? "auto/smart");
    const prompt = String(body.prompt ?? "").trim();
    if (!prompt) throw new HttpError(400, "Prompt is required");

    const tools = body.enableTestTool
      ? [
          {
            type: "function",
            function: {
              name: "read_workspace_status",
              description: "Inspect gateway or file status",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
              },
            },
          },
        ]
      : undefined;

    try {
      const execRes = await gatewayRouter.executeChat({
        jobId: `chatcmpl-play-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
        idempotencyKey: null,
        client: "TestConsole",
        chat: {
          model,
          messages: [{ role: "user", content: prompt }],
          tools,
          tool_choice: tools ? "auto" : undefined,
          stream: false,
        },
        structuredOutput: null,
        conversationId: body.conversationId || `playground:${Date.now()}`,
        taskHeader: body.taskHeader || null,
        requestOriginUrl: resolveRequestOrigin(req),
        simulateChallenge: Boolean(body.simulateChallenge),
        simulateDomDrift: Boolean(body.simulateDomDrift),
      });

      res.json({
        id: execRes.jobId,
        model,
        resolvedProvider: execRes.resolvedProvider,
        resolvedModel: execRes.resolvedModel,
        latencyMs: execRes.latencyMs,
        classification: execRes.classification,
        distributionPolicy: execRes.distributionPolicy,
        fallbackHops: execRes.fallbackHops,
        domDriftHealReport: execRes.domDriftHealReport ?? null,
        content: execRes.result.content ?? "",
        toolCalls: execRes.result.tool_calls ?? null,
        rawMetadata: completedChatResponse(execRes.jobId, execRes.resolvedModel, execRes.result),
      });
    } catch (err) {
      if (err instanceof DomDriftReportError) {
        res.status(200).json({
          id: `chatcmpl-drift-${Date.now()}`,
          model,
          resolvedProvider: err.healReport.providerId,
          resolvedModel: model,
          latencyMs: 0,
          fallbackHops: [],
          domDriftPaused: true,
          domDriftHealReport: err.healReport,
          content: err.message,
          toolCalls: null,
        });
        return;
      }
      if (err instanceof ChallengeHoldExpiredError) {
        throw new HttpError(err.httpStatus, err.message);
      }
      throw err;
    }
  });

  app.post("/admin/playground/chat/stream", async (req, res) => {
    const body = (req.body ?? {}) as {
      model?: string;
      prompt?: string;
      enableTestTool?: boolean;
      taskHeader?: string;
      conversationId?: string;
      qwenTest?: boolean;
      simulateChallenge?: boolean;
      simulateDomDrift?: boolean;
    };
    const qwenTest = body.qwenTest === true;
    const qwen = store.get().webProviders.qwen_web;
    const simulateChallenge = Boolean(body.simulateChallenge);
    if (qwenTest) {
      if (!qwen.enabled) throw new HttpError(409, "Enable Qwen before testing chat.");
      if (!simulateChallenge && gatewayRouter.getBrowserDriver().mode !== "playwright") {
        throw new HttpError(503, "Live chat testing requires Chrome.");
      }
    }
    const model = qwenTest ? `qwen_web/${qwen.models[0] ?? "qwen-chat"}` : String(body.model ?? "auto/smart");
    const prompt = qwenTest ? "Reply with OK." : String(body.prompt ?? "").trim();
    if (!prompt) throw new HttpError(400, "Prompt is required");

    const tools = !qwenTest && body.enableTestTool
      ? [
          {
            type: "function",
            function: {
              name: "read_workspace_status",
              description: "Inspect gateway or file status",
              parameters: {
                type: "object",
                properties: { target: { type: "string" } },
                required: ["target"],
              },
            },
          },
        ]
      : undefined;

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "close");
    res.setHeader("X-Accel-Buffering", "no");

    const writeEvent = (eventName: string, data: unknown) => {
      if (!res.writableEnded) {
        res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`);
      }
    };

    const keepalive = setInterval(() => {
      if (!res.writableEnded) {
        res.write(`: heartbeat\n\n`);
      }
    }, 10_000);

    try {
      const execRes = await gatewayRouter.executeChat({
        jobId: `chatcmpl-play-${crypto.randomUUID().replace(/-/g, "").slice(0, 10)}`,
        idempotencyKey: null,
        client: "TestConsole",
        chat: {
          model,
          messages: [{ role: "user", content: prompt }],
          tools,
          tool_choice: tools ? "auto" : undefined,
          stream: true,
        },
        structuredOutput: null,
        conversationId: body.conversationId || `playground:${Date.now()}`,
        taskHeader: body.taskHeader || null,
        requestOriginUrl: resolveRequestOrigin(req),
        simulateChallenge,
        requireLiveWeb: qwenTest && !simulateChallenge,
        simulateDomDrift: Boolean(body.simulateDomDrift),
        onDomDrift: (report) => {
          writeEvent("dom_drift", report);
        },
        onChallengeLink: (info) => {
          writeEvent("challenge_link", {
            ...info,
            notice: `[WMAdapter] Human verification needed on ${info.providerName}. Open link to verify and auto-resume: ${info.challengeUrl}`,
          });
        },
      });

      clearInterval(keepalive);
      writeEvent("result", {
        id: execRes.jobId,
        model,
        resolvedProvider: execRes.resolvedProvider,
        resolvedModel: execRes.resolvedModel,
        latencyMs: execRes.latencyMs,
        classification: execRes.classification,
        distributionPolicy: execRes.distributionPolicy,
        fallbackHops: execRes.fallbackHops,
        domDriftHealReport: execRes.domDriftHealReport ?? null,
        content: execRes.result.content ?? "",
        toolCalls: execRes.result.tool_calls ?? null,
        rawMetadata: completedChatResponse(execRes.jobId, execRes.resolvedModel, execRes.result),
      });
    } catch (err) {
      clearInterval(keepalive);
      if (err instanceof DomDriftReportError) {
        writeEvent("error", {
          message: err.message,
          domDriftHealReport: err.healReport,
        });
      } else {
        writeEvent("error", {
          message: err instanceof Error ? err.message : "Playground stream failed",
          challengeUrl: err instanceof ChallengeHoldExpiredError ? err.challengeUrl : undefined,
        });
      }
    }

    if (!res.writableEnded) {
      res.write("event: done\ndata: [DONE]\n\n");
      res.end();
    }
  });

  /* -------------------------------------------------------------------------- */
  /* OpenAI-Compatible /v1/* Gateway Engine                                     */
  /* -------------------------------------------------------------------------- */
}
