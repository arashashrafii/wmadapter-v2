import crypto from "node:crypto";
import type { Express, Request, Response } from "express";

import type { AppContext } from "../context";
import { authorizeGateway } from "../../http/auth";
import {
  completedChatResponse,
  defaultGatewayCaps,
  requestFingerprint,
  resolveRequestOrigin,
  sendJobStatus,
  sse,
} from "../../http/helpers";
import { HttpError, validateChat } from "../../../validation";
import { mediaNotSupported } from "../../http/media";
import {
  type ChatRequest,
  normalizeQwenImageSize,
  normalizeStructuredOutput,
  QWEN_IMAGE_MODEL,
  qwenImageAspectForSize,
  STRUCTURED_OUTPUT_INVALID,
  type StructuredOutputSpec,
  validateStructuredOutput,
} from "../../../contract";
import { fallbackConversationId, isTitleRequest, localTitle } from "../../../providers";
import { classifyTask } from "../../routing/taskClassifier";
import { detectClientFromHeaders } from "../../providersV2";
import { JobIdempotencyConflict } from "../../../jobs";
import { errorEnvelope, providerFailureHttpError } from "../../http/errors";
import { type WebProviderId, WEB_PROVIDER_IDS } from "../../store";
import { ConversationStateConflict, GatewayState, UnknownResponseId } from "../../../state";
import type { InferenceJob } from "../../../jobs";
import type { RoutedExecutionResult } from "../../routerV2";
import { ChallengeHoldExpiredError } from "../../resilience/challengeLinks";
import { BreakerOpenError, DomDriftError } from "../../resilience";

/**
 * OpenAI-compatible surface: model catalog, chat/responses/completions, async
 * jobs and image generation. Everything funnels through the same router, so
 * provider selection, resilience and streaming behave identically for all
 * clients.
 */
