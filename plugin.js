/**
 * OpenCode Go — New API provider plugin (provider part only, Task Plugin API v1)
 *
 * Why a plugin is needed at all:
 *   OpenCode Go is "OpenAI-compatible", but it is not a plain OpenAI endpoint.
 *   Its docs require every client to (1) send its own coding-agent User-Agent
 *   and (2) send a stable session id in `x-opencode-session`. Clients that do
 *   not send a session id cannot use Go models at all. A stock gateway sends
 *   `Go-http-client/1.1` and no session header, so it is rejected.
 *
 *   This plugin adds both headers and exposes Go's usage meters
 *   (`rolling` / `weekly` / `monthly`) as the channel balance.
 *
 * Endpoint map (baseUrl = https://opencode.ai/inference/go):
 *   /v1/chat/completions  -> /v1/chat/completions   OpenAI wire (Go translates every text model)
 *   /v1/messages          -> /v1/messages           Anthropic native wire
 *   /v1/responses         -> /v1/responses          Responses native wire
 *   /v1/embeddings        -> /openai/v1/embeddings  embeddings live under /openai/v1
 *   /v1/models            -> /v1/models             management route (model discovery)
 *   usage                 -> /v1/usage              via buildBalanceRequest
 */

const DEFAULT_UA = "new-api-opencode-go/1.0.0";
const SESSION_HEADER = "x-opencode-session";
const SESSION_PREFIX = "oc-";

// Only these paths are inference calls that need a conversation session. Every
// other path the plugin serves is read-only discovery: GET /v1/models for the
// catalog and GET /v1/usage for the allowance meters. Neither creates a
// billable request, so neither gets a session header — the allowlist keeps a
// future read-only route from quietly picking one up.
const SESSION_PATHS = [
  "/v1/chat/completions",
  "/v1/messages",
  "/v1/responses",
  "/v1/responses/compact",
];

// Headers a client may already use to carry a conversation id. If present we
// forward them instead of inventing one, so prompt caching keeps working.
const CLIENT_SESSION_HEADERS = [
  "x-opencode-session",
  "x-session-id",
  "x-claude-code-session-id",
  "session_id",
  "session-id",
  "conversation_id",
];

export const meta = {
  apiVersion: 1,
  key: "opencode-go-phase",
  name: "OpenCode Go Codex Bridge",
  icon: "text:OC",
  version: "1.0.1",
  author: { name: "ArtomYuan", url: "https://github.com/ArtomYuan" },
  website: "https://opencode.ai/docs/console/go",
  description: {
    en: "OpenCode Go subscription models on one OpenAI-compatible channel",
    zh: "通过单一 OpenAI 兼容渠道接入 OpenCode Go 订阅模型",
  },
  // The logo ships as the icon.svg sidecar beside this file.
  baseUrl: "https://opencode.ai/inference/go",

  // Fallback discovery list only. The /v1/models route is authoritative, so the
  // channel can fetch the live catalog (Go adds and removes models over time).
  models: [
    "glm-5.3-flash",
    "glm-5.3",
    "kimi-k3",
    "kimi-k3.1-pro",
    "kimi-k2.7-code",
    "deepseek-v4.1-flash",
    "deepseek-v4-pro",
    "qwen3.8-flash",
    "qwen3.8-max",
    "minimax-m3",
    "mimo-v2.6-pro",
    "longcat-2.5",
    "text-embedding-3-small",
    "qwen3-embedding-8b",
  ],

  relay: [
    // OpenAI wire. Go translates every text model to its native protocol, so
    // this single route covers models whose native API is Anthropic/Gemini too.
    { incoming_path: "/v1/chat/completions", upstream_path: "/v1/chat/completions" },
    // Anthropic Messages wire, passed through unchanged (native, no translation).
    { incoming_path: "/v1/messages", upstream_path: "/v1/messages" },
    // Responses wire, with a small compatibility conversion for Codex.
    {
      incoming_path: "/v1/responses",
      upstream_path: "/v1/responses",
      converter: "plugin",
    },
    // Codex sends context-compaction requests to this separate Responses
    // endpoint. Keep it on the same native Responses bridge so it cannot fall
    // through to an older Responses-to-Chat channel.
    {
      incoming_path: "/v1/responses/compact",
      upstream_path: "/v1/responses/compact",
      converter: "plugin",
    },
    // Embeddings sit under /openai/v1 on this host. Read-only on the Go side:
    // embeddings do not need a session header and do not touch the Go allowance
    // the way a chat request does.
    { incoming_path: "/v1/embeddings", upstream_path: "/openai/v1/embeddings" },
    // Management route. The host fetches it as a plain GET, so "fetch model
    // list" is read-only and costs nothing: it neither bills tokens nor moves
    // the Go allowance meters.
    { incoming_path: "/v1/models", upstream_path: "/v1/models" },
  ],

  keyHint: {
    en: "OpenCode API key (Console -> API keys). A subscription login in the OpenCode app does not work here.",
    zh: "OpenCode API 密钥（Console → API keys）。OpenCode 应用里的订阅登录态不能用于这里。",
  },

  channelConfig: {
    type: "object",
    properties: {
      userAgent: {
        type: "string",
        title: { en: "User-Agent", zh: "User-Agent" },
        description: {
          en: "Go rejects generic SDK/HTTP-library user agents. Use your own agent identity.",
          zh: "Go 会拒绝通用 SDK / HTTP 库的 UA。填你自己的代理标识。",
        },
        default: "new-api-opencode-go/1.0.0",
        maxLength: 128,
      },
      sessionMode: {
        type: "string",
        title: { en: "Session id mode", zh: "会话 ID 模式" },
        enum: ["auto", "random"],
        enumTitles: [
          { en: "auto — stable per conversation", zh: "auto — 同一会话稳定" },
          { en: "random — new id every request", zh: "random — 每请求新 ID" },
        ],
        default: "auto",
      },
    },
  },
};

