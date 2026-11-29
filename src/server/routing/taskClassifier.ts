import type { ChatMessage } from "../../contract";
import type { TaskCategory } from "../store";

export interface ClassificationResult {
  category: TaskCategory;
  confidence: number;
  reason: string;
  isAutoRoute: boolean;
}

const VALID_CATEGORIES = new Set<TaskCategory>([
  "coding",
  "reasoning",
  "research",
  "fast",
  "vision",
  "image_gen",
]);

export const AUTO_CATEGORY_MODELS = [
  "auto/smart",
  "auto/coding",
  "auto/reasoning",
  "auto/research",
  "auto/fast",
  "auto/vision",
  "auto/image_gen",
] as const;

function extractText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((item) => {
        if (typeof item === "string") return item;
        if (item && typeof item === "object") {
          return String((item as Record<string, unknown>).text ?? "");
        }
        return "";
      })
      .join(" ");
  }
  return "";
}

function hasImageAttachment(messages: ChatMessage[]): boolean {
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const part of m.content) {
      if (part && typeof part === "object") {
        const t = String((part as Record<string, unknown>).type ?? "").toLowerCase();
        if (t === "image_url" || t === "input_image" || t === "image") {
          return true;
        }
      }
    }
  }
  return false;
}

export function isSmartAutoModel(requestedModel: string): boolean {
  if (requestedModel === "auto" || requestedModel === "auto/smart") return true;
  if (requestedModel.startsWith("auto/")) {
    const suffix = requestedModel.slice(5) as TaskCategory;
    return VALID_CATEGORIES.has(suffix);
  }
  return false;
}

/**
 * Deterministic zero-latency (<1ms, zero LLM call) task classifier for incoming
 * OpenAI gateway requests.
 */
export function classifyTask(input: {
  requestedModel: string;
  messages: ChatMessage[];
  tools?: unknown[];
  client?: string;
  endpoint?: "chat" | "images";
  taskHeader?: string | null;
}): ClassificationResult {
  const isAutoRoute = isSmartAutoModel(input.requestedModel) || input.endpoint === "images";

  // 1. Explicit header override (X-WMAdapter-Task)
  const rawHeader = input.taskHeader?.trim().toLowerCase() as TaskCategory | undefined;
  if (rawHeader && VALID_CATEGORIES.has(rawHeader)) {
    return {
      category: rawHeader,
      confidence: 1.0,
      reason: `Header override (X-WMAdapter-Task: ${rawHeader})`,
      isAutoRoute,
    };
  }

  // 2. Explicit category model alias (auto/coding, auto/reasoning, etc.)
  if (input.requestedModel.startsWith("auto/") && input.requestedModel !== "auto/smart") {
    const aliasCat = input.requestedModel.slice(5) as TaskCategory;
    if (VALID_CATEGORIES.has(aliasCat)) {
      return {
        category: aliasCat,
        confidence: 1.0,
        reason: `Explicit category alias (${input.requestedModel})`,
        isAutoRoute: true,
      };
    }
  }

  // 3. Images endpoint
  if (input.endpoint === "images") {
    return {
      category: "image_gen",
      confidence: 1.0,
      reason: "Image generation endpoint (/v1/images)",
      isAutoRoute: true,
    };
  }

  // 4. Multimodal vision payload
  if (hasImageAttachment(input.messages)) {
    return {
      category: "vision",
      confidence: 0.96,
      reason: "Multimodal image attachment detected",
      isAutoRoute,
    };
  }

  // 5. Tool declarations => Coding & Tools agent loop
  if (Array.isArray(input.tools) && input.tools.length > 0) {
    return {
      category: "coding",
      confidence: 0.95,
      reason: `Tool declarations present (${input.tools.length} tools)`,
      isAutoRoute,
    };
  }

  const allText = input.messages.map((m) => extractText(m.content)).join("\n");
  const lastUser = [...input.messages].reverse().find((m) => m.role === "user");
  const userText = lastUser ? extractText(lastUser.content) : allText;
  const totalChars = allText.length;

  // 6. Coding agent headers or code signals
  const codingClients = new Set(["OpenCode", "OpenClaw", "DSH", "Hermes", "Pi", "OMP"]);
  const hasCodeFence = /```[a-z0-9_-]*\n/i.test(allText) || allText.includes("```");
  const hasFilePathOrTrace =
    /(?:^|[\s'"(])(?:src|app|lib|server|tests?)\/[^\s'"]+|\b[\w-]+\.(?:ts|tsx|js|jsx|py|go|rs|java|cpp|sql|yaml|yml|json|sh)\b/i.test(
      userText,
    ) || /\b(?:Traceback|TypeError:|ReferenceError:|SyntaxError:|git diff|stack trace)\b/i.test(userText);
  const hasCodingKeywords =
    /\b(?:refactor|typescript|javascript|python|function|endpoint|api route|unit test|compile|bug|debug|sql query|regex|dockerfile|patch)\b/i.test(
      userText,
    );

  if (hasCodeFence || hasFilePathOrTrace || hasCodingKeywords || (input.client && codingClients.has(input.client))) {
    const reason = hasCodeFence
      ? "Code block detected in prompt"
      : hasFilePathOrTrace
        ? "File path or stack trace detected"
        : input.client && codingClients.has(input.client)
          ? `Coding agent client (${input.client})`
          : "Coding keywords detected";
    return {
      category: "coding",
      confidence: 0.91,
      reason,
      isAutoRoute,
    };
  }

  // 7. Deep Reasoning signals (architecture, math, proofs, or long context >= 6000 chars)
  const hasReasoningKeywords =
    /\b(?:architect|architecture|system design|trade-?off|proof|theorem|derive|mathematical|complexity|algorithm|root cause|step-by-step|deep analysis|security audit)\b/i.test(
      userText,
    );
  if (totalChars >= 6000 || hasReasoningKeywords) {
    return {
      category: "reasoning",
      confidence: 0.88,
      reason:
        totalChars >= 6000
          ? `Long prompt context (${totalChars} chars >= 6000)`
          : "Architecture / math / deep logic cues",
      isAutoRoute,
    };
  }

  // 8. Research & Search signals
  const hasResearchKeywords =
    /\b(?:summarize|summary|compare|comparison|research|documentation|docs|pros and cons|benchmark|literature|explain the differences|overview of)\b/i.test(
      userText,
    );
  if (hasResearchKeywords) {
    return {
      category: "research",
      confidence: 0.85,
      reason: "Research / comparison / summarization intent",
      isAutoRoute,
    };
  }

  // 9. Fast / Light default
  return {
    category: "fast",
    confidence: 0.8,
    reason: "Lightweight short-form query",
    isAutoRoute,
  };
}