export function registerOpenAIRoutes(app: Express, ctx: AppContext): void {
  const { config, store, resilience, router: gatewayRouter, state: responseState, jobs: inferenceJobs } = ctx;

  app.get("/v1/models", (req, res) => {
    authorizeGateway(store, req);
    const models = gatewayRouter.getAvailableModels();
    res.json({
      object: "list",
      data: models.map((m) => ({
        id: m.id,
        object: "model",
        created: 0,
        owned_by: m.providerId,
        provider: m.providerId,
        tos_class: m.tosClass,
      })),
    });
  });

  function idempotencyKeyFrom(req: Request): string | null {
    return (
      (typeof req.headers["idempotency-key"] === "string" && req.headers["idempotency-key"]) ||
      (typeof req.headers["x-wmadapter-request-key"] === "string" &&
        req.headers["x-wmadapter-request-key"]) ||
      null
    );
  }

  /** Maps a failed job error to the public HTTP contract, preserving typed errors. */
  function throwJobFailure(err: unknown): never {
    if (err instanceof ChallengeHoldExpiredError) {
      throw new HttpError(err.httpStatus, err.message);
    }
    throw providerFailureHttpError(err);
  }

  async function handleChatCompletion(req: Request, res: Response, payload: ChatRequest): Promise<void> {
    authorizeGateway(store, req);
    const requestId = `chatcmpl-${crypto.randomUUID().replace(/-/g, "")}`;
    const model = payload.model || "auto/coding-free";
    const caps = defaultGatewayCaps(config);
    validateChat({ ...payload, model }, caps, config.limits.max_input_chars, {
      allowMaxTokens: true,
    });

    let structuredOutput: StructuredOutputSpec | null = null;
    try {
      structuredOutput = normalizeStructuredOutput(payload.response_format);
    } catch (err) {
      throw new HttpError(400, err instanceof Error ? err.message : "Invalid response_format");
    }
    if (structuredOutput && payload.tools && payload.tools.length > 0) {
      throw new HttpError(400, "Structured output with tools is not supported");
    }

    const client = detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>);
    const titleReq = isTitleRequest(payload.messages);
    // Implicit isolation (#45): the browser tab layer receives the same
    // stable identity resolved here — explicit conversation_id, else user,
    // else the fallback hash of the first non-empty user message. A random
    // per-request id (no user anchor: system-only / empty user) is NOT a
    // tab identity, so those requests keep the driver's default page
    // instead of minting an orphan tab per request; title requests are
    // answered locally below and never dispatch to a tab at all.
    let conversationId = payload.conversation_id || payload.user || null;
    let tabConversationId: string | undefined;
    if (!conversationId) {
      const implicitId = fallbackConversationId(payload.messages);
      conversationId = implicitId ?? `auto:${crypto.randomUUID().replace(/-/g, "")}`;
      tabConversationId = implicitId ?? undefined;
    } else {
      tabConversationId = conversationId.trim() || undefined;
    }
    if (titleReq) tabConversationId = undefined;

    const idempotencyKey = idempotencyKeyFrom(req);

    const taskHeader =
      typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;
    const simulateChallenge =
      String(req.headers["x-wmadapter-simulate-challenge"] ?? "").toLowerCase() === "true";
    const requestOriginUrl = resolveRequestOrigin(req);

    const created = Math.floor(Date.now() / 1000);
    const makeChunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
      id: requestId,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
    });

    let streamReadyForLiveWrites = false;
    const bufferedChallengeNotices: Array<{
      providerName: string;
      challengeUrl: string;
    }> = [];

    const emitChallengeNoticeToSse = (info: { providerName: string; challengeUrl: string }) => {
      const notice = `[WMAdapter] Human verification needed on ${info.providerName}. Open link to verify and auto-resume: ${info.challengeUrl}`;
      res.write(sse(makeChunk({ reasoning_content: `${notice}\n` })));
      if (store.get().settings.challengeEmitContentNote) {
        res.write(sse(makeChunk({ content: `${notice}\n\n` })));
      }
    };

    let job: InferenceJob<RoutedExecutionResult>;
    try {
      const createdJob = inferenceJobs.create<RoutedExecutionResult>(
        requestId,
        model,
        requestFingerprint({ ...payload, model }),
        async () => {
          if (titleReq) {
            return {
              jobId: requestId,
              resolvedProvider: "local",
              resolvedModel: model,
              result: { content: localTitle(payload.messages), finish_reason: "stop" },
              latencyMs: 1,
              fallbackHops: [],
              classification: classifyTask({
                requestedModel: model,
                messages: payload.messages,
                client,
                endpoint: "chat",
                taskHeader,
              }),
              distributionPolicy: null,
              budget: { promptChars: 0, budgetChars: null, truncatedChars: 0 },
            };
          }
          const exec = await gatewayRouter.executeChat({
            jobId: requestId,
            idempotencyKey,
            client,
            chat: { ...payload, model },
            structuredOutput,
            conversationId,
            tabConversationId,
            taskHeader,
            requestOriginUrl,
            simulateChallenge,
            onChallengeLink: payload.stream
              ? (info) => {
                  if (streamReadyForLiveWrites && !res.writableEnded) {
                    emitChallengeNoticeToSse(info);
                  } else {
                    bufferedChallengeNotices.push(info);
                  }
                }
              : undefined,
          });
          if (structuredOutput) {
            // Web turns already had their single bounded repair inside the
            // router; anything still invalid here (e.g. a native API provider
            // reply) fails as 502 with the private validation detail suppressed.
            try {
              validateStructuredOutput(exec.result.content ?? "", structuredOutput);
            } catch {
              throw new HttpError(502, STRUCTURED_OUTPUT_INVALID);
            }
          }
          return exec;
        },
        idempotencyKey,
      );
      job = createdJob.job;
    } catch (err) {
      if (err instanceof JobIdempotencyConflict) {
        throw new HttpError(409, err.message);
      }
      throw err;
    }

    await new Promise((r) => setTimeout(r, 0));
    if (job.done && job.error !== undefined) {
      throwJobFailure(job.error);
    }

    const asyncHeader = String(req.headers["x-wmadapter-async"] ?? "").toLowerCase();
    if (asyncHeader === "1" || asyncHeader === "true" || asyncHeader === "yes") {
      if (job.done) {
        let exec: RoutedExecutionResult;
        try {
          exec = await job.wait();
        } catch (err) {
          throwJobFailure(err);
        }
        res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
        return;
      }
      sendJobStatus(config, res, req, job);
      return;
    }

    if (payload.stream) {
      res.status(200);
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "close");
      res.setHeader("X-Accel-Buffering", "no");

      res.write(sse(makeChunk({ role: "assistant", content: "" })));
      streamReadyForLiveWrites = true;
      while (bufferedChallengeNotices.length > 0) {
        const info = bufferedChallengeNotices.shift()!;
        emitChallengeNoticeToSse(info);
      }

      const hbMs = Math.max(1, store.get().settings.streamHeartbeatSeconds) * 1000;
      const watchdogMs = Math.max(10, store.get().settings.streamWatchdogSeconds || 900) * 1000;
      const heartbeat = setInterval(() => {
        if (!res.writableEnded) {
          gatewayRouter.recordHeartbeat(job.jobId);
          res.write(sse(makeChunk({})));
        }
      }, hbMs);
      const sseCommentKeepalive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": heartbeat\n\n");
        }
      }, 10_000);

      let watchdogTimer: NodeJS.Timeout | undefined;
      const watchdogPromise = new Promise<never>((_resolve, reject) => {
        watchdogTimer = setTimeout(() => {
          reject(new Error(`Stream watchdog timeout exceeded (${Math.round(watchdogMs / 1000)}s)`));
        }, watchdogMs);
      });

      try {
        const exec = await Promise.race([job.wait(), watchdogPromise]);
        clearInterval(heartbeat);
        clearInterval(sseCommentKeepalive);
        if (watchdogTimer) clearTimeout(watchdogTimer);
        const hasToolCalls = Boolean(exec.result.tool_calls && exec.result.tool_calls.length > 0);
        const delta = hasToolCalls
          ? {
              ...(exec.result.content ? { content: exec.result.content } : {}),
              tool_calls: exec.result.tool_calls!.map((call, index) => ({ index, ...call })),
            }
          : { content: exec.result.content ?? "" };
        res.write(sse(makeChunk(delta)));
        res.write(sse(makeChunk({}, exec.result.finish_reason)));
        if (payload.stream_options && payload.stream_options.include_usage) {
          res.write(
            sse({
              id: job.jobId,
              object: "chat.completion.chunk",
              created,
              model: exec.resolvedModel,
              choices: [],
              usage: exec.result.usage ?? null,
            }),
          );
        }
      } catch (err) {
        clearInterval(heartbeat);
        clearInterval(sseCommentKeepalive);
        if (watchdogTimer) clearTimeout(watchdogTimer);
        res.write(
          sse(
            errorEnvelope(
              err instanceof Error ? err.message : "provider_error",
              "server_error",
              err instanceof ChallengeHoldExpiredError ? "challenge_verification_timeout" : "provider_error",
            ),
          ),
        );
      }
      res.write(sse("[DONE]"));
      res.end();
      return;
    }

    try {
      const exec = await job.wait();
      res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
    } catch (err) {
      throwJobFailure(err);
    }
  }

  app.post("/v1/chat/completions", async (req, res) => {
    const payload = (
      req.body && typeof req.body === "object" && !Array.isArray(req.body) ? req.body : null
    ) as ChatRequest | null;
    if (!payload) throw new HttpError(400, "Invalid request body");
    await handleChatCompletion(req, res, payload);
  });

  app.post("/v1/opencode/chat/completions", async (req, res) => {
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body !== "object" || Array.isArray(body) || !("messages" in body)) {
      throw new HttpError(400, "OpenCode request requires messages");
    }
    await handleChatCompletion(req, res, body as ChatRequest);
  });

  async function pollJobEndpoint(req: Request, res: Response) {
    authorizeGateway(store, req);
    const reqId = String(req.params.request_id ?? "");
    const job = inferenceJobs.get(reqId) as InferenceJob<RoutedExecutionResult> | undefined;
    if (!job) throw new HttpError(404, "Unknown or expired job id");
    if (!job.done) {
      sendJobStatus(config, res, req, job);
      return;
    }
    let exec: RoutedExecutionResult;
    try {
      exec = await job.wait();
    } catch (err) {
      throwJobFailure(err);
    }
    res.json(completedChatResponse(job.jobId, exec.resolvedModel, exec.result));
  }

  app.get("/v1/jobs/:request_id", pollJobEndpoint);
  app.get("/v1/chat/completions/:request_id", pollJobEndpoint);

  app.post("/v1/completions", async (req, res) => {
    authorizeGateway(store, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.prompt !== "string") {
      throw new HttpError(400, "Legacy completions prompt must be a string");
    }
    const model = typeof body.model === "string" ? body.model : "auto/coding-free";
    const taskHeader =
      typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;
    const idempotencyKey = idempotencyKeyFrom(req);
    const requestId = `cmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    let job: InferenceJob<RoutedExecutionResult>;
    try {
      job = inferenceJobs.create<RoutedExecutionResult>(
        requestId,
        model,
        requestFingerprint(body),
        async () =>
          gatewayRouter.executeChat({
            jobId: requestId,
            idempotencyKey,
            client: detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>),
            chat: { model, messages: [{ role: "user", content: body.prompt as string }], stream: false },
            structuredOutput: null,
            conversationId: `cmpl:${Date.now()}`,
            taskHeader,
          }),
        idempotencyKey,
      ).job;
    } catch (err) {
      if (err instanceof JobIdempotencyConflict) {
        throw new HttpError(409, err.message);
      }
      throw err;
    }
    let exec: RoutedExecutionResult;
    try {
      exec = await job.wait();
    } catch (err) {
      throwJobFailure(err);
    }
    res.json({
      id: exec.jobId,
      object: "text_completion",
      created: Math.floor(Date.now() / 1000),
      model: exec.resolvedModel,
      choices: [
        {
          text: exec.result.content ?? "",
          index: 0,
          logprobs: null,
          finish_reason: exec.result.finish_reason,
        },
      ],
      usage: exec.result.usage ?? null,
    });
  });

  app.post("/v1/responses", async (req, res) => {
    authorizeGateway(store, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body.input !== "string") {
      throw new HttpError(400, "Responses input must be a string");
    }
    const model = typeof body.model === "string" ? body.model : "auto/coding-free";
    let conversationId: string | null = null;
    try {
      conversationId = responseState.resolve(
        typeof body.conversation_id === "string" ? body.conversation_id : null,
        typeof body.previous_response_id === "string" ? body.previous_response_id : null,
      );
    } catch (err) {
      if (err instanceof UnknownResponseId || err instanceof ConversationStateConflict) {
        throw new HttpError(400, err.message);
      }
      throw err;
    }
    if (!conversationId) conversationId = `resp-${crypto.randomUUID().replace(/-/g, "")}`;

    const taskHeader =
      typeof req.headers["x-wmadapter-task"] === "string" ? req.headers["x-wmadapter-task"] : null;
    const exec = await gatewayRouter.executeChat({
      jobId: `resp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`,
      idempotencyKey: null,
      client: detectClientFromHeaders(req.headers as Record<string, string | string[] | undefined>),
      chat: { model, messages: [{ role: "user", content: body.input }], stream: false },
      structuredOutput: null,
      conversationId,
      tabConversationId: conversationId,
      taskHeader,
    });
    responseState.remember(exec.jobId, conversationId);
    const text = exec.result.content ?? "";
    res.json({
      id: exec.jobId,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: exec.resolvedModel,
      conversation_id: conversationId,
      output: [
        {
          id: `msg_${crypto.randomUUID().replace(/-/g, "")}`,
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      ],
      output_text: text,
    });
  });

  async function handleImages(req: Request, res: Response) {
    authorizeGateway(store, req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const prompt = String(body.prompt ?? "").trim();
    if (!prompt) throw new HttpError(400, "Image prompt is required");
    const model = typeof body.model === "string" ? body.model : QWEN_IMAGE_MODEL;
    if (model === QWEN_IMAGE_MODEL) {
      const normalizedSize = normalizeQwenImageSize({
        size: body.size as string | undefined,
        aspect_ratio: (body.aspect_ratio ?? body.aspectRatio) as string | undefined,
      });
      qwenImageAspectForSize(normalizedSize);
    }
    // Before provider selection, so an unsupported request never counts as a provider failure.
    if (!gatewayRouter.imageGenerationAvailable) throw mediaNotSupported("image_generation_not_supported");
    const dist = gatewayRouter.loadDistributor.selectCandidatesForCategory("image_gen", "images");
    const candidates =
      dist.candidates.length > 0 ? dist.candidates : [{ providerId: "qwen_web", modelId: model }];

    let lastErr: unknown = new HttpError(503, "No healthy image generation provider available");
    for (const chosen of candidates) {
      const targetProvider = chosen.providerId as WebProviderId;
      if (!WEB_PROVIDER_IDS.includes(targetProvider)) continue;
      const targetModel = chosen.modelId || model;
      const wp = store.get().webProviders[targetProvider];
      if (!wp) continue;
      try {
        gatewayRouter.resilience.canAttempt(wp.id, targetModel, true, wp.enabled);
        const started = Date.now();
        const { buffer, mimeType } = await gatewayRouter.resilience.enqueueWebTurn(
          wp.id,
          wp.antiBot,
          async () => {
            gatewayRouter.resilience.markHalfOpenProbeStart(wp.id);
            try {
              const generated = await gatewayRouter.getBrowserDriver().generateImage(wp, prompt);
              const latency = Date.now() - started;
              store.update((draft) => {
                const target = draft.webProviders[wp.id];
                if (target) {
                  target.requestsToday += 1;
                  target.avgLatencyMs = Math.round(target.avgLatencyMs * 0.8 + latency * 0.2);
                }
              });
              gatewayRouter.resilience.recordSuccess(wp.id, wp.antiBot);
              return generated;
            } catch (err) {
              const challengeType = (err as { challengeType?: string } | null)?.challengeType;
              if (err instanceof DomDriftError) {
                gatewayRouter.resilience.markDomDrift(wp.id, err.message);
              } else if (
                challengeType === "cloudflare" ||
                challengeType === "captcha" ||
                challengeType === "login_wall" ||
                challengeType === "abuse_banner"
              ) {
                gatewayRouter.resilience.freezeOnChallenge(
                  wp.id,
                  challengeType,
                  err instanceof Error ? err.message : "Anti-bot challenge detected",
                );
              } else {
                gatewayRouter.resilience.recordFailure(
                  wp.id,
                  err instanceof Error ? err.message : "Web provider image error",
                );
              }
              throw err;
            }
          },
        );
        const latencyMs = Date.now() - started;
        gatewayRouter.loadDistributor.recordModelExecution(
          wp.id,
          targetModel,
          latencyMs,
          true,
          "images",
          "image_gen",
        );
        store.appendLog(
          "info",
          wp.id,
          "image_generated",
          `Image generation [image_gen] -> ${wp.id}/${targetModel} (${latencyMs}ms)`,
          { taskCategory: "image_gen", resolvedModel: targetModel },
        );
        res.json({
          created: Math.floor(Date.now() / 1000),
          model: targetModel,
          data: [{ b64_json: buffer.toString("base64"), mime_type: mimeType }],
        });
        return;
      } catch (err) {
        lastErr = err;
      }
    }

    if (lastErr instanceof HttpError) throw lastErr;
    throw new HttpError(503, lastErr instanceof Error ? lastErr.message : "Image generation unavailable");
  }

  app.post("/v1/images", handleImages);
  app.post("/v1/images/generations", handleImages);

  // No driver implements these; answer explicitly instead of a bare 404.
  const unsupported =
    (code: Parameters<typeof mediaNotSupported>[0]) =>
    (req: Request): never => {
      authorizeGateway(store, req);
      throw mediaNotSupported(code);
    };
  app.post("/v1/images/edits", unsupported("image_editing_not_supported"));
  app.post("/v1/videos", unsupported("video_generation_not_supported"));
  for (const route of ["/v1/videos/:id", "/v1/videos/:id/content"]) {
    app.get(route, unsupported("video_generation_not_supported"));
  }
  app.delete("/v1/videos/:id", unsupported("video_generation_not_supported"));
}