/* ------------------------------------------------------------------ helpers */

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    let out = "";
    for (const part of content) {
      if (!part) continue;
      if (typeof part === "string") out += part;
      else if (typeof part.text === "string") out += part.text;
      else if (typeof part.content === "string") out += part.content;
    }
    return out;
  }
  return "";
}

/**
 * A cheap, stable fingerprint of the conversation: system prompt plus the first
 * user turn. Those do not change as a conversation grows, which is exactly what
 * Go needs to keep prompt caching and routing pinned to one session.
 */
function conversationSeed(body) {
  if (!body || typeof body !== "object") return "";
  let seed = "";
  if (body.system !== undefined) seed += textOf(body.system);

  if (Array.isArray(body.messages)) {
    for (const message of body.messages) {
      if (!message || message.role !== "user") continue;
      // First user turn only. Appending later turns would move the seed on every
      // round and drop the session pin — exactly what breaks prompt caching.
      seed += textOf(message.content);
      break;
    }
  } else if (Array.isArray(body.input)) {
    // Responses API: `input` is a string or an item array. Take the first item.
    const first = body.input[0];
    seed += typeof first === "string" ? first : first ? textOf(first.content) : "";
  } else if (typeof body.input === "string") {
    seed += body.input;
  }

  return seed.slice(0, 512);
}

function clientSession(headers) {
  for (const name of CLIENT_SESSION_HEADERS) {
    const value = headers[name];
    if (value && String(value).trim()) return String(value).trim();
  }
  // Header names are case-insensitive; scan once more with a folded map.
  for (const key of Object.keys(headers)) {
    const folded = key.toLowerCase();
    if (CLIENT_SESSION_HEADERS.indexOf(folded) === -1) continue;
    const value = headers[key];
    if (value && String(value).trim()) return String(value).trim();
  }
  return "";
}

function pickSessionId(ctx, request, config) {
  const existing = clientSession(request.headers || {});
  if (existing) return existing;

  const mode = config.sessionMode || "auto";
  const seed = conversationSeed(request.body);
  if (mode === "random" || !seed) {
    return SESSION_PREFIX + utils.uuid().replace(/-/g, "").slice(0, 24);
  }
  const model = request.model || "";
  return SESSION_PREFIX + utils.sha256(model + "|" + seed).slice(0, 24);
}

/** Read-only discovery paths must never receive inference-only headers. */
function needsSession(path) {
  const p = String(path || "").split("?")[0];
  for (const allowed of SESSION_PATHS) {
    if (p === allowed || p.endsWith(allowed)) return true;
  }
  return false;
}

function clampPercent(value) {
  const n = Number(value);
  if (!isFinite(n)) return 0;
  if (n < 0) return 0;
  if (n > 100) return 100;
  return Math.round(n);
}

function toUnixSeconds(value) {
  if (!value) return undefined;
  const ms = Date.parse(String(value));
  if (!isFinite(ms)) return undefined;
  return Math.floor(ms / 1000);
}

/* -------------------------------------------------------- credential hooks */

/**
 * Runs on every upstream request of the channel, after header overrides.
 * Kept separate from prepareRequest on purpose: if a host treats User-Agent as
 * a protected header, only this hook is lost — session injection still lands.
 */
export function signRequest(ctx, request) {
  const config = ctx.config || {};
  const ua = String(config.userAgent || "").trim() || DEFAULT_UA;
  return { headers: { "User-Agent": ua } };
}

/* ------------------------------------------------------------ relay hooks */

/**
 * Adds x-opencode-session. Returns null when the client already supplied a
 * session id, so we never overwrite a client's own conversation identity.
 */
export function prepareRequest(ctx, request) {
  const path = request.path || request.upstreamPath || "";
  if (!needsSession(path)) return null;

  const config = ctx.config || {};
  const headers = request.headers || {};
  if (clientSession(headers)) return null;

  const sessionId = pickSessionId(ctx, request, config);
  return {
    effects: [{ type: "header.patch", set: { [SESSION_HEADER]: sessionId } }],
  };
}

/* ------------------------------------------------------ Responses converter */

function addFinalAnswerPhase(item) {
  if (
    item &&
    item.type === "message" &&
    item.role === "assistant" &&
    !item.phase
  ) {
    return { ...item, phase: "final_answer" };
  }
  return item;
}

function streamEvent(input, data) {
  if (input.event) return { event: input.event, data };
  return { data };
}

/**
 * OpenCode Go already speaks the Responses request protocol. Keep the body
 * unchanged; the existing channel parameter override remains responsible for
 * removing stream_options when that compatibility workaround is enabled.
 */
export function convertRequest(ctx, request) {
  return {
    body: request.body,
    stream: request.stream,
  };
}

export function convertResponse(ctx, response) {
  if (response.status < 200 || response.status >= 300) {
    return {
      error: {
        status: response.status,
        message: response.body || "OpenCode Go upstream error",
      },
    };
  }

  if ("bodyBase64" in response) {
    return { bodyBase64: response.bodyBase64 };
  }

  try {
    return { body: JSON.parse(response.body) };
  } catch (error) {
    return { body: response.body };
  }
}

/**
 * Codex uses phase=final_answer on the assistant message item to recognize
 * the final turn. OpenCode Go's Responses stream has the complete lifecycle
 * but omits that field for deepseek-v4.1-flash, so add it only to assistant
 * message items. Reasoning and tool-call items must remain unchanged.
 */
export function convertStreamEvent(ctx, input) {
  if (input.done || !("data" in input)) return {};
  if (input.data === "[DONE]") {
    return { events: [{ data: "[DONE]" }] };
  }

  let payload;
  try {
    payload = JSON.parse(input.data);
  } catch (error) {
    return { events: [streamEvent(input, input.data)] };
  }

  if (
    payload.type === "response.output_item.added" ||
    payload.type === "response.output_item.done"
  ) {
    payload = {
      ...payload,
      item: addFinalAnswerPhase(payload.item),
    };
  }

  if (
    payload.type === "response.completed" &&
    payload.response &&
    Array.isArray(payload.response.output)
  ) {
    payload = {
      ...payload,
      response: {
        ...payload.response,
        output: payload.response.output.map(addFinalAnswerPhase),
      },
    };
  }

  return { events: [streamEvent(input, payload)] };
}

/** Channel save-time check: only local key shape, no network access here. */
export function checkKey(ctx, key) {
  const value = String(key || "").trim();
  if (!value) {
    return { error: { en: "API key is empty", zh: "API 密钥为空" } };
  }
  if (/\s/.test(value)) {
    return {
      error: {
        en: "API key must not contain spaces or line breaks",
        zh: "API 密钥不能包含空格或换行",
      },
    };
  }
  if (value.length < 16) {
    return {
      error: {
        en: "This does not look like an OpenCode API key (too short)",
        zh: "这不像 OpenCode API 密钥（太短）",
      },
    };
  }
  return undefined;
}

/* ------------------------------------------------------------ balance hooks */

/**
 * GET https://opencode.ai/inference/go/v1/usage
 * Response: {"usage":{"rolling":{"status","percent","resetsAt"},"weekly":...,"monthly":...}}
 * Only the Bearer header authenticates it; an x-api-key header is treated as
 * missing, and the host does not add the channel key to a balance request on
 * its own — so the hook has to send it.
 */
export function buildBalanceRequest(ctx) {
  const headers = { Accept: "application/json" };
  const apiKey = String((ctx && ctx.apiKey) || "").trim();
  if (apiKey) headers.Authorization = "Bearer " + apiKey;
  return { method: "GET", path: "/v1/usage", headers };
}

/** Keep a diagnostic readable without leaking the channel key into the UI. */
function redact(text) {
  return String(text)
    .replace(/oc_sk_[A-Za-z0-9_\-]+/g, "[REDACTED]")
    .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, "Bearer [REDACTED]");
}

function snippet(value) {
  let text;
  try {
    text = typeof value === "string" ? value : JSON.stringify(value);
  } catch (e) {
    text = String(value);
  }
  if (!text) return "(empty body)";
  text = redact(text);
  return text.length > 160 ? text.slice(0, 160) + "…" : text;
}

export function parseBalance(ctx, response) {
  const status = response ? response.status : undefined;
  let body = response ? response.body : undefined;

  if (typeof body === "string") {
    try {
      body = JSON.parse(body);
    } catch (e) {
      return { error: "usage endpoint returned non-JSON (HTTP " + status + "): " + snippet(body) };
    }
  }
  if (!body || typeof body !== "object" || !body.usage) {
    // Surface what actually came back: a 401/403 here almost always means the
    // request carried no usable Bearer token.
    return { error: "usage endpoint returned no usage field (HTTP " + status + "): " + snippet(body) };
  }

  const labels = {
    rolling: { en: "5-hour", zh: "5 小时" },
    weekly: { en: "Weekly", zh: "每周" },
    monthly: { en: "Monthly", zh: "每月" },
  };
  const windows = [];
  for (const key of ["rolling", "weekly", "monthly"]) {
    const meter = body.usage[key];
    if (!meter) continue;
    const throttled = String(meter.status || "") === "rate-limited";
    const base = labels[key];
    windows.push({
      name: {
        en: throttled ? base.en + " (rate limited)" : base.en,
        zh: throttled ? base.zh + "（已限流）" : base.zh,
      },
      used: clampPercent(meter.percent),
      limit: 100,
      unit: "%",
      resetAt: toUnixSeconds(meter.resetsAt),
    });
  }
  if (!windows.length) return { error: "usage response has no meters: " + snippet(body) };
  return { windows };
}

/* ------------------------------------------------- credential rejection hook */

/**
 * The host already treats 401 as a bad credential without a hook, so this only
 * looks at the 403 shapes OpenCode uses when a key is revoked or lacks access.
 *
 * Region gating must NOT land here: a 403 that says the model is hosted outside
 * the workspace's allowed regions is a model/route problem, and marking the key
 * would disable a perfectly good channel over one unserved model.
 */
export function credentialRejected(ctx, response) {
  if (!response) return false;
  const status = Number(response.status);
  // A 401 already marks the key on the host side, so this hook only answers for
  // 403. Keeping 401 out of scope also means an unreadable body can never turn a
  // routine auth failure into a second, redundant verdict.
  if (status !== 403) return false;
  const body = String(response.body || "");
  if (/RegionError|outside Europe and the United States/i.test(body)) return false;
  return /invalid_api_key|Incorrect API key|invalid api key|credential is invalid|token has been revoked/i.test(body);
}
