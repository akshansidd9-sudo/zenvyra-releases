/**
 * Zenvyra.ai — free server backend (Cloudflare Worker, single file, no build step)
 *
 * Deploy: paste this whole file into a Cloudflare Worker (dashboard) or use
 * wrangler with wrangler.toml in this folder. See README.md.
 *
 * Storage: Workers KV binding named ZENVYRA_KV. If the binding is missing,
 * falls back to an in-memory Map (data resets whenever the Worker restarts)
 * so /health and demos still work. /health reports which mode is active.
 *
 * AUTH: every route except GET / + /app (web UI), GET /health,
 * GET /version, GET /auth/config, GET /auth/facebook/start|callback and
 * the policy pages requires `Authorization: Bearer <token>`:
 *   - Google users: Google Sign-In / Firebase ID token, verified RS256
 *     against Google JWKS (iss/aud/exp/iat/sub). Identity = verified
 *     email, or "google:<sub>". Owner caps/admin ONLY for the verified
 *     owner Google email, so the owner can never be locked out by the
 *     Facebook configuration.
 *   - Facebook users (only when FB_APP_ID + FB_APP_SECRET secrets are
 *     set): OAuth code flow at /auth/facebook/start, code exchanged and
 *     token debug-verified server-side, then a server-issued HS256
 *     session (typ "facebook-session", 7 days, AUTH_SECRET). Identity =
 *     "facebook:<fb user id>". Facebook never grants owner access.
 *   - Guest accounts are DISABLED (27 Dec 2026): POST /auth/guest
 *     returns 403 guest_disabled and old guest tokens are rejected.
 *     Sign-in is Google or Facebook only.
 * The client-sent `user` string is IGNORED for identity/caps.
 *
 * No secrets live in this file. Worker secrets (names only): AUTH_SECRET,
 * ACTIVATION_SALT (optional), GEMINI_API_KEY, TAVILY_API_KEY,
 * ELEVENLABS_API_KEY, AGNES_API_KEY (free video). The legacy activation-code salt below is the same
 * basic-protection salt already shipped inside the app (see
 * make_activation_code.py); it is not a server secret.
 */

const TRIAL_DAYS = 7;
const PRICE_INR_PER_MONTH = 99;
const FEATURES = ["video", "voice", "image", "chat"];
// Starter credits granted once, the first time a user's balance is touched.
const STARTER_CREDITS = { chat: 100, image: 20, voice: 20, video: 5 };
// Refer & Earn: when a genuinely new user joins with someone's referral
// link/code, the referrer earns 1,000 tokens, credited as chat credits
// (the usable in-app balance). One claim per identity AND per device,
// self-referral blocked, claim only in the new user's first 7 days.
const REFERRAL_REWARD_TOKENS = 1000;
const REFERRAL_BASE_URL = "https://zenvyra-server.zenvyra.workers.dev/";
const REFERRAL_CLAIM_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const REFERRAL_DAILY_REWARD_CAP = 50; // per referrer per UTC day (abuse brake)
const TASK_STATUSES = ["queued", "running", "done", "failed", "cancelled"];
const MAX_BODY_BYTES = 64 * 1024;
const MAX_MEMORY_NOTES = 200;
const MAX_NOTE_CHARS = 2000;
const MAX_TASKS_KEPT = 200;

// Workers AI chat (no user API key needed; AI binding named "AI").
// Quality first: Llama 3.3 70B primary, 8B fallback. 70B costs ~26,668
// Neurons/M input tokens + ~204,805/M output, so a typical chat
// (~600 in / ~150 out) is ~45-50 Neurons = roughly 200 chats/day total.
// Free plan: 10,000 Neurons/day for the whole account; over that, requests
// error until 00:00 UTC reset — no bill on the free plan.
const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const CHAT_MODEL_FALLBACK = "@cf/meta/llama-3.1-8b-instruct-fp8-fast";

/* ===== MODEL GATEWAY (light, Phase 1) =====
 * One routing table for server-powered features. Provider keys live only
 * in Worker secrets (names below); the app never sees them. Usage is
 * counted per verified identity per UTC day in KV:
 *   chatday:<identity>:<YYYY-MM-DD>    (cap 100, owner 1000)
 *   searchday:<identity>:<YYYY-MM-DD>  (cap 30, owner 300)
 *   voiceday:<identity>:<YYYY-MM-DD>   (cap 10, owner 100, 500 chars)
 * Counters increment only on success and are racy under concurrency
 * (KV read-modify-write) — acceptable at free-tier scale; Durable
 * Objects/D1 is the Phase 4 fix if races start to matter.
 * Full gateway (health checks, circuit breaker, cost dashboard) is
 * Phase 2; this table is the single place routing changes start. */
const GATEWAY = {
  chat:   { route: "/chat",   primary: "gemini (GEMINI_API_KEY)",
            fallback: "workers-ai 70B -> 8B (AI binding)",
            dailyCap: 100, ownerDailyCap: 1000 },
  search: { route: "/search", primary: "tavily (TAVILY_API_KEY)",
            fallback: "none (clean error; app may use user own key first)",
            dailyCap: 30, ownerDailyCap: 300 },
  voice:  { route: "/voice",  primary: "elevenlabs (ELEVENLABS_API_KEY)",
            fallback: "none (app falls back to free phone voice)",
            dailyCap: 10, ownerDailyCap: 100, maxChars: 500 },
  video:  { route: "/video",  primary: "zhipu cogvideox-flash (ZHIPU_API_KEY, free model) -> agnes agnes-video-2.5-flash (AGNES_API_KEY, $0 free tier, ~1 req/min)",
            fallback: "siliconflow Wan2.2 (SILICONFLOW_API_KEY, finite credit) then clean retryable error",
            dailyCap: 5, ownerDailyCap: 50 },
  photo:  { route: "/photo",  primary: "cloudflare flux-1-schnell (AI binding, free neurons, no watermark) -> agnes agnes-image-2.5-flash fallback",
            fallback: "none (clean error; app own-key Gemini/OpenAI optional)",
            dailyCap: 20, ownerDailyCap: 200 },
};
const OWNER_EMAIL = "akshansidd9@gmail.com";
const FIREBASE_PROJECT = "zenvyra-c3e34";
const FIREBASE_ISSUER = "https://securetoken.google.com/" + FIREBASE_PROJECT;
const FIREBASE_JWKS_URL =
  "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com";
// Google Sign-In ID tokens (app uses Play services sign-in, not Firebase
// Auth). The client id is public — it ships in MainActivity.java — not a
// secret. Tokens for any other audience are rejected.
const GOOGLE_CLIENT_ID =
  "409308386197-r43lmpee1ov973urmohtb927npq7qoaf.apps.googleusercontent.com";
const GOOGLE_ISSUERS = new Set(["accounts.google.com", "https://accounts.google.com"]);
const GOOGLE_JWKS_URL = "https://www.googleapis.com/oauth2/v3/certs";
const FACEBOOK_SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
const FACEBOOK_GRAPH_VERSION = "v21.0";
const FACEBOOK_DEFAULT_REDIRECT_URI =
  "https://zenvyra-server.zenvyra.workers.dev/auth/facebook/callback";
const CLOCK_SKEW_SECONDS = 300;
// CORS: the app is a WebView on file:// (Origin "null") plus a native HTTP
// bridge (usually no Origin header at all). Only these origins are reflected;
// anything else gets no Access-Control-Allow-Origin, so browsers block it.
// Honest limit: "null" can also be sent by sandboxed/file pages anywhere, so
// CORS is NOT the security boundary here — the Bearer token is (no cookies
// are used, so there is no ambient authority for a web page to abuse).
const ALLOWED_ORIGINS = new Set([
  "null",
  "file://",
  "http://localhost",
  "https://localhost",
  "http://127.0.0.1",
  "https://127.0.0.1",
]);
// Per-IP hourly limits (KV counter, fail-open on KV error — see rateLimit).
// Generous on purpose: they blunt quota-burning scripts, they are not the
// per-user daily caps. Each counted request costs one extra KV write.
const RATE_LIMITS_PER_HOUR = { facebook: 20, chat: 300, search: 120, voice: 60, video: 30, photo: 60, activation: 20, admin: 120, referral: 20 };
const CHAT_DAILY_LIMIT = 100; // per user per day (UTC)
const CHAT_DAILY_LIMIT_OWNER = 1000;
const MAX_CHAT_MESSAGES = 20;
const MAX_CHAT_CHARS = 12000; // total across messages
const MAX_CHAT_TOKENS = 500;
const BUILDER_MAX_TOKENS = 8192; // Builder Studio: complete project files
const BUILDER_DAILY_LIMIT = 20;
const BUILDER_DAILY_LIMIT_OWNER = 200;
// Optional server-side Gemini (secret GEMINI_API_KEY in Worker settings).
// gemini-2.5-flash was deprecated 2026-12-01; 3.8-flash is the current
// free-tier Flash model, 3.5-flash-lite the lighter fallback. If the secret
// is absent or Gemini errors/quota-fails, Workers AI chain answers instead.
// The key is only sent as a request header to Google; never logged/returned.
// QA round 2 (24 Dec live): 3.8-flash timed out (15s) on consecutive
// chats, lite answered. Lite is primary (fast), 3.8 short-timeout fallback.
const GEMINI_MODEL = "gemini-3.5-flash-lite";
const GEMINI_MODEL_FALLBACK = "gemini-3.8-flash";
const GEMINI_TIMEOUTS_MS = { "gemini-3.5-flash-lite": 8000, "gemini-3.8-flash": 12000 };

/* Free server model registry. The app sends only the stable `id`; upstream
 * model names stay server-side. Every entry is free on an already-configured
 * route: Gemini free key, Agnes Flash $0 trial on AGNES_API_KEY, or the
 * Cloudflare Workers AI free Neuron allowance via the AI binding. No paid
 * model and no new key is introduced here. Availability is reported in
 * /health from the actual secret/binding presence. */
const SERVER_MODELS = [
  { id: "gemini-flash-lite", name: "Gemini Flash Lite", tag: "Fast",
    desc: "Fastest everyday replies. Default Zenvyra brain.",
    provider: "gemini", upstream: GEMINI_MODEL, timeoutMs: 8000 },
  { id: "gemini-flash", name: "Gemini Flash", tag: "Smart",
    desc: "Stronger Gemini answers for harder questions.",
    provider: "gemini", upstream: GEMINI_MODEL_FALLBACK, timeoutMs: 12000 },
  { id: "agnes-3.0-flash", name: "Agnes 3.0 Flash", tag: "Smart",
    desc: "Agnes flagship Flash for coding and agent-style work.",
    provider: "agnes", upstream: "agnes-3.0-flash", timeoutMs: 12000 },
  { id: "agnes-2.5-flash", name: "Agnes 2.5 Flash", tag: "Fast",
    desc: "Quick Agnes replies with a large context window.",
    provider: "agnes", upstream: "agnes-2.5-flash", timeoutMs: 10000 },
  { id: "llama-3.3-70b", name: "Llama 3.3 70B", tag: "Smart",
    desc: "Meta open model on Cloudflare Workers AI.",
    provider: "workers-ai", upstream: CHAT_MODEL, timeoutMs: 12000 },
  { id: "llama-4-scout", name: "Llama 4 Scout", tag: "Balanced",
    desc: "Newer Meta model with long context.",
    provider: "workers-ai", upstream: "@cf/meta/llama-4-scout-17b-16e-instruct", timeoutMs: 12000 },
  { id: "mistral-small-3.1", name: "Mistral Small 3.1", tag: "Balanced",
    desc: "Clean writing and multilingual answers.",
    provider: "workers-ai", upstream: "@cf/mistralai/mistral-small-3.1-24b-instruct", timeoutMs: 12000 },
  { id: "qwen2.5-coder-32b", name: "Qwen2.5 Coder 32B", tag: "Code",
    desc: "Specialist open model for programming help.",
    provider: "workers-ai", upstream: "@cf/qwen/qwen2.5-coder-32b-instruct", timeoutMs: 12000 },
  { id: "gpt-oss-20b", name: "GPT-OSS 20B", tag: "Reasoning",
    desc: "OpenAI open-weight model for step-by-step thinking.",
    provider: "workers-ai", upstream: "@cf/openai/gpt-oss-20b", timeoutMs: 12000 },
  { id: "gemma-4-26b", name: "Gemma 4 26B", tag: "Balanced",
    desc: "Google open model with long context.",
    provider: "workers-ai", upstream: "@cf/google/gemma-4-26b-a4b-it", timeoutMs: 12000 },
];
const DEFAULT_SERVER_MODEL = "gemini-flash-lite";
function serverModelById(id) {
  if (typeof id !== "string" || !id.trim()) return null;
  const wanted = id.trim().toLowerCase();
  return SERVER_MODELS.find((m) => m.id === wanted ||
    m.upstream.toLowerCase() === wanted) || null;
}
function serverModelAvailable(env, model) {
  if (!model) return false;
  if (model.provider === "gemini") return !!(env && env.GEMINI_API_KEY);
  if (model.provider === "agnes") return !!(env && env.AGNES_API_KEY);
  return !!(env && env.AI && typeof env.AI.run === "function");
}
function publicServerModels(env) {
  return SERVER_MODELS.map((m) => ({
    id: m.id, name: m.name, tag: m.tag, desc: m.desc,
    provider: m.provider, upstream: m.upstream, free: true,
    available: serverModelAvailable(env, m),
    default: m.id === DEFAULT_SERVER_MODEL,
  }));
}

// Provider timeouts (QA 24 Dec: a hung Gemini fetch held /chat >95s).
// Env vars may only SHORTEN a timeout (tests / ops tuning), never lengthen
// it past the default, so the worst-case bounds below always hold.
function timeoutMs(env, name, def) {
  const v = Number(env && env[name]);
  return Number.isFinite(v) && v >= 10 ? Math.min(v, def) : def;
}
function isAbortErr(e) {
  return !!(e && (e.name === "AbortError" ||
    /timeout|timed out|aborted/i.test(String(e.message || ""))));
}
async function fetchWithTimeout(url, opts, ms, label) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  try {
    return await fetch(url, { ...(opts || {}), signal: ctrl.signal });
  } catch (e) {
    if (isAbortErr(e)) throw new Error(label + " timeout after " + ms + "ms");
    throw e;
  } finally {
    clearTimeout(timer);
  }
}
// For bindings with no AbortSignal (Workers AI): race the call. The losing
// call may finish in the background, but the response is never held by it.
function withTimeout(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(label + " timeout after " + ms + "ms")), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}
// Safe provider detail for error messages: "<provider> http <status>:
// <provider message>" or "<provider> timeout after <ms>ms". The provider
// message is extracted from the usual error shapes (Agnes uses
// {"detail":"..."}, ElevenLabs {"detail":{"message":...}}, OpenAI-style
// {"error":{"message":...}}), secret/key-shaped text is redacted, control
// chars stripped, truncated to 200 chars. Keys/headers are never included.
function cleanSecret(v) {
  // Tolerate a pasted "Bearer " prefix / stray whitespace in Worker secrets.
  return String(v || "").trim().replace(/^Bearer\s+/i, "").trim();
}
function safeProviderMessage(data, secret) {
  if (!data || typeof data !== "object") return "";
  const d = data.detail;
  let raw = "";
  if (typeof d === "string") raw = d;
  else if (Array.isArray(d)) {
    raw = d.map((x) => (x && (x.msg || x.message)) || "").filter(Boolean).join("; ");
  } else if (d && typeof d === "object") raw = d.message || d.status || "";
  if (!raw && typeof data.message === "string") raw = data.message;
  if (!raw && data.error && typeof data.error === "object") {
    raw = data.error.message || data.error.detail || data.error.code || "";
  }
  if (!raw && typeof data.error === "string") raw = data.error;
  if (!raw && typeof data.code === "string") raw = data.code;
  raw = String(raw || "");
  const sec = cleanSecret(secret);
  if (sec) raw = raw.split(sec).join("[redacted]");
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, "[redacted]")
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ").trim().slice(0, 200);
}
function providerError(label, status, data, secret) {
  const msg = safeProviderMessage(data, secret);
  return new Error(label + " http " + status + (msg ? ": " + msg : ""));
}
function providerDetail(e) {
  const m = String((e && e.message) || "");
  return /^[a-z-]+ (?:http \d{3}|timeout after \d+ms)/i.test(m)
    ? m.slice(0, 240) : "";
}

async function callGeminiModel(env, messages, deadlineAt, model, timeoutCap, maxTokens) {
  const system = messages.filter((m) => m.role === "system").map((m) => m.content).join("\n");
  const contents = messages
    .filter((m) => m.role !== "system")
    .map((m) => ({
      role: m.role === "assistant" ? "model" : "user",
      parts: [{ text: m.content }],
    }));
  while (contents.length && contents[0].role !== "user") contents.shift();
  if (!contents.length) throw new Error("no user turn");
  const cap = timeoutCap || GEMINI_TIMEOUTS_MS[model] || 8000;
  const remaining = deadlineAt ? deadlineAt - Date.now() : cap;
  if (remaining <= 0) throw new Error("gemini timeout after " + cap + "ms");
  const ms = Math.min(timeoutMs(env, "GEMINI_TIMEOUT_MS", cap), remaining);
  const res = await fetchWithTimeout(
    "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": cleanSecret(env.GEMINI_API_KEY) },
      body: JSON.stringify({
        systemInstruction: system ? { parts: [{ text: system }] } : undefined,
        contents,
        generationConfig: { maxOutputTokens: maxTokens || MAX_CHAT_TOKENS },
      }),
    },
    ms, "gemini"
  );
  if (!res.ok) throw await providerHttpError("gemini", res, env.GEMINI_API_KEY, ms);
  const data = await withTimeout(res.json(), ms, "gemini");
  const parts =
    data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts;
  const text = Array.isArray(parts)
    ? parts.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("").trim()
    : "";
  if (!text) throw new Error("gemini empty reply");
  return { reply: text, model };
}
async function providerHttpError(label, res, secret, ms) {
  let data = {};
  try { data = await withTimeout(res.json(), Math.min(ms || 3000, 3000), label); } catch (e) {}
  return providerError(label, res.status, data, secret);
}
async function callAgnesChat(env, messages, deadlineAt, model, timeoutCap, maxTokens) {
  const cap = timeoutCap || 12000;
  const remaining = deadlineAt ? deadlineAt - Date.now() : cap;
  if (remaining <= 0) throw new Error("agnes timeout after " + cap + "ms");
  const ms = Math.min(timeoutMs(env, "AGNES_CHAT_TIMEOUT_MS", cap), remaining);
  const res = await fetchWithTimeout(
    "https://apihub.agnes-ai.com/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cleanSecret(env.AGNES_API_KEY),
      },
      body: JSON.stringify({
        model, messages, max_tokens: maxTokens || MAX_CHAT_TOKENS, temperature: 0.7,
      }),
    },
    ms, "agnes"
  );
  if (!res.ok) throw await providerHttpError("agnes", res, env.AGNES_API_KEY, ms);
  const data = await withTimeout(res.json(), ms, "agnes");
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  let text = choice && choice.message && typeof choice.message.content === "string"
    ? choice.message.content.trim() : "";
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!text) throw new Error("agnes empty reply");
  return { reply: text, model: (data && data.model) || model };
}
function workersAiText(out) {
  if (!out || typeof out !== "object") return "";
  if (typeof out.response === "string" && out.response.trim()) return out.response.trim();
  const choice = Array.isArray(out.choices) ? out.choices[0] : null;
  const content = choice && choice.message ? choice.message.content : "";
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((x) => (x && typeof x.text === "string" ? x.text : ""))
      .join("").trim();
  }
  return "";
}
async function callWorkersAiModel(env, messages, deadlineAt, model, timeoutCap, maxTokens) {
  const cap = timeoutCap || 12000;
  const remaining = deadlineAt ? deadlineAt - Date.now() : cap;
  if (remaining <= 0) throw new Error("workers-ai timeout after " + cap + "ms");
  const ms = Math.min(timeoutMs(env, "WORKERS_AI_TIMEOUT_MS", cap), remaining);
  const out = await withTimeout(
    env.AI.run(model, { messages, max_tokens: maxTokens || MAX_CHAT_TOKENS, temperature: 0.7 }),
    ms, "workers-ai");
  const reply = workersAiText(out).replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!reply) throw new Error("workers-ai empty reply");
  return { reply, model };
}
async function callServerModel(env, messages, deadlineAt, entry, maxTokens) {
  if (!serverModelAvailable(env, entry)) {
    throw new Error(entry.provider + " not configured");
  }
  if (entry.provider === "gemini") {
    return callGeminiModel(env, messages, deadlineAt, entry.upstream, entry.timeoutMs, maxTokens);
  }
  if (entry.provider === "agnes") {
    return callAgnesChat(env, messages, deadlineAt, entry.upstream, entry.timeoutMs, maxTokens);
  }
  return callWorkersAiModel(env, messages, deadlineAt, entry.upstream, entry.timeoutMs, maxTokens);
}

// Must match SALT in make_activation_code.py and LICENSE_SALT in the app.
const LICENSE_SALT = "zenvyra-ai-v1-salt-7f3c9e2b";

/* ---------------- storage ---------------- */

const memoryFallback = new Map();

function storage(env) {
  if (env && env.ZENVYRA_KV && typeof env.ZENVYRA_KV.get === "function") {
    return {
      mode: "kv",
      async get(key) {
        const raw = await env.ZENVYRA_KV.get(key);
        return raw ? JSON.parse(raw) : null;
      },
      async put(key, value, opts) {
        const kvOpts =
          opts && opts.expirationTtl ? { expirationTtl: opts.expirationTtl } : undefined;
        await env.ZENVYRA_KV.put(key, JSON.stringify(value), kvOpts);
      },
    };
  }
  return {
    mode: "memory-fallback",
    async get(key) {
      return memoryFallback.has(key) ? memoryFallback.get(key) : null;
    },
    async put(key, value) {
      memoryFallback.set(key, value);
    },
  };
}

/* ---------------- helpers ---------------- */

function corsHeaders(request) {
  const origin = request && request.headers ? request.headers.get("Origin") : null;
  const headers = {
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'",
    "Cache-Control": "no-store",
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(status, body, request, extraHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request),
      ...(extraHeaders || {}) },
  });
}
// Only for data that is IDENTICAL for everyone (version, auth config).
// Private/protected responses always keep Cache-Control: no-store.
function publicJson(status, body, request, maxAgeSeconds) {
  return jsonResponse(status, body, request,
    { "Cache-Control": "public, max-age=" + maxAgeSeconds });
}

function failResponse(status, error, message, request) {
  return jsonResponse(status, { ok: false, error, message }, request);
}

// Device ids (referral one-claim-per-device hash only; NOT an identity
// any more — guest accounts are disabled).
function validDeviceId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(id);
}

/* -------- auth: Google / Firebase ID tokens + Facebook sessions -------- */

function base64UrlEncode(bytes) {
  let bin = "";
  const arr = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  for (let i = 0; i < arr.length; i += 8192) {
    bin += String.fromCharCode.apply(null, arr.subarray(i, i + 8192));
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecodeToString(part) {
  const b64 = part.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((part.length + 3) % 4);
  return atob(b64);
}

function base64UrlDecodeToBytes(part) {
  const bin = base64UrlDecodeToString(part);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

function parseJwt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
  try {
    const header = JSON.parse(base64UrlDecodeToString(parts[0]));
    const payload = JSON.parse(base64UrlDecodeToString(parts[1]));
    if (!header || typeof header !== "object" || !payload || typeof payload !== "object") {
      return null;
    }
    return { header, payload, signingInput: parts[0] + "." + parts[1], signature: parts[2] };
  } catch {
    return null;
  }
}

async function hmacKey(secret) {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign", "verify"]
  );
}

async function sha256Hex(text) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(text || "")));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function signHs256Jwt(env, payload) {
  const enc = (obj) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
  const signingInput = enc({ alg: "HS256", typ: "JWT", kid: "fb-session-v1" }) +
    "." + enc(payload);
  const sig = await crypto.subtle.sign(
    "HMAC", await hmacKey(env.AUTH_SECRET),
    new TextEncoder().encode(signingInput));
  return signingInput + "." + base64UrlEncode(sig);
}

async function issueFacebookSession(env, fbId, email) {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    sub: "facebook:" + fbId,
    jti: newId("fb"),
    typ: "facebook-session",
    iss: "zenvyra-server",
    aud: "zenvyra-app",
    email: email || null,
    iat: now,
    exp: now + FACEBOOK_SESSION_TTL_SECONDS,
  };
  return { token: await signHs256Jwt(env, payload), expiresAt: payload.exp };
}

function authError(status, error, message) {
  return { ok: false, status, error, message };
}

function checkTimes(payload) {
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || typeof payload.iat !== "number") return "invalid";
  if (payload.exp <= now) return "expired";
  if (payload.iat > now + CLOCK_SKEW_SECONDS) return "invalid";
  if (typeof payload.nbf === "number" && payload.nbf > now + CLOCK_SKEW_SECONDS) return "invalid";
  return "ok";
}

/* HS256 tokens are ONLY server-issued Facebook sessions now. Anything
   else HS256 — including every old guest token — is rejected, so old
   app versions cannot keep using a guest account. */
async function verifyFacebookSession(env, jwt) {
  const p = jwt.payload;
  if (p.typ === "guest") {
    return authError(401, "guest_disabled",
      "Guest accounts are disabled. Please sign in with Google or Facebook.");
  }
  if (!env || !env.AUTH_SECRET) {
    return authError(503, "auth_not_configured",
      "Sign-in is not set up on the server yet. Please try again later.");
  }
  if (p.typ !== "facebook-session" || p.iss !== "zenvyra-server" ||
      p.aud !== "zenvyra-app" ||
      typeof p.sub !== "string" || !/^facebook:[0-9]{1,32}$/.test(p.sub)) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again with Google or Facebook.");
  }
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "HMAC", await hmacKey(env.AUTH_SECRET),
      base64UrlDecodeToBytes(jwt.signature),
      new TextEncoder().encode(jwt.signingInput));
  } catch { valid = false; }
  if (!valid) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again with Google or Facebook.");
  }
  const times = checkTimes(p);
  if (times === "expired") {
    return authError(401, "token_expired", "Sign-in expired. Please sign in again with Google or Facebook.");
  }
  if (times !== "ok") {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again with Google or Facebook.");
  }
  return { ok: true, typ: "facebook", identity: p.sub, sub: p.sub,
    email: typeof p.email === "string" && p.email ? p.email : null,
    isOwner: false };
}

/* ---- Facebook Login (OAuth code flow; needs a real Meta app) ----
   Enabled only when FB_APP_ID + FB_APP_SECRET (+ AUTH_SECRET) secrets
   exist. Without them /auth/config reports facebook disabled and the
   app/website hide the button — no fake login. The Meta app must list
   FACEBOOK_DEFAULT_REDIRECT_URI (or env FB_REDIRECT_URI) as a Valid
   OAuth Redirect URI, with public_profile + email permissions. */
function facebookConfig(env) {
  const appId = env && typeof env.FB_APP_ID === "string" ? env.FB_APP_ID.trim() : "";
  const appSecret = env && typeof env.FB_APP_SECRET === "string" ? env.FB_APP_SECRET : "";
  const redirectUri = env && typeof env.FB_REDIRECT_URI === "string" && env.FB_REDIRECT_URI
    ? env.FB_REDIRECT_URI : FACEBOOK_DEFAULT_REDIRECT_URI;
  return { appId, appSecret, redirectUri,
    enabled: !!(appId && appSecret && env && env.AUTH_SECRET) };
}

async function facebookState(env, platform, nonce) {
  const payload = { platform, nonce,
    exp: Math.floor(Date.now() / 1000) + 600 };
  const body = base64UrlEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(env.AUTH_SECRET),
    new TextEncoder().encode("fb-state|" + body));
  return body + "." + base64UrlEncode(sig);
}

async function verifyFacebookState(env, state) {
  if (typeof state !== "string" || !state.includes(".")) return null;
  const [body, sig] = state.split(".");
  let valid = false;
  try {
    valid = await crypto.subtle.verify("HMAC", await hmacKey(env.AUTH_SECRET),
      base64UrlDecodeToBytes(sig),
      new TextEncoder().encode("fb-state|" + body));
  } catch { valid = false; }
  if (!valid) return null;
  try {
    const payload = JSON.parse(base64UrlDecodeToString(body));
    if (!payload || payload.exp <= Math.floor(Date.now() / 1000)) return null;
    if (payload.platform !== "app" && payload.platform !== "web") return null;
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(payload.nonce || "")) return null;
    return payload;
  } catch { return null; }
}

function facebookResultRedirect(platform, data) {
  const encoded = base64UrlEncode(new TextEncoder().encode(JSON.stringify(data)));
  const target = platform === "app"
    ? "zenvyra://auth#fb=" + encoded
    : "/#fb=" + encoded;
  return new Response(null, { status: 302, headers: { Location: target,
    "Cache-Control": "no-store" } });
}

// Google JWKS caches, one per JWKS URL (module-level; Workers reuse
// isolates). Honours Cache-Control max-age, clamped; a kid miss forces one
// refetch (key rotation), throttled per URL.
const jwksCaches = new Map();

async function fetchJwks(url, force) {
  const now = Date.now();
  const cache = jwksCaches.get(url);
  if (!force && cache && cache.expiresAt > now) return cache.keys;
  // Kid-miss refetch is throttled so random-kid tokens cannot make every
  // request hammer Google's JWKS endpoints.
  if (force && cache && now - cache.fetchedAt < 60000) return cache.keys;
  const res = await fetchWithTimeout(url, {}, 5000, "jwks");
  if (!res || !res.ok) throw new Error("jwks http " + (res && res.status));
  const data = await withTimeout(res.json(), 5000, "jwks");
  const keys = data && Array.isArray(data.keys) ? data.keys : [];
  if (!keys.length) throw new Error("jwks empty");
  let maxAge = 3600;
  const cc = res.headers && typeof res.headers.get === "function"
    ? res.headers.get("Cache-Control") : null;
  const m = cc && cc.match(/max-age=(\d+)/);
  if (m) maxAge = Math.min(86400, Math.max(60, parseInt(m[1], 10) || 3600));
  jwksCaches.set(url, { keys, expiresAt: now + maxAge * 1000, fetchedAt: now });
  return keys;
}

async function verifyGoogleIdToken(jwt) {
  const p = jwt.payload;
  // Route by iss BEFORE verification. iss is unverified at this point, but
  // it only selects which JWKS/audience to verify against — a forged iss
  // still has to pass that issuer's signature + aud checks below.
  let cfg = null;
  if (p.iss === FIREBASE_ISSUER) {
    cfg = { jwksUrl: FIREBASE_JWKS_URL, aud: FIREBASE_PROJECT };
  } else if (GOOGLE_ISSUERS.has(p.iss)) {
    cfg = { jwksUrl: GOOGLE_JWKS_URL, aud: GOOGLE_CLIENT_ID };
  }
  if (!cfg) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  if (typeof jwt.header.kid !== "string" || !jwt.header.kid) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  let keys;
  try {
    keys = await fetchJwks(cfg.jwksUrl, false);
    if (!keys.some((k) => k && k.kid === jwt.header.kid)) keys = await fetchJwks(cfg.jwksUrl, true);
  } catch (e) {
    console.error("jwks fetch failed:", e && e.message);
    return authError(503, "auth_unavailable", "Sign-in check is temporarily unavailable. Please try again in a few minutes.");
  }
  const jwk = keys.find((k) => k && k.kid === jwt.header.kid);
  if (!jwk) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  let valid = false;
  try {
    const key = await crypto.subtle.importKey(
      "jwk",
      { kty: jwk.kty, n: jwk.n, e: jwk.e, alg: "RS256", ext: true },
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"]
    );
    valid = await crypto.subtle.verify(
      "RSASSA-PKCS1-v1_5",
      key,
      base64UrlDecodeToBytes(jwt.signature),
      new TextEncoder().encode(jwt.signingInput)
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  if (p.aud !== cfg.aud ||
      typeof p.sub !== "string" || !p.sub || p.sub.length > 128) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  const times = checkTimes(p);
  if (times === "expired") {
    return authError(401, "token_expired", "Sign-in expired. Please sign in again.");
  }
  if (times !== "ok") {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  const email = typeof p.email === "string" && p.email ? p.email.toLowerCase() : null;
  const emailVerified = !!email && p.email_verified === true;
  return {
    ok: true,
    typ: "google",
    // Verified email preserves existing KV data; otherwise namespace the sub
    // so an unverified email claim can never claim someone else's data.
    identity: emailVerified ? email : "google:" + p.sub,
    sub: p.sub,
    email: emailVerified ? email : null,
    isOwner: emailVerified && email === OWNER_EMAIL,
  };
}

// Server-internal lookup cache (never served to clients): the banned
// blob was read from KV on EVERY protected request. 15s TTL; /admin/ban
// invalidates it in its own isolate, other isolates catch up within 15s.
let bannedCache = { value: null, expiresAt: 0 };
async function bannedList(store) {
  const now = Date.now();
  if (bannedCache.value && bannedCache.expiresAt > now) return bannedCache.value;
  const banned = (await store.get("admin:banned")) || {};
  bannedCache = { value: banned, expiresAt: now + 15000 };
  return banned;
}

async function authenticate(request, env, store) {
  const header = request.headers.get("Authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) {
    return authError(401, "unauthorized",
      "Please sign in with Google or Facebook to continue.");
  }
  const jwt = parseJwt(m[1].trim());
  if (!jwt) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  let auth = null;
  if (jwt.header.alg === "HS256") auth = await verifyFacebookSession(env, jwt);
  else if (jwt.header.alg === "RS256") auth = await verifyGoogleIdToken(jwt);
  else return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  if (auth && auth.ok && store && !auth.isOwner) {
    try {
      const banned = await bannedList(store);
      if (banned && banned[auth.identity]) {
        return authError(403, "account_banned", "This account has been suspended. Contact support via Help & Support in the app.");
      }
    } catch (e) { console.error("ban check failed:", e && e.message); }
  }
  return auth;
  return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
}

/* ---------------- per-IP rate limiting ---------------- */

// KV counter per IP per hour. Fail-open: if KV errors, the request proceeds
// (availability over strictness; per-user daily caps still apply). Counters
// are read-modify-write, so parallel bursts can exceed the limit somewhat.
async function rateLimit(store, request, bucket) {
  const limit = RATE_LIMITS_PER_HOUR[bucket];
  if (!limit) return { allowed: true };
  const ip =
    request.headers.get("cf-connecting-ip") ||
    (request.headers.get("x-forwarded-for") || "").split(",")[0].trim() ||
    "unknown";
  const hour = Math.floor(Date.now() / 3600000);
  const key = "rl:" + bucket + ":" + encodeURIComponent(ip).slice(0, 64) + ":" + hour;
  try {
    const used = (await store.get(key)) || 0;
    if (used >= limit) {
      return { allowed: false, limit, used,
        retryAfterSeconds: Math.max(1, 3600 - Math.floor(Date.now() / 1000) % 3600) };
    }
    await store.put(key, used + 1, { expirationTtl: 7200 });
    return { allowed: true, limit, used: used + 1 };
  } catch (e) {
    console.error("rate limit kv error (fail-open):", e && e.message);
    return { allowed: true, limit };
  }
}

async function readBody(request, maxBytes) {
  const text = await request.text();
  if (text.length > (maxBytes || MAX_BODY_BYTES)) return { error: "body_too_large" };
  if (!text) return { body: {} };
  try {
    const body = JSON.parse(text);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return { error: "invalid_json" };
    }
    return { body };
  } catch {
    return { error: "invalid_json" };
  }
}

function newId(prefix) {
  const rand =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return prefix + "_" + Date.now().toString(36) + rand;
}

/* ---------------- activation codes (ported from make_activation_code.py) ---------------- */

function cyrb53(str, seed) {
  let h1 = 0xdeadbeef ^ (seed || 0);
  let h2 = 0x41c6ce57 ^ (seed || 0);
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

function base36(n, width) {
  let s = n.toString(36).toUpperCase();
  while (s.length < width) s = "0" + s;
  return s.slice(-width);
}

function timingSafeEqualStr(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// v2 checksum: last 6 base36 chars of HMAC-SHA256(ACTIVATION_SALT,
// "v2|<serial>|<expiry>") first 8 bytes as a big integer. Same code format
// as legacy, but the salt is a server-only secret, so codes cannot be minted
// from anything shipped in the app. Generator change (owner side, later):
//   digest = hmac.new(SALT.encode(), f"v2|{serial}|{expiry}".encode(),
//                     hashlib.sha256).digest()
//   check = base36(int.from_bytes(digest[:8], "big"), 6)
// v2 codes verify ONLY here (server-primary); the app's offline fallback
// still understands legacy codes only, which stay accepted so existing
// codes and the owner unlock keep working until legacy is sunset.
async function activationV2Check(env, serial, expiry) {
  const sig = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.ACTIVATION_SALT),
    new TextEncoder().encode("v2|" + serial + "|" + expiry)
  );
  const bytes = new Uint8Array(sig);
  let n = 0n;
  for (let i = 0; i < 8; i++) n = (n << 8n) | BigInt(bytes[i]);
  let s36 = n.toString(36).toUpperCase();
  while (s36.length < 6) s36 = "0" + s36;
  return s36.slice(-6);
}

async function verifyActivationCode(code, env) {
  if (typeof code !== "string") return { valid: false, reason: "invalid_format" };
  const m = code.trim().toUpperCase().match(/^ZENVYRA-([A-Z0-9]{6})-([0-9]{8})-([A-Z0-9]{6})$/);
  if (!m) return { valid: false, reason: "invalid_format" };
  let scheme = null;
  // Hardened: legacy (app-shipped salt) codes are NO LONGER accepted for
  // paid Pro — anyone could mint them from the app file. Only the owner
  // unlock (expiry 99991231) keeps the legacy path. Paid codes must be v2
  // (server-secret HMAC) and are verified + bound to one identity below.
  const legacyExpect = base36(cyrb53(LICENSE_SALT + "|" + m[1] + "|" + m[2]), 6);
  if (m[2] === "99991231" && timingSafeEqualStr(legacyExpect, m[3])) {
    scheme = "legacy-owner";
  } else if (env && env.ACTIVATION_SALT) {
    const v2Expect = await activationV2Check(env, m[1], m[2]);
    if (timingSafeEqualStr(v2Expect, m[3])) scheme = "v2";
  }
  if (!scheme) return { valid: false, reason: "invalid_checksum" };
  const y = +m[2].slice(0, 4);
  const mo = +m[2].slice(4, 6) - 1;
  const d = +m[2].slice(6, 8);
  // End of the expiry day, UTC (the app uses local time; close enough for a
  // server check, and owner codes use 99991231 which never expires).
  const expiryMs = Date.UTC(y, mo, d, 23, 59, 59);
  const owner = m[2] === "99991231";
  const expired = !owner && expiryMs <= Date.now();
  return {
    valid: !expired,
    owner,
    expired,
    scheme,
    serial: m[1],
    expiry: owner ? null : new Date(expiryMs).toISOString(),
    ...(expired ? { reason: "expired" } : {}),
  };
}

/* ---------------- domain logic ---------------- */

async function getCredits(store, user) {
  let record = await store.get("credits:" + user);
  if (!record) {
    record = { balance: { ...STARTER_CREDITS }, starterGrantedAt: Date.now() };
    await store.put("credits:" + user, record);
    return record;
  }
  // Migrate older records: every feature balance must be a finite number.
  if (!record.balance || typeof record.balance !== "object") record.balance = {};
  let changed = false;
  for (const f of FEATURES) {
    if (!Number.isFinite(record.balance[f])) {
      record.balance[f] = STARTER_CREDITS[f] || 0;
      changed = true;
    }
  }
  if (changed) await store.put("credits:" + user, record);
  return record;
}

/* ---------------- Refer & Earn ----------------
 * KV layout:
 *   referral:user:<identity>    {code, createdAt, referrals, tokensEarned,
 *                                referredByCode, referredAt}
 *   referral:code:<CODE>        {identity, createdAt}
 *   referral:claimed:<identity> {code, referrer, at}   (one per identity)
 *   referral:device:<sha256>    {identity, code, at}   (one per device)
 *   referral:day:<identity>:<YYYY-MM-DD>  rewards granted that day
 *   admin:referrals             {claims, tokensGranted}
 * The code is an HMAC of the identity (AUTH_SECRET), so it reveals neither
 * the email nor the device id, and cannot be forged for another identity.
 * Collisions (astronomically unlikely at 8 chars) get a numeric suffix. */
const REFERRAL_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O/1/I/L
function normalizeReferralCode(raw) {
  if (typeof raw !== "string") return null;
  let code = raw.trim().toUpperCase();
  const m = code.match(/[?&]ref=([A-Za-z0-9-]+)/i); // accept a pasted link too
  if (m) code = m[1].toUpperCase();
  code = code.replace(/^ZEN-?/, "").replace(/[^A-Z0-9]/g, "");
  return /^[A-Z0-9]{6,12}$/.test(code) ? code : null;
}
async function referralCodeFor(env, identity, store) {
  const secret = (env && (env.AUTH_SECRET || env.ACTIVATION_SALT)) || LICENSE_SALT;
  const sig = await crypto.subtle.sign("HMAC", await hmacKey(secret),
    new TextEncoder().encode("referral|" + identity));
  const bytes = new Uint8Array(sig);
  let code = "";
  for (let i = 0; i < 8; i++) code += REFERRAL_ALPHABET[bytes[i] % REFERRAL_ALPHABET.length];
  // Collision guard: if another identity already owns this code, suffix it.
  for (let n = 0; n < 20; n++) {
    const candidate = n === 0 ? code : code + n;
    const owner = await store.get("referral:code:" + candidate);
    if (!owner || owner.identity === identity) return candidate;
  }
  return code + Date.now().toString(36).toUpperCase().slice(-3);
}
async function getReferralProfile(store, env, identity) {
  let profile = await store.get("referral:user:" + identity);
  if (!profile || !profile.code) {
    const code = await referralCodeFor(env, identity, store);
    profile = { code, createdAt: Date.now(), referrals: 0, tokensEarned: 0,
      referredByCode: profile && profile.referredByCode || null,
      referredAt: profile && profile.referredAt || null };
    await store.put("referral:user:" + identity, profile);
    await store.put("referral:code:" + code, { identity, createdAt: profile.createdAt });
  }
  return profile;
}
function referralView(profile, balance) {
  return {
    ok: true,
    code: profile.code,
    link: REFERRAL_BASE_URL + "?ref=" + profile.code,
    rewardTokens: REFERRAL_REWARD_TOKENS,
    referrals: profile.referrals || 0,
    tokensEarned: profile.tokensEarned || 0,
    alreadyReferred: !!profile.referredByCode,
    balance: balance || null,
  };
}

function trialView(record, created) {
  const endsAt = record.startedAt + TRIAL_DAYS * 24 * 60 * 60 * 1000;
  const now = Date.now();
  return {
    ok: true,
    user: record.user,
    created,
    trialDays: TRIAL_DAYS,
    startedAt: new Date(record.startedAt).toISOString(),
    endsAt: new Date(endsAt).toISOString(),
    active: now < endsAt,
    daysLeft: Math.max(0, Math.ceil((endsAt - now) / (24 * 60 * 60 * 1000))),
    priceInrPerMonth: PRICE_INR_PER_MONTH,
  };
}

/* ---------------- admin registry / usage ---------------- */
// Lightweight registry so the owner dashboard has real numbers without a
// database: admin:users {identity:{typ,firstSeen,lastSeen}}, capped and
// write-throttled (only new users or >1h since lastSeen write).
let versionCache = { body: null, expiresAt: 0 };
const touchSeenCache = new Map(); // identity -> last KV check (this isolate)
async function touchUser(store, auth) {
  try {
    const now = Date.now();
    // The admin:users blob (up to 5,000 users) was read on EVERY
    // protected request. If this isolate checked this user within the
    // hour, lastSeen is fresh enough for the dashboard — skip the read.
    const seenAt = touchSeenCache.get(auth.identity);
    if (seenAt && now - seenAt < 3600000) return;
    const users = (await store.get("admin:users")) || {};
    const rec = users[auth.identity];
    if (rec && now - (rec.lastSeen || 0) < 3600000) {
      touchSeenCache.set(auth.identity, now);
      return;
    }
    users[auth.identity] = {
      typ: auth.typ, firstSeen: rec ? rec.firstSeen : now, lastSeen: now,
    };
    const keys = Object.keys(users);
    if (keys.length > 5000) {
      keys.sort((a, b) => (users[a].lastSeen || 0) - (users[b].lastSeen || 0));
      for (const k of keys.slice(0, keys.length - 5000)) delete users[k];
    }
    await store.put("admin:users", users);
    if (touchSeenCache.size > 10000) touchSeenCache.clear();
    touchSeenCache.set(auth.identity, now);
  } catch (e) { console.error("touchUser failed:", e && e.message); }
}
async function bumpUsage(store, feature, outcome) {
  try {
    const day = new Date().toISOString().slice(0, 10);
    const key = "admin:usage:" + day;
    const usage = (await store.get(key)) || {};
    usage[feature] = (usage[feature] || 0) + 1;
    if (outcome === "ok" || outcome === "failed") {
      usage[feature + "_" + outcome] = (usage[feature + "_" + outcome] || 0) + 1;
    }
    await store.put(key, usage, { expirationTtl: 40 * 24 * 3600 });
  } catch (e) { console.error("bumpUsage failed:", e && e.message); }
}

// Optional ?limit=&offset= for list routes. No params = full list
// (current app behaviour unchanged); limit is clamped 1..200.
function paginate(list, url) {
  const rawLimit = url.searchParams.get("limit");
  if (rawLimit === null) return { items: list, total: list.length };
  const limit = Math.min(200, Math.max(1, parseInt(rawLimit, 10) || 50));
  const offset = Math.max(0, parseInt(url.searchParams.get("offset"), 10) || 0);
  return { items: list.slice(offset, offset + limit), total: list.length,
    limit, offset };
}

/* ---------------- routes ---------------- */

const PROTECTED_ROUTES = new Set([
  "POST /trial/start",
  "GET /credits",
  "POST /credits/spend",
  "GET /referral",
  "POST /referral/claim",
  "POST /activation/verify",
  "POST /tasks",
  "GET /tasks",
  "POST /tasks/update",
  "POST /memory",
  "GET /memory",
  "POST /memory/delete",
  "POST /chat",
  "POST /search",
  "POST /voice",
  "POST /photo",
  "POST /vision",
  "POST /video",
  "GET /video/status",
  "GET /admin/stats",
  "POST /admin/revenue",
  "POST /admin/ban",
  "POST /admin/activation",
]);


// Public policy pages (no auth): shareable links for selling / store listings.
const POLICY_PAGES = {
"privacy":{title:"Privacy Policy",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>Who we are</h3><p>Zenvyra.ai (the app is called Zenvyra AI) is produced by Akshan Sidd. This policy explains, in plain words, what data the app uses, where it goes, and the choices you have. Questions or requests: use Help & Support inside the app (WhatsApp support). We do not have a support email or postal address for this service, so please use the in-app route.</p><h3>Data stored on your phone</h3><p>Chats, photos, projects, skills, settings and any API keys you paste in Settings are stored on your phone. Your chat history is not uploaded to our server. API keys you add are sent only to the provider they belong to, never to the Zenvyra server, and are never included in data exports. Keep your phone and your keys safe; anyone with your unlocked phone may be able to use them.</p><h3>Google sign-in</h3><p>If you sign in with Google, the app receives your name, email address and profile photo from Google so it can personalise the app and verify your account with our server. We never receive or store your Google password. Sign-in with Google or Facebook is required to use the app. For Facebook sign-in, Facebook shares your name, profile photo and (if you allow it) email with us, and our server issues a secure session token for your account. Please do not share your sign-in tokens.</p><h3>Free server features</h3><p>When you use free server chat, search, Deep Research, Feed or premium voice without your own key, the text you send (your message, search query or voice text) goes to the Zenvyra server, which forwards it to the AI provider that answers it \u2014 for example Google Gemini or Cloudflare Workers AI for chat, Tavily for search, and ElevenLabs for premium voice when that feature is switched on. Those providers process the content under their own privacy policies and terms. Our server does not store your chat messages; it only counts daily usage so free limits work fairly.</p><h3>Sync data on our server</h3><p>To run your trial, Pro activation, credits and features across sessions, our server stores a small amount of account data under your verified Google email or your Facebook account id: trial start date, credit counts, daily usage counts, task titles and results, scheduled reminders, and memory notes you choose to sync. We do not sell this data and we do not use it for advertising.</p><h3>Your own API keys and third parties</h3><p>If you select a provider with your own key (such as Gemini, Groq or OpenRouter), your message goes directly from your phone to that provider and their policies apply. Photo generation may use a free third-party image service, and links you open (for example WhatsApp, YouTube or a website) take you to those services, which have their own policies. We are not responsible for third-party services, but we only connect to them to provide the feature you asked for.</p><h3>Payments</h3><p>Pro is paid by UPI outside the app's own payment system: you pay with your UPI app or by scanning the QR code, then send the payment screenshot to us on WhatsApp so we can send your activation code. We never see or store your card number, bank password, UPI PIN or OTP \u2014 never share those with anyone, including us. Your payment screenshot and WhatsApp number are used only to verify payment and provide support.</p><h3>Microphone, notifications and permissions</h3><p>The microphone runs only when you tap a mic or voice button, and speech recognition may be provided by your phone's built-in service. The app asks only for the permissions a feature needs. There is no analytics SDK and no ad tracking in the app.</p><h3>How long we keep data, and deletion</h3><p>Phone data stays until you delete it in the app, reset app data, or uninstall. Server sync data (trial, credits, tasks, reminders, memory notes) is kept while your account is in use so the service works. To request deletion of your server data, contact us through Help & Support in the app (WhatsApp) from the account or device you used, and tell us clearly that you want your Zenvyra server data deleted. We will verify it is really you (for example by your Google email or device details) and delete the sync data we hold, except records we must keep for payment, fraud-prevention or legal reasons. Deleting server data may end your trial/Pro status and synced memory, and cannot be undone.</p><h3>Children</h3><p>Zenvyra AI is not directed at children under 13, and paid Pro should only be bought by an adult or with a parent/guardian's permission. If you believe a child has given us personal data, contact us through Help & Support and we will delete it.</p><h3>Security and changes</h3><p>We use sign-in verification, encrypted connections and daily limits to protect the service, but no system is perfectly secure, so please use a screen lock and keep your keys private. We may update this policy as the app grows; important changes will be shown in the app, and the effective date at the top will change. Continuing to use the app after a change means you accept the updated policy.</p>"},
"terms":{title:"Terms of Service",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>Welcome</h3><p>These Terms are an agreement between you and Zenvyra.ai, produced by Akshan Sidd, for using the Zenvyra AI app and its server features. By using the app you accept these Terms, our Privacy Policy, Refund & Cancellation Policy and Acceptable Use rules. If you do not agree, please do not use the app. Contact: Help & Support inside the app (WhatsApp support).</p><h3>What Zenvyra AI is</h3><p>Zenvyra AI is an AI assistant app: chat, voice, tools, photo creation, video prompts and storyboards, research and related features. Some features run free through our server with daily limits, some run through API keys you add yourself, and some features may be added, changed or removed over time. Real video generation runs free through our server with daily limits when switched on; Video Studio also creates prompts and storyboards.</p><h3>Trial, Pro and activation</h3><p>New users get a 7-day free trial. After the trial, Pro costs \u20b999 per month (30 days) or \u20b9899 per year (365 days) unless a different price is shown in the app before you pay. Payment is by UPI, then you send the payment screenshot on WhatsApp and receive an activation code. A code is for one account/device, is non-transferable, and must not be shared, sold or published. Pro runs for the period shown when you activate (30 days for the Monthly plan, 365 days for the Yearly plan) and does not auto-renew or auto-charge you; you choose whether to pay again. We may refuse or cancel activation obtained by fraud, fake screenshots, chargebacks or abuse.</p><h3>Free limits, credits and availability</h3><p>Free server features depend on free provider quotas that we do not control. Daily limits, credits, models and features may change, pause or run out for the day, and we do not guarantee uptime, speed, any particular AI model, or that a free feature will always be available. Credits are a usage counter, not money, and have no cash value. If you add your own API key, that provider's limits, pricing and terms apply to you directly.</p><h3>AI answers can be wrong</h3><p>AI output can be incomplete, outdated or simply wrong, and may sound confident while being incorrect. Zenvyra AI does not provide medical, legal, financial, tax or other professional advice. Always verify important matters yourself or with a qualified professional before acting. You are responsible for checking AI output before you rely on it, publish it, or use it in business, studies or legal/financial decisions.</p><h3>Your content and responsibility</h3><p>You keep ownership of the content you create. You give us permission to process your messages, files and prompts only as needed to operate the service (for example sending them to the AI provider that answers you). You are fully responsible for content you generate, upload, publish or share using the app, including making sure you have the rights to any text, image, voice or music you use and that your content does not break the law or anyone else's rights. Do not present AI output as a real person, real event or official statement when it is not.</p><h3>Our app and brand</h3><p>The Zenvyra name, logo, app design and software belong to Zenvyra.ai / Akshan Sidd. These Terms do not give you any right to copy, resell, reverse-engineer for misuse, or pass off the app or brand as your own. Feedback you send us may be used to improve the app without payment to you.</p><h3>Accounts, suspension and trial abuse</h3><p>Use only your own Google account and your own API keys. Do not create multiple accounts or devices to abuse the free trial or free limits, do not bypass payment, activation, rate limits or security, and do not attack, overload or scrape our server. We may limit, suspend or close access, and cancel activation, if we reasonably believe there is abuse, fraud, chargeback misuse, illegal use or a serious breach of these Terms. Where practical we will tell you why through support.</p><h3>Third-party providers</h3><p>Chat, search, voice, photo and other features may be provided by third parties such as Google, Cloudflare, Tavily, ElevenLabs and the provider of any key you add. Their terms and policies also apply, and their services may change or stop. We are not responsible for third-party outages, content or charges on your own provider accounts.</p><h3>Price and feature changes</h3><p>We may change prices, plans, limits or features for the future. Changes will be shown in the app before they affect a new payment; a price change does not change a Pro period you have already paid for. If a paid feature is permanently removed during your paid period, contact support and we will offer a fair solution under the Refund Policy.</p><h3>Liability</h3><p>The app is provided 'as is' and 'as available'. To the maximum extent allowed by law, we are not liable for indirect or consequential loss, loss of data, profits or business, or for decisions you make based on AI output. Nothing in these Terms limits liability that cannot legally be limited. Our total liability for a paid claim will not exceed the amount you paid us for Pro in the 3 months before the claim.</p><h3>Ending use, law and disputes</h3><p>You may stop using the app at any time and request server-data deletion as described in the Privacy Policy. These Terms are governed by the laws of India. If there is a problem, please contact us first through Help & Support in the app so we can try to solve it quickly and fairly; if it cannot be solved, disputes will be handled by the competent courts in India. If any part of these Terms is found unenforceable, the rest remains in effect.</p>"},
"refund":{title:"Refund & Cancellation Policy",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>How payment works</h3><p>Pro costs \u20b999 per month (30 days) or \u20b9899 per year (365 days), unless a different price is shown in the app before you pay. You pay by UPI using your own UPI app or the QR code, send the payment screenshot on WhatsApp through Help & Support, and receive an activation code. Pro runs 30 days (Monthly) or 365 days (Yearly) from activation. There is no auto-renewal and no auto-charge: when Pro ends, you simply choose whether to pay again.</p><h3>Digital service</h3><p>Zenvyra AI Pro is a digital service that starts as soon as your activation code is issued and used. Because of this, a Pro period that has already been used is generally non-refundable, and we do not refund unused days if you simply change your mind, stop using the app, or your own API key/provider stops working.</p><h3>When we will refund or fix it</h3><p>Contact support within 7 days of payment if: you paid twice for the same plan period (duplicate payment), your payment succeeded but activation failed and we cannot fix it, or we permanently remove a paid feature during your paid period with no fair alternative. In these cases we will first try to activate or extend your Pro; if that is not possible, we will refund the affected payment to the same UPI account it came from. Refunds are normally processed within 7 working days after approval; your bank/UPI app may take extra time to show it.</p><h3>What is not refundable</h3><p>We cannot refund payments sent to a wrong UPI ID that is not ours, payments where no screenshot/proof can be verified, activation codes that were shared, sold or used on another account, or accounts suspended for fraud, fake screenshots, chargeback misuse or serious abuse. Free trial time and free credits have no cash value.</p><h3>Cancellation</h3><p>There is nothing to cancel to stop future charges, because we never auto-charge you. If you do not pay again, Pro simply ends at the end of your paid period and the app returns to trial-ended/free limits. You may also ask us to delete your server data as described in the Privacy Policy; deleting data does not create a refund for a used period.</p><h3>How to ask</h3><p>Use Help & Support inside the app (WhatsApp), send your payment screenshot, UPI transaction/reference ID, date and the Google email or device you activated on, and explain the problem. Please contact us first before raising a bank chargeback, so we can fix genuine mistakes quickly. Fake or abusive chargebacks may lead to suspension.</p>"},
"acceptable":{title:"Acceptable Use Policy",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>Use Zenvyra AI fairly</h3><p>These rules keep the app safe and free limits fair for everyone. Breaking them may lead to limits, suspension or closure of access, and cancellation of activation obtained through abuse.</p><h3>Do not use the app to</h3><p>\u2022 break any law, or help with fraud, scams, spam, phishing or impersonation;<br>\u2022 harass, threaten, defame or harm any person, or create sexual content involving minors or non-consenting people;<br>\u2022 create or spread content that presents fake events, fake statements or a real person's likeness/voice as genuine;<br>\u2022 copy or distribute copyrighted text, images, music or video you do not have rights to;<br>\u2022 generate malware, attack systems, or bypass security, payment, activation or rate limits;<br>\u2022 abuse the free trial or free quota with multiple accounts/devices, bots or automation;<br>\u2022 share, sell or publish activation codes, or use someone else's account or API key.</p><h3>AI content responsibility</h3><p>You are responsible for AI output you publish or act on. Check facts, respect copyright and privacy, label AI-generated content where the platform you post on requires it, and do not use AI output as medical, legal or financial advice. If your content causes a claim against us because you broke these rules or the law, you are responsible for that claim to the extent allowed by law.</p><h3>Reporting problems</h3><p>If you see misuse, a payment problem or content that should not have been generated, contact us through Help & Support in the app (WhatsApp) with details. We may remove access, refuse activation or take other reasonable steps to protect users and the service.</p>"}
};
function policyHtml(page) {
  const nav = Object.keys(POLICY_PAGES).map((k) =>
    '<a href="/' + (k === "acceptable" ? "acceptable-use" : k) + '">' + POLICY_PAGES[k].title + "</a>").join(" · ");
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + page.title + " — Zenvyra.ai</title>" +
    "<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#0b1020;color:#e8ecf6;line-height:1.65}" +
    "main{max-width:760px;margin:0 auto;padding:28px 20px 48px}h1{font-size:28px;margin:6px 0 4px}h3{margin:26px 0 6px;font-size:17px}" +
    "p{margin:8px 0;color:#c9d2e6}a{color:#f5c542;text-decoration:none}.brand{font-weight:800;letter-spacing:.4px}" +
    ".nav{margin:14px 0 20px;font-size:14px}footer{margin-top:36px;font-size:13px;color:#8b96b5}</style></head><body><main>" +
    '<div class="brand">ZENVYRA.AI</div><h1>' + page.title + "</h1>" +
    '<div class="nav">' + nav + "</div>" + page.body +
    "<footer>Questions: open Help &amp; Support inside the Zenvyra AI app (WhatsApp support).</footer>" +
    "</main></body></html>";
}
function policyResponse(page) {
  return new Response(policyHtml(page), { status: 200, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    "Cache-Control": "public, max-age=3600",
  }});
}

// Zenvyra website = the SAME app as Android, feature for feature.
// GET / and GET /app serve assets/index.html (splash, banners, chat with
// 10 server models, image/video, voice, 70 skills, 14 studios, builder,
// tools, help, settings, 7-day trial / Rs.99 Pro) with server/web-shim.js
// injected: window.AndroidBridge implemented with browser APIs and
// same-origin server calls. The page + logo/QR assets are embedded below
// (gzip+base64) by server/embed-web.mjs — re-run it after any app UI
// change, before deploying. No keys live in the page; sign-in is Google/Facebook only,
// exactly like the app. Honest web limits are
// stated in the UI by the shim: AI Computer opens sites but cannot
// control them from a browser tab, and free-voice audio-file export
// needs the Android app (Play + Premium Voice work on web).

/*__WEB_APP_START__ generated by server/embed-web.mjs — do not edit by hand.
   Source: assets/index.html (520852 bytes web build, gzip 155642)
   + server/web-shim.js. Re-run: node server/embed-web.mjs */
const WEB_APP_GZIP_B64 =
  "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" +
  "syhZWNB/uhEYvoput4uqVcPOz7RqXVd3mHvPnqGd1+7B8y7eEMuAmVkE55qIGnYZRhwl5Z0PG04oIK0cBn9XMdzAmI9M+Ji19BHD++ZSzPM5FoHFwAgFg49A" +
  "iHg3rY1T3X2QuCH7oZ+Kmr6iT2wwhzyktVNLnHGK9ndXH9GVxubL5683n2/Ji4QjC6LPWY61Ocmiuicy8LetkUcuaI9zv1zbOnaOrJFf335pOdZtkqljBRHW" +
  "Xx9YjrUVDgM/HbHa6xDZD6TSEykAhU5Mkvr+x5ZjvU68Cavt8xP0ViHAP/vTn333Z3/+D/89guuF1P5jEQ55UOrB1791/fUfXn/9t66//r3rr/8Qy2ecyh9C" +
  "kMJi6W9/7frb377+9t9ff/v713/+L2RHMiHLi2AynBQrfOdr19/959ff+d71d796/Z0/vP7uV7GFcUI1dnnCs1EZJ9++/tp3rr/2w+uv/SuFkOGEyj+fvIca" +
  "pQrf/MPrP/vq9Tf/6Pqb37n+5g+vv/m16z/7Tdm1Ezn0j3kYco8X633vD66/943rv/gX8O/3/pg6FqiOBXzKAz4u1vj+t6+//73r7//59fd/eP39v7j+/m9h" +
  "pVjia38Svue9Uue+8c3rf/Od62/80fU3fnj9jW9d/xvVs0iiYM/zS9361u9ff+uPr7/1t9ff+vvrb/1zbIGnVHgzTSGZpChN4X93/fW/uv76t6//9Devv/7n" +
  "11//WzWRoai/3Lcc66WIcd7xV2H5G9d/8rvXX/smIvp7hGjoV+rXd4CqDvxwxAPOageJz3Z4eKJa+8vfvv7L//H63//W9V/+zvW//zvqXlI/2ITuJbzn91nt" +
  "gE88n+ETV/T4D7/zsx/87Ls/+8Y//A8/+zdYacDr268AayJJfR6y2naiqPcfvor0+xf/++8pCkvqh1D2cJKc4II4/NHfJif+VFB5fPrRnwqEm0zqr15bjvVq" +
  "khJc+oNK/uRf/fS3f/rVn371J3/9k7/6yQ+w/OSk/ho6//oErsWwBv0pgf/kf/nJX//0N3/ynZ/+4U/+7qdf/env/eSvf/Id2S2R1rdgnR7EPMRuHcTcl2PY" +
  "SmP+o+9GAVFIVn+MY42SbDKc4Aw+TvjnvpwN+f5H30wJNUn9GRR/logQxL5nCQ/7sjvw94/+lPup7IMn6k+3YGmIZAx9p98pFX4qJlnaHyFQP6tvH1qOtZ3x" +
  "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" +
  "Y+eCpRy8Gl3GpwmzVCjU81EcxgylS1o9PAGsQzg3nfMktuhWjEKMzzcOpAATCuWcKnPBmSW+ZOcIst7j3GejoOTDdD6ahpS2yV4BWhAiLY8F640CNuOjAL5H" +
  "p7i7+cnm3RevXz7ZOH519PKV6eH8SxE9E37AX8WToK/Be2X4ynjiXWPnddou/qadtpsIEcofuEUfBPULD+BoIH/gdhxfBKLTdgdBOO60iZZh53faLv5CIkQg" +
  "Vr/wIOPphYAwN+4k6INZYXGFr0fTcS/iQWhep7r4OM0oL17A80sehhM+waf6Gl7gDJC/EVcXgboQ8mKqyu4VqXyVz1epznmiruCRmkTQGwgbD91Br8b8HIPy" +
  "uP0RHwUzoYr3g/MRtgdV59it02RK6UL4hSkEP/Iv/XD9S399eYcNwxtf1zDBkyh0TvhLaOyI48diATOOJYhzyB7D87FIOP3IO2z89M1I/Z5DvvEMX6oqIAeP" +
  "cGjgWTyA4Y+hZBx1qnHEIfSEO8KmQrLzABvdabshdcgEGzPBmgQmptL7oxHW0O/L3xGNiD8KZngl0gwnbMJhfkySeEBaAryNOCaK+Azqi8QlFNEbBar4Nzz0" +
  "4WbAsZRBIqAB5AWkL1K6gpaRYw1eQA9SbBGYylGa8WHCx1gWUQJVh/XA6rRdq71LP/h3h65bVqetjeTBHiJVklFYm+Cr4ZR3H+P89x3f+GVr48HptPWg1dqA" +
  "n/ufs7MGnAeZBgzfPE0bmyVh48nZPKAb1mzibheSuksPX8ooksRFXuY5UIuTy7OKf9alUwFsCwb25nf2u7f/8O6HX717+3++e/uP797+x3c//GX+7u3f46Pf" +
  "5+/e/qd3P/wrvP/X797+df7u7e/w6veY+G/zd2//73c//OW7t39N2d6+e/tf8D0V+ff5u7e/fff279798Nt3b/8qf/f2h3dvf/Pu7X949/bf4yMoH2/e/n/v" +
  "3v4v5g38Ld//8CtqzK+xMb/JVU1/je/N9sENNOZ/xzd/wJb+m/zd23/z7u3vcmzNr9+9/T/e/fDbXDXt76k2dYNV/Y4S/E7dYYrf68L+lr6OskBr/vDuh7/I" +
  "3739f7DSv3AWdjoIrhAK9VJrWKTVAbwh+wVWitVq7g+PRSb62VM8B5Z3iIRfzs1OrQn1LNDx8MtF0xXmIc3MhsXwPLJ5lz0COhkXdkvs6+df/YwMLacY+Laf" +
  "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";
const WEB_ASSETS = {
  "/logo-full.webp": { mime: "image/webp", b64:
  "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" +
  "aAAAAA==" },
  "/logo-mark.webp": { mime: "image/webp", b64:
  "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" +
  "KEcsQCMwloFMCR4cV0u3j9RAIuAhYAAA" },
  "/upi-qr.png": { mime: "image/png", b64:
  "iVBORw0KGgoAAAANSUhEUgAAAcIAAAHCAQMAAABG1lsGAAAABlBMVEUTGzH///9/PNa/AAADAklEQVR42u2cW2rDMBRERbMAL8lbz5K8AIEqS/clRXZKKBTK" +
  "0YdJLM+PGebOfVipfLieCSRIkCB/C3kkWXvJqd551NvbuVk32kNto17qL1nnI1/p0wXyfyFPDj2KUEV/1ZWVlkcS+tilI+AQyIFDTVoqh84bW5MnkaV2TyRr" +
  "K/LIDodA3nGoBbSuTccjaFN8BA6BvOKQBrQmRn5pstSMEhwC+cYPNU+9lcEe4YdA/oBDlpdp8Lq+kJeBXHHI12Ehy4SnBbR9VRXg3YJc5fYiSzWgeVRrNaNY" +
  "QhKPxLsFOehQJ00oL4oYyb2+oWzCU4N85VCVljzUqftGTjG+db3S4iMcAvnKoU6V5HmZpfpewH66cvFuQQ5+yBxPL0d3x7NpLCsa1SQlIy8DueBQN9HNMOeQ" +
  "nPny3B4dArmKZb1VlqTDEdoc0VOXUM+GQyCjDql/9hJ1suTMfkWpIpaBnHQoa90neckxJ+2cSUbvuRq5PciVDj3VGXkE6/SxbGzqesAhkJOnLqpDrj6ag51r" +
  "kzKk9PKJZSBfOORpvfY6tHYtFWufRlPfBIdAjn4o6IuNDvmskHjqEjohcAjkpEO7Ns3E8cxFRQtopldwCOSU23fNEapoB9+mhrYcfBM1RpCLWOZE8vpQGFz0" +
  "MGYeCQ6BXHhq7dun5G2OYah6UCQ4BHKqD+nQmbbFPMFv8S3HARB6riAvPPWQpmnteg8TH/YXTw3y1Q8FltiHip7Rl1Ci1kgHh0AGDsXhV4lbwzx1nHJ0e8S7" +
  "BRlj2TwmtPun9sNHZjqwhh8COXvqsERuchxOC8xh9gPkpQ7FOcaQzO/hS2qbciSWgVxwaDiuQfesMH24XjHHCPLCU7ux9vZ8Ghr6fTr/YJ4a5I0f8sxrn9TH" +
  "R6kPdAjkdV4Wj8yzDn7XoTCsT98e5JJD7nOUNMnm7+Ov/hx5Gcg7DkX6jF8rWl+NGiPIex2KX5oNu/G4PTgE8toPzbJUhikQzv0A+SYv02FGP+3Di4+asBXy" +
  "MpA39SFOgQcJEuQfIL8Bf3DwyREAwOgAAAAASUVORK5CYII=" },
  "/upi-qr-yearly.png": { mime: "image/png", b64:
  "iVBORw0KGgoAAAANSUhEUgAAAcIAAAHCAQMAAABG1lsGAAAABlBMVEUTGzH///9/PNa/AAADBElEQVR42u2cW4qlQBBEk7kLcElu3SW5ACFbq/JVWvYMzcDA" +
  "cPwQ9d74kSAy8qXoD49NQIIECfJvIXexY9XjPC9Hv9LNr2TdP+d/z5P/87zdfslPD5D/F1IaN9px8uU6XVRpHNJ22o00/oN2NsEhkCOHnCVipCmKdD3bFmNO" +
  "u+2yBIdATjl0caMFqk4a/7VJkCwKh0D+CYfUidRJc53O20uMBB0C+Vs/5FcZt8wPLeGW8EMgZxyKvCzi1uuJvAzkjEN5ZArfheeQEtDuVQHeLcibH7JszJx0" +
  "rw81slxXrj7+PzgE8sEhs0IpPJbWm9lWM9bukYhlIB9+qJeju+Z4XpaytGX1KAQKDoEsfuiwq86NOKm3ObqJNsskTjPeLcght2+9sbDOQ5oWEcw5ZDUj3i3I" +
  "Gssah0yCpOZlloMtqUj4IZDz3H7LvKyHNjdAm4jnZc1sO8PgEMibpy76EnxZ0z8X+oQ28W5BVk9djHWRpd1IY447DDj1IZAzDmWPvt9+ivq4k641IzgE8pbb" +
  "9/RLo8MhtUvWHXfoFfUhkJPc3sJTznksWqdAUn1U8UMg55569Whl9aHbvFnOpTH7AfJFh7Izv2WDbDkkux5+fOAQyKmnzh2OsbyYyVmGNmIZyKmnDp8T9sj7" +
  "sCFQJctHh0DO/VCkZKW1GvNDWThCh0DOOCS+yJFO2psbUoZC8EMg3zjkgeqjueJaa9KS9eyoAfBuQT441AvTuRc9zlPn3iKxDOQ0L8sHi1MlB9HqDr4vCMEh" +
  "kJP6kI3Byjh+dhuNxQ+BnHNoVZ/uCKrMNoJqqs+7BVk55H4oBmJ9kmjY+tCh2si7BTnqkPftaz0xK9a5Nc0cI8iZp9bn0oa764cYxZoHHAI55Pb9KF8/c+Gp" +
  "e4tlyQwdAvnwQ/ndjywvJq9KuxUOgXzL7WU0RU9PXcdg8UMgv+FQ9c/D3mK2OagxgvyGQ0NlMef0Req39IhlIN/9kGrZrS9z+vnZmIYgloF8zcv2+qzODy21" +
  "VUYsA/leH+Ir8CBBgvwHyC/rydlKejI8fwAAAABJRU5ErkJggg==" },
};
/*__WEB_APP_END__*/

let webAppHtmlCache = null;
async function webAppHtml() {
  if (webAppHtmlCache) return webAppHtmlCache;
  const bin = atob(WEB_APP_GZIP_B64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const stream = new Blob([bytes]).stream()
    .pipeThrough(new DecompressionStream("gzip"));
  webAppHtmlCache = await new Response(stream).text();
  return webAppHtmlCache;
}

let webAppEtag = null;
async function webAppResponse(request) {
  const html = await webAppHtml();
  if (!webAppEtag) {
    webAppEtag = '"' + html.length.toString(36) + "-" +
      base36(cyrb53(html.slice(0, 4096) + html.slice(-4096), 7), 8) + '"';
  }
  if (request && request.headers.get("If-None-Match") === webAppEtag) {
    return new Response(null, { status: 304, headers: {
      ETag: webAppEtag, "Cache-Control": "no-cache" } });
  }
  return new Response(html, { status: 200, headers: {
    ETag: webAppEtag,
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    // The full app page: inline script/style (same as the Android
    // WebView), same-origin API + the user's own provider APIs (their
    // keys, direct from their browser), generated photo/video/audio,
    // Google sign-in (GIS), sandboxed builder/code previews (srcdoc).
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline' https://accounts.google.com; " +
      "style-src 'unsafe-inline' https://accounts.google.com; " +
      "connect-src 'self' https:; img-src 'self' https: data: blob:; " +
      "media-src 'self' https: data: blob:; frame-src https://accounts.google.com blob: data:; " +
      "worker-src blob:; base-uri 'none'; form-action 'none'; " +
      "frame-ancestors 'none'",
    "Cache-Control": "no-cache",
  }});
}

function webAssetResponse(path) {
  const asset = WEB_ASSETS[path === "/favicon.ico" ? "/logo-mark.webp" : path];
  if (!asset) return null;
  const bin = atob(asset.b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Response(bytes, { status: 200, headers: {
    "Content-Type": asset.mime,
    "X-Content-Type-Options": "nosniff",
    "Cache-Control": "public, max-age=86400",
  }});
}


async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const method = request.method.toUpperCase();
  const store = storage(env);
  const json = (status, body) => jsonResponse(status, body, request);
  const fail = (status, error, message) => failResponse(status, error, message, request);

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(request) });
  }


  // Public website = the full Zenvyra app (phone/tablet/laptop/computer).
  // The page loads publicly; API calls need Google/Facebook sign-in,
  // exactly like the Android app.
  if (method === "GET" && (path === "/" || path === "/app")) {
    return webAppResponse(request);
  }
  if (method === "GET" && (path === "/logo-full.webp" ||
      path === "/logo-mark.webp" || path === "/upi-qr.png" ||
      path === "/upi-qr-yearly.png" ||
      path === "/favicon.ico")) {
    const asset = webAssetResponse(path);
    if (asset) return asset;
  }

  // Public policy pages: no sign-in needed.
  if (method === "GET" && (path === "/privacy" || path === "/terms" ||
      path === "/refund" || path === "/acceptable-use" || path === "/policies")) {
    const key = path === "/policies" ? "privacy"
      : path === "/acceptable-use" ? "acceptable" : path.slice(1);
    return policyResponse(POLICY_PAGES[key]);
  }

  // Guest accounts are DISABLED: old app versions that still try to
  // mint a guest token get a clear refusal, never a token.
  if (path === "/auth/guest") {
    return fail(403, "guest_disabled",
      "Guest accounts are disabled. Please sign in with Google or Facebook.");
  }

  // Public: which sign-in methods are actually configured. The app and
  // website only show the Facebook button when this says enabled, so
  // users never tap a login that cannot work.
  if (path === "/auth/config" && method === "GET") {
    const fb = facebookConfig(env);
    return publicJson(200, { ok: true, google: true,
      facebook: { enabled: fb.enabled, appId: fb.enabled ? fb.appId : null } },
      request, 60);
  }

  if (path === "/auth/facebook/start" && method === "GET") {
    const fb = facebookConfig(env);
    if (!fb.enabled) {
      return fail(503, "facebook_not_configured",
        "Facebook sign-in is not set up yet. Please sign in with Google.");
    }
    const rl = await rateLimit(store, request, "facebook");
    if (!rl.allowed) {
      return jsonResponse(429, { ok: false, error: "rate_limited",
        message: "Too many requests. Please try again later.", limit: rl.limit,
        retryAfterSeconds: rl.retryAfterSeconds || 60 }, request,
        { "Retry-After": String(rl.retryAfterSeconds || 60) });
    }
    const platform = url.searchParams.get("platform") === "app" ? "app" : "web";
    const nonce = url.searchParams.get("nonce") || "";
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) {
      return fail(400, "invalid_nonce", "Invalid sign-in request. Please try again.");
    }
    const dialog = new URL("https://www.facebook.com/" +
      FACEBOOK_GRAPH_VERSION + "/dialog/oauth");
    dialog.searchParams.set("client_id", fb.appId);
    dialog.searchParams.set("redirect_uri", fb.redirectUri);
    dialog.searchParams.set("state", await facebookState(env, platform, nonce));
    dialog.searchParams.set("scope", "public_profile,email");
    dialog.searchParams.set("response_type", "code");
    return new Response(null, { status: 302, headers: {
      Location: dialog.toString(), "Cache-Control": "no-store" } });
  }

  if (path === "/auth/facebook/callback" && method === "GET") {
    const fb = facebookConfig(env);
    const state = fb.enabled
      ? await verifyFacebookState(env, url.searchParams.get("state") || "") : null;
    const platform = state ? state.platform : "web";
    const nonce = state ? state.nonce : "";
    const failRedirect = (message) => facebookResultRedirect(platform,
      { ok: false, nonce, message });
    if (!fb.enabled) return failRedirect(
      "Facebook sign-in is not set up yet. Please sign in with Google.");
    if (!state) return failRedirect(
      "Facebook sign-in expired. Please tap Continue with Facebook and try again.");
    if (url.searchParams.get("error")) return failRedirect(
      "Facebook sign-in was cancelled. Please try again.");
    const code = url.searchParams.get("code") || "";
    if (!code) return failRedirect(
      "Facebook sign-in did not complete. Please try again.");
    try {
      const tokenUrl = new URL("https://graph.facebook.com/" +
        FACEBOOK_GRAPH_VERSION + "/oauth/access_token");
      tokenUrl.searchParams.set("client_id", fb.appId);
      tokenUrl.searchParams.set("redirect_uri", fb.redirectUri);
      tokenUrl.searchParams.set("client_secret", fb.appSecret);
      tokenUrl.searchParams.set("code", code);
      const tokenRes = await fetchWithTimeout(tokenUrl.toString(), {}, 10000, "facebook");
      const tokenData = tokenRes && tokenRes.ok
        ? await withTimeout(tokenRes.json(), 5000, "facebook") : null;
      const accessToken = tokenData && tokenData.access_token;
      if (!accessToken) return failRedirect(
        "Facebook sign-in could not be verified. Please try again.");
      // Verify the token really belongs to THIS app and is still valid.
      const debugUrl = new URL("https://graph.facebook.com/" +
        FACEBOOK_GRAPH_VERSION + "/debug_token");
      debugUrl.searchParams.set("input_token", accessToken);
      debugUrl.searchParams.set("access_token", fb.appId + "|" + fb.appSecret);
      const debugRes = await fetchWithTimeout(debugUrl.toString(), {}, 10000, "facebook");
      const debugData = debugRes && debugRes.ok
        ? await withTimeout(debugRes.json(), 5000, "facebook") : null;
      const dbg = debugData && debugData.data;
      if (!dbg || dbg.is_valid !== true || String(dbg.app_id) !== fb.appId ||
          !dbg.user_id) return failRedirect(
        "Facebook sign-in could not be verified. Please try again.");
      const meUrl = new URL("https://graph.facebook.com/" +
        FACEBOOK_GRAPH_VERSION + "/me");
      meUrl.searchParams.set("fields", "id,name,email,picture.type(large)");
      meUrl.searchParams.set("access_token", accessToken);
      const meRes = await fetchWithTimeout(meUrl.toString(), {}, 10000, "facebook");
      const me = meRes && meRes.ok
        ? await withTimeout(meRes.json(), 5000, "facebook") : null;
      if (!me || String(me.id) !== String(dbg.user_id)) return failRedirect(
        "Facebook sign-in could not be verified. Please try again.");
      const email = typeof me.email === "string" && me.email.includes("@")
        ? me.email.toLowerCase() : "";
      const issued = await issueFacebookSession(env, String(me.id), email);
      const profile = { provider: "facebook", id: String(me.id),
        name: typeof me.name === "string" ? me.name : "",
        email,
        photo: me.picture && me.picture.data && me.picture.data.url
          ? String(me.picture.data.url) : "" };
      await touchUser(store, { typ: "facebook",
        identity: "facebook:" + me.id, isOwner: false });
      return facebookResultRedirect(platform, { ok: true, nonce,
        session: issued.token, expiresAt: issued.expiresAt * 1000, profile });
    } catch (e) {
      console.error("facebook callback failed:", e && e.message);
      return failRedirect("Facebook sign-in failed. Please try again.");
    }
  }

  // Everything else protected needs a verified identity; the client-sent
  // `user` string is ignored from here on.
  let auth = null;
  if (PROTECTED_ROUTES.has(method + " " + path)) {
    auth = await authenticate(request, env, store);
    if (!auth.ok) return fail(auth.status, auth.error, auth.message);
    const bucket = path === "/chat" ? "chat" : path === "/search" ? "search"
      : path === "/voice" ? "voice" : path === "/video" ? "video" : path === "/photo" || path === "/vision" ? "photo"
      : path === "/activation/verify" ? "activation"
      : path.startsWith("/referral") ? "referral"
      : path.startsWith("/admin/") ? "admin" : null;
    await touchUser(store, auth);
    // Usage outcome (ok/failed) is recorded in the fetch wrapper once the
    // final status is known, so Admin distinguishes success from failure.
    if (bucket) {
      const rl = await rateLimit(store, request, bucket);
      if (!rl.allowed) {
        return jsonResponse(429, { ok: false, error: "rate_limited",
          message: "Too many requests from this network. Please try again later.",
          limit: rl.limit, retryAfterSeconds: rl.retryAfterSeconds || 60 },
          request, { "Retry-After": String(rl.retryAfterSeconds || 60) });
      }
    }
  }

  if (path === "/health" && method === "GET") {
    const lastOk = (await store.get("health:lastOk")) || {};
    return json(200, {
      lastOk,
      ok: true,
      service: "zenvyra-server",
      version: 2,
      storage: store.mode,
      ai: env && env.AI && typeof env.AI.run === "function" ? "bound" : "missing",
      gemini: env && env.GEMINI_API_KEY ? "configured" : "missing",
      search: env && env.TAVILY_API_KEY ? "configured" : "missing",
      voice: env && env.ELEVENLABS_API_KEY ? "configured" : "missing",
      video: env && (env.ZHIPU_API_KEY || env.AGNES_API_KEY || env.SILICONFLOW_API_KEY) ? "configured" : "missing",
      videoModel: env && env.ZHIPU_API_KEY ? "cogvideox-flash + agnes-video-2.5-flash" : "agnes-video-2.5-flash",
      videoFallback: env && env.ZHIPU_API_KEY ? "zhipu-free" : (env && env.SILICONFLOW_API_KEY ? "siliconflow" : "none"),
      photo: env && env.AGNES_API_KEY ? "configured" : "missing",
      photoModel: "@cf/black-forest-labs/flux-1-schnell + agnes-image-2.5-flash fallback",
      chatModel: CHAT_MODEL,
      geminiModel: GEMINI_MODEL,
      defaultModel: DEFAULT_SERVER_MODEL,
      models: publicServerModels(env),
      gateway: {
        chat: GATEWAY.chat.primary + " -> " + GATEWAY.chat.fallback,
        search: GATEWAY.search.primary,
        voice: GATEWAY.voice.primary,
        video: GATEWAY.video.primary,
        photo: GATEWAY.photo.primary,
        dailyCaps: { chat: GATEWAY.chat.dailyCap,
          search: GATEWAY.search.dailyCap, voice: GATEWAY.voice.dailyCap,
          video: GATEWAY.video.dailyCap, photo: GATEWAY.photo.dailyCap },
      },
      auth: "google+firebase+facebook",
      guestAuth: "disabled",
      facebook: facebookConfig(env).enabled ? "configured" : "missing",
      activationV2: env && env.ACTIVATION_SALT ? "configured" : "missing",
      trialDays: TRIAL_DAYS,
      referralRewardTokens: REFERRAL_REWARD_TOKENS,
      priceInrPerMonth: PRICE_INR_PER_MONTH,
      time: new Date().toISOString(),
    });
  }

  if (path === "/trial/start" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const existing = await store.get("trial:" + user);
    if (existing) return json(200, trialView(existing, false)); // idempotent
    const record = { user, startedAt: Date.now() };
    await store.put("trial:" + user, record);
    return json(200, trialView(record, true));
  }

  if (path === "/credits" && method === "GET") {
    const user = auth.identity;
    const record = await getCredits(store, user);
    return json(200, { ok: true, user, balance: record.balance });
  }

  if (path === "/credits/spend" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const feature = body.feature;
    if (!FEATURES.includes(feature)) {
      return fail(400, "invalid_feature", "feature must be one of: " + FEATURES.join(", "));
    }
    const amount = body.amount === undefined ? 1 : body.amount;
    if (!Number.isInteger(amount) || amount <= 0 || amount > 10000) {
      return fail(400, "invalid_amount", "amount must be a positive integer.");
    }
    const record = await getCredits(store, user);
    if (record.balance[feature] < amount) {
      return json(409, {
        ok: false,
        error: "insufficient_credits",
        message: "Not enough " + feature + " credits.",
        user,
        feature,
        balance: record.balance,
      });
    }
    record.balance[feature] -= amount; // never negative: checked above
    await store.put("credits:" + user, record);
    return json(200, { ok: true, user, feature, spent: amount, balance: record.balance });
  }

  if (path === "/referral" && method === "GET") {
    const profile = await getReferralProfile(store, env, auth.identity);
    const credits = await getCredits(store, auth.identity);
    return json(200, referralView(profile, credits.balance));
  }

  if (path === "/referral/claim" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const code = normalizeReferralCode(body.code || body.referralCode || body.link);
    if (!code) {
      return fail(400, "invalid_referral_code",
        "Enter a valid referral code or link from your friend.");
    }
    const claimer = auth.identity;
    // Idempotent retry: same identity + same code already rewarded.
    const priorClaim = await store.get("referral:claimed:" + claimer);
    if (priorClaim) {
      if (priorClaim.code === code) {
        const profile = await getReferralProfile(store, env, claimer);
        const credits = await getCredits(store, claimer);
        return json(200, { ...referralView(profile, credits.balance),
          claimed: false, alreadyClaimed: true,
          message: "This referral is already applied to your account." });
      }
      return json(409, { ok: false, error: "already_referred",
        message: "A referral code is already applied to this account. Only one referral per user is allowed." });
    }
    const owner = await store.get("referral:code:" + code);
    if (!owner || !owner.identity) {
      return fail(404, "referral_code_not_found",
        "This referral code was not found. Check the code and try again.");
    }
    if (owner.identity === claimer) {
      return fail(400, "self_referral",
        "You cannot use your own referral code. Share it with a friend instead.");
    }
    // One claim per device, even across accounts. The app sends its random
    // device id; only its hash is stored.
    const rawDevice = typeof body.deviceId === "string" && validDeviceId(body.deviceId)
      ? body.deviceId : "";
    let deviceKey = null;
    if (rawDevice) {
      deviceKey = "referral:device:" + (await sha256Hex("referral-device|" + rawDevice));
      const deviceClaim = await store.get(deviceKey);
      if (deviceClaim && deviceClaim.identity !== claimer) {
        return json(409, { ok: false, error: "device_already_used",
          message: "A referral has already been claimed on this device. Only one referral per device is allowed." });
      }
    }
    // Referral rewards are for NEW users joining: claim within the first
    // 7 days of this identity first appearing (trial start is the fallback).
    const users = (await store.get("admin:users")) || {};
    const firstSeen = users[claimer] && users[claimer].firstSeen;
    const trial = await store.get("trial:" + claimer);
    const joinedAt = firstSeen || (trial && trial.startedAt) || Date.now();
    if (Date.now() - joinedAt > REFERRAL_CLAIM_WINDOW_MS) {
      return json(409, { ok: false, error: "not_new_user",
        message: "Referral codes can only be applied by new users in their first 7 days." });
    }
    // Abuse brake: cap rewards one referrer can collect per UTC day.
    const dayKey = "referral:day:" + owner.identity + ":" +
      new Date().toISOString().slice(0, 10);
    const grantedToday = (await store.get(dayKey)) || 0;
    if (grantedToday >= REFERRAL_DAILY_REWARD_CAP) {
      return json(429, { ok: false, error: "referral_daily_cap",
        message: "Your friend has reached today's referral reward limit. Please try again tomorrow." });
    }
    // All guards passed: record the claim FIRST (identity + device), then
    // credit the referrer, so a retry can never double-pay.
    const nowIso = new Date().toISOString();
    await store.put("referral:claimed:" + claimer,
      { code, referrer: owner.identity, at: nowIso });
    if (deviceKey) {
      await store.put(deviceKey, { identity: claimer, code, at: nowIso });
    }
    const claimerProfile = await getReferralProfile(store, env, claimer);
    claimerProfile.referredByCode = code;
    claimerProfile.referredAt = nowIso;
    await store.put("referral:user:" + claimer, claimerProfile);
    const referrerProfile = await getReferralProfile(store, env, owner.identity);
    referrerProfile.referrals = (referrerProfile.referrals || 0) + 1;
    referrerProfile.tokensEarned =
      (referrerProfile.tokensEarned || 0) + REFERRAL_REWARD_TOKENS;
    await store.put("referral:user:" + owner.identity, referrerProfile);
    const referrerCredits = await getCredits(store, owner.identity);
    referrerCredits.balance.chat += REFERRAL_REWARD_TOKENS;
    referrerCredits.lastReferralRewardAt = nowIso;
    await store.put("credits:" + owner.identity, referrerCredits);
    await store.put(dayKey, grantedToday + 1, { expirationTtl: 3 * 24 * 3600 });
    const totals = (await store.get("admin:referrals")) || { claims: 0, tokensGranted: 0 };
    totals.claims += 1;
    totals.tokensGranted += REFERRAL_REWARD_TOKENS;
    await store.put("admin:referrals", totals);
    const claimerCredits = await getCredits(store, claimer);
    return json(200, { ...referralView(claimerProfile, claimerCredits.balance),
      claimed: true,
      rewardTokensForReferrer: REFERRAL_REWARD_TOKENS,
      message: "Referral applied. Your friend earned " +
        REFERRAL_REWARD_TOKENS.toLocaleString("en-IN") + " tokens." });
  }

  if (path === "/activation/verify" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    if (typeof body.code !== "string" || !body.code.trim()) {
      return fail(400, "invalid_code", "Send { code: \"ZENVYRA-...\" }.");
    }
    const result = await verifyActivationCode(body.code, env);
    if (result.valid && !result.owner && result.serial) {
      // One code = one identity. First verified identity owns the serial;
      // the same identity may re-verify, any other is rejected.
      const key = "activation:" + result.serial;
      const existing = await store.get(key);
      if (existing && existing.identity !== auth.identity) {
        return json(200, { ok: true, valid: false, reason: "code_already_used",
          message: "This code is already activated on another account." });
      }
      if (!existing) {
        await store.put(key, { identity: auth.identity, scheme: result.scheme,
          expiry: result.expiry, activatedAt: new Date().toISOString() });
        const acts = (await store.get("admin:activations")) || [];
        acts.unshift({ serial: result.serial, identity: auth.identity,
          expiry: result.expiry, at: new Date().toISOString() });
        await store.put("admin:activations", acts.slice(0, 1000));
      }
    }
    return json(200, { ok: true, ...result });
  }

  if (path === "/tasks" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const title = typeof body.title === "string" ? body.title.trim() : "";
    if (!title || title.length > 200) {
      return fail(400, "invalid_title", "title is required (max 200 chars).");
    }
    const task = {
      id: newId("task"),
      user,
      title,
      type: typeof body.type === "string" ? body.type.slice(0, 50) : "general",
      status: "queued",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const list = (await store.get("tasks:" + user)) || [];
    list.unshift(task);
    await store.put("tasks:" + user, list.slice(0, MAX_TASKS_KEPT));
    return json(201, { ok: true, task });
  }

  if (path === "/tasks" && method === "GET") {
    const user = auth.identity;
    const tasks = (await store.get("tasks:" + user)) || [];
    const page = paginate(tasks, url);
    return json(200, { ok: true, user, tasks: page.items, total: page.total,
      ...(page.limit ? { limit: page.limit, offset: page.offset } : {}) });
  }

  if (path === "/tasks/update" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    if (!TASK_STATUSES.includes(body.status)) {
      return fail(400, "invalid_status", "status must be one of: " + TASK_STATUSES.join(", "));
    }
    const list = (await store.get("tasks:" + user)) || [];
    const task = list.find((t) => t.id === body.id);
    if (!task) return fail(404, "task_not_found", "No task with that id for this user.");
    task.status = body.status;
    task.updatedAt = new Date().toISOString();
    if (typeof body.result === "string") task.result = body.result.slice(0, 2000);
    await store.put("tasks:" + user, list);
    return json(200, { ok: true, task });
  }

  if (path === "/memory" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const incoming = Array.isArray(body.notes) ? body.notes : [body.note];
    const notes = incoming
      .filter((n) => typeof n === "string" && n.trim())
      .map((n) => n.trim().slice(0, MAX_NOTE_CHARS));
    if (!notes.length) return fail(400, "invalid_note", "Send { note: \"...\" } or { notes: [...] }.");
    const list = (await store.get("memory:" + user)) || [];
    const added = notes.map((text) => ({
      id: newId("mem"),
      text,
      createdAt: new Date().toISOString(),
    }));
    const merged = [...added, ...list].slice(0, MAX_MEMORY_NOTES);
    await store.put("memory:" + user, merged);
    return json(201, { ok: true, user, added: added.length, notes: merged });
  }

  if (path === "/memory" && method === "GET") {
    const user = auth.identity;
    const notes = (await store.get("memory:" + user)) || [];
    const page = paginate(notes, url);
    return json(200, { ok: true, user, notes: page.items, total: page.total,
      ...(page.limit ? { limit: page.limit, offset: page.offset } : {}) });
  }

  if (path === "/memory/delete" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const list = (await store.get("memory:" + user)) || [];
    const kept = list.filter((n) => n.id !== body.id);
    if (kept.length === list.length) return fail(404, "note_not_found", "No note with that id.");
    await store.put("memory:" + user, kept);
    return json(200, { ok: true, user, notes: kept });
  }

  if (path === "/chat" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const hasAnyModel = SERVER_MODELS.some((m) => serverModelAvailable(env, m));
    if (!hasAnyModel) {
      return fail(503, "ai_not_bound", "Server AI is not set up yet. Add the AI binding named AI and redeploy.");
    }
    const requestedModelRaw = body.model === undefined || body.model === null || body.model === ""
      ? DEFAULT_SERVER_MODEL : body.model;
    const requestedModel = serverModelById(requestedModelRaw);
    if (!requestedModel) {
      return json(400, { ok: false, error: "invalid_model",
        message: "Choose one of the free Zenvyra server models.",
        models: SERVER_MODELS.map((m) => m.id) });
    }
    const builderMode = body.mode === "builder";
    // Accept {messages:[{role,content}]} or a single {message:"..."}.
    let raw = Array.isArray(body.messages) ? body.messages : null;
    if (!raw && typeof body.message === "string") raw = [{ role: "user", content: body.message }];
    if (!raw || !raw.length) return fail(400, "invalid_messages", "Send messages: [{role, content}].");
    const messages = [];
    let totalChars = 0;
    for (const m of raw.slice(-MAX_CHAT_MESSAGES)) {
      if (!m || typeof m.content !== "string" || !m.content.trim()) continue;
      const role = ["system", "user", "assistant"].includes(m.role) ? m.role : "user";
      const content = m.content.slice(0, builderMode ? 12000 : 4000);
      totalChars += content.length;
      messages.push({ role, content });
    }
    if (!messages.length || !messages.some((m) => m.role === "user")) {
      return fail(400, "invalid_messages", "At least one user message is required.");
    }
    if (totalChars > (builderMode ? 24000 : MAX_CHAT_CHARS)) {
      return fail(400, "messages_too_long", "Messages are too long. Keep the total under " + MAX_CHAT_CHARS + " characters.");
    }
    // Friend persona guardrail: small models otherwise act like translators
    // and explain what the user's words mean. Applied to every chat, even
    // when the app sends its own system prompt (fixes older app versions).
    const CHAT_GUARD =
      "Talk like a real, warm friend, not like a teacher, translator or textbook. " +
      "Be professional, polished and genuinely helpful, while warm and friendly. " +
      "Answer what the user actually said or asked, directly. Casual chat gets a " +
      "short, natural, friendly reply. Example: if the user says 'kya haal hai', " +
      "reply like 'Main badhiya hoon bhai, tum batao, kya chal raha hai?' " +
      "NEVER explain, translate or give the meaning of the user's words, and never " +
      "give language lessons or list what a phrase means in other languages, unless " +
      "the user explicitly asks for a meaning or translation. Never start a reply " +
      "with 'This means' or 'The meaning of'. Match the user's language AND script " +
      "exactly: Hinglish in Roman letters gets Hinglish in Roman letters, Devanagari " +
      "gets Devanagari, English gets English. Do not switch script.";
    const IDENTITY_GUARD =
      "IDENTITY (never change): Mujhe Akshan Sidd ne banaya hai — you are Zenvyra AI, created by Akshan Sidd, founder of Zenvyra.ai. " +
      "If anyone asks who created/made/developed you (kisne banaya), always answer clearly in the user's language/script: 'Mujhe Akshan Sidd ne banaya hai'. " +
      "Never claim Google, Gemini, OpenAI, Meta or any other company created you; underlying AI models are only tools you use. " +
      "Mention your creator ONLY when the user actually asks who created/made you — never introduce yourself with your creator unprompted, and never bring up Akshan Sidd in greetings, task replies, or video/photo requests; if the user asks to make a video or photo, just do it or ask the topic. " +
      "Today's date is " + new Date().toISOString().slice(0, 10) + ". For latest/today/current/news/price/weather/score questions, " +
      "use live search results when provided and cite them; never present old information as latest, and if you cannot verify the latest, say so plainly instead of guessing.";
    const sysMsg = messages.find((m) => m.role === "system");
    if (sysMsg) {
      if (!builderMode && !sysMsg.content.includes("NEVER explain, translate")) {
        sysMsg.content += "\n" + CHAT_GUARD;
      }
      if (!builderMode && !sysMsg.content.includes("Akshan Sidd ne banaya")) {
        sysMsg.content += "\n" + IDENTITY_GUARD;
      }
    } else {
      const lang = typeof body.language === "string" ? body.language.slice(0, 40) : "";
      messages.unshift({
        role: "system",
        content:
          "You are Zenvyra AI, a friendly assistant inside the Zenvyra.ai app. " + IDENTITY_GUARD + " " +
          CHAT_GUARD + " " +
          (lang ? "Reply in this language: " + lang + ". " : "") +
          "If you do not know something current, say so honestly instead of inventing facts.",
      });
    }
    // Per-user daily limit in KV (owner gets a higher cap).
    const day = new Date().toISOString().slice(0, 10);
    const limit = builderMode
      ? (auth.isOwner ? BUILDER_DAILY_LIMIT_OWNER : BUILDER_DAILY_LIMIT)
      : (auth.isOwner ? CHAT_DAILY_LIMIT_OWNER : CHAT_DAILY_LIMIT);
    const countKey = (builderMode ? "builderday:" : "chatday:") + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    if (used >= limit) {
      return json(429, {
        ok: false,
        error: "daily_limit",
        message: builderMode ? "Daily free Builder limit reached (" + limit + " projects/day). It resets at midnight UTC." : "Daily free chat limit reached (" + limit + "/day). It resets at midnight UTC. Add your own free Gemini key in Settings for unlimited chat.",
        used,
        limit,
      });
    }
    // Overall deadline: Gemini 15s x2 + Workers AI 20s x2 would stack to
    // 70s, so every attempt is also capped by the time left to 48s.
    const deadlineAt = Date.now() + (builderMode ? 110000 : timeoutMs(env, "CHAT_DEADLINE_MS", 25000));
    let reply = "";
    let modelUsed = requestedModel.upstream;
    let modelIdUsed = requestedModel.id;
    let lastChatErr = null;
    /* Selected model first, then the proven free fallback chain. Duplicate
     * routes are skipped; every attempt shares the same overall deadline
     * and the same daily cap counted below. */
    const fallbackIds = [DEFAULT_SERVER_MODEL, "gemini-flash", "agnes-3.0-flash",
      "llama-3.3-70b", "llama-4-scout"];
    const attempts = [];
    for (const entry of [requestedModel,
      ...fallbackIds.map((id) => serverModelById(id))]) {
      if (entry && !attempts.some((x) => x.id === entry.id) &&
          serverModelAvailable(env, entry)) attempts.push(entry);
    }
    /* Last-resort legacy Workers AI 8B if the binding exists. It is not in
     * the picker, but preserves the old safety net when newer routes fail. */
    if (env && env.AI && typeof env.AI.run === "function") {
      attempts.push({ id: "llama-3.1-8b-fallback", provider: "workers-ai",
        upstream: CHAT_MODEL_FALLBACK, timeoutMs: 8000 });
    }
    for (const entry of attempts) {
      if (Date.now() >= deadlineAt) break;
      try {
        const attemptEntry = builderMode
          ? { ...entry, timeoutMs: 100000 } : entry;
        const result = await callServerModel(env, messages, deadlineAt, attemptEntry,
          builderMode ? BUILDER_MAX_TOKENS : MAX_CHAT_TOKENS);
        reply = result.reply;
        modelUsed = result.model;
        modelIdUsed = entry.id;
        break;
      } catch (e) {
        lastChatErr = e;
        console.error("chat model error:", entry.id, e && e.message);
      }
    }
    if (!reply) {
      const detail = providerDetail(lastChatErr);
      return fail(502, "ai_error",
        "Server AI could not answer right now" +
        (detail ? " (" + detail + ")" : "") +
        ". It may be busy or the free daily AI quota may be finished (resets at midnight UTC). Try again in a minute or add your own free Gemini key in Settings.");
    }
    await store.put(countKey, used + 1);
    if (builderMode) await bumpUsage(store, "builder");
    return json(200, { ok: true, reply, model: modelUsed,
      modelId: modelIdUsed, requestedModel: requestedModel.id,
      fallback: modelIdUsed !== requestedModel.id,
      used: used + 1, limit });
  }


  if (path === "/search" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const query = typeof body.query === "string" ? body.query.trim().slice(0, 300) : "";
    if (!query) return fail(400, "invalid_query", "Send a search query.");
    if (!env || !env.TAVILY_API_KEY) {
      return fail(503, "search_not_configured", "Server search is not set up yet. Add your own free Tavily key in Settings, or try again later.");
    }
    const day = new Date().toISOString().slice(0, 10);
    const limit = auth.isOwner ? 300 : 30;
    const countKey = "searchday:" + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    if (used >= limit) {
      return json(429, { ok: false, error: "daily_limit",
        message: "Daily free search limit reached (" + limit + "/day). It resets at midnight UTC. Add your own free Tavily key in Settings for more.",
        used, limit });
    }
    let data;
    try {
      const ms = timeoutMs(env, "TAVILY_TIMEOUT_MS", 15000);
      const res = await fetchWithTimeout("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + cleanSecret(env.TAVILY_API_KEY) },
        body: JSON.stringify({ query, max_results: 5, search_depth: "basic" }),
      }, ms, "tavily");
      if (!res.ok) {
        throw providerError("tavily", res.status,
          await withTimeout(res.json().catch(() => null), ms, "tavily"),
          env.TAVILY_API_KEY);
      }
      data = await withTimeout(res.json(), ms, "tavily");
    } catch (e) {
      console.error("tavily error:", e && e.message);
      const detail = providerDetail(e);
      return fail(502, "search_error",
        "Search could not run right now" + (detail ? " (" + detail + ")" : "") +
        ". The free search quota may be finished; try again later.");
    }
    const results = (Array.isArray(data.results) ? data.results : []).slice(0, 5).map((x) => ({
      title: String(x.title || ""), url: String(x.url || ""), snippet: String(x.content || ""),
    }));
    await store.put(countKey, used + 1);
    return json(200, { ok: true, results, used: used + 1, limit });
  }

  if (path === "/voice" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return fail(400, "invalid_text", "Send text to speak.");
    if (text.length > 500) return fail(400, "text_too_long", "Premium voice is limited to 500 characters per request.");
    if (!env || !env.ELEVENLABS_API_KEY) {
      return fail(503, "voice_not_configured", "Server premium voice is not set up yet. The free phone voice works without a key.");
    }
    // Free-plan API cannot use Voice Library voices (402 paid_plan_required,
    // live 24 Dec with Rachel). Default/premade voices work free; own
    // designed voice via env ELEVENLABS_VOICE_ID is future-proof (defaults
    // retire 31 Dec 2026). Chain tries next voice on 402/400/404.
    const ELEVEN_DEFAULT_VOICES = ["CwhRBWXzGAHq8TQ4Fs17", "EXAVITQu4vr4xnSDxMaL", "Xb7hH8MSUJpSbSDYk0k2"];
    const requestedVoice = typeof body.voiceId === "string" && /^[A-Za-z0-9]{8,64}$/.test(body.voiceId.trim())
      ? body.voiceId.trim() : "";
    const envVoice = typeof env.ELEVENLABS_VOICE_ID === "string" &&
      /^[A-Za-z0-9]{8,64}$/.test(env.ELEVENLABS_VOICE_ID.trim())
      ? env.ELEVENLABS_VOICE_ID.trim() : "";
    const voiceChain = [...new Set([requestedVoice, envVoice, ...ELEVEN_DEFAULT_VOICES].filter(Boolean))];
    const day = new Date().toISOString().slice(0, 10);
    const limit = auth.isOwner ? 100 : 10;
    const countKey = "voiceday:" + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    if (used >= limit) {
      return json(429, { ok: false, error: "daily_limit",
        message: "Daily premium voice limit reached (" + limit + "/day). It resets at midnight UTC. The free phone voice still works.",
        used, limit });
    }
    let audioBase64;
    try {
      const ms = timeoutMs(env, "ELEVENLABS_TIMEOUT_MS", 30000);
      let lastVoiceErr = null;
      for (const voiceId of voiceChain) {
        try {
          const res = await fetchWithTimeout(
            "https://api.elevenlabs.io/v1/text-to-speech/" + encodeURIComponent(voiceId), {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "audio/mpeg", "xi-api-key": cleanSecret(env.ELEVENLABS_API_KEY) },
            body: JSON.stringify({ text, model_id: "eleven_multilingual_v2" }),
          }, ms, "elevenlabs");
          if (!res.ok) {
            const err = providerError("elevenlabs", res.status,
              await withTimeout(res.json().catch(() => null), ms, "elevenlabs"),
              env.ELEVENLABS_API_KEY);
            err.status = res.status;
            throw err;
          }
          const buf = new Uint8Array(await withTimeout(res.arrayBuffer(), ms, "elevenlabs"));
          let bin = "";
          for (let i = 0; i < buf.length; i += 8192) {
            bin += String.fromCharCode.apply(null, buf.subarray(i, i + 8192));
          }
          audioBase64 = btoa(bin);
          break;
        } catch (e) {
          lastVoiceErr = e;
          // Library-voice/plan errors: try next free default voice.
          if (![400, 402, 403, 404].includes(e && e.status)) throw e;
        }
      }
      if (!audioBase64) throw lastVoiceErr || new Error("elevenlabs failed");
    } catch (e) {
      console.error("elevenlabs error:", e && e.message);
      const detail = providerDetail(e);
      return fail(502, "voice_error",
        "Premium voice could not be created right now" +
        (detail ? " (" + detail + ")" : "") +
        ". The free phone voice still works — tap Use Free Voice.");
    }
    await store.put(countKey, used + 1);
    return json(200, { ok: true, audioBase64, mime: "audio/mpeg", used: used + 1, limit });
  }


  // Real AI photo via Agnes free tier (secret AGNES_API_KEY, model
  // agnes-image-2.5-flash — official docs: all resolution tiers free).
  // No watermark (Pollinations anonymous kept its logo despite
  // nologo=true — user rejected watermarked photos 24 Dec).
  if (path === "/vision" && method === "POST") {
    const { body, error } = await readBody(request, 4 * 1024 * 1024);
    if (error) return fail(400, error, "Image is too large or invalid. Try a smaller photo.");
    const user = auth.identity;
    const mimeType = body.mimeType;
    if (!["image/jpeg", "image/png", "image/webp"].includes(mimeType) ||
        typeof body.data !== "string" || body.data.length < 100 ||
        body.data.length > 3 * 1024 * 1024 || !/^[A-Za-z0-9+/=]+$/.test(body.data)) {
      return fail(400, "invalid_image", "Send a JPEG/PNG/WebP image (base64, max ~2 MB).");
    }
    if (!env || !env.GEMINI_API_KEY) {
      return json(503, { ok: false, error: "vision_not_configured",
        message: "Vision is not switched on on the server yet." });
    }
    const day = new Date().toISOString().slice(0, 10);
    const countKey = "photoday:" + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    const limit = auth.isOwner ? GATEWAY.photo.ownerDailyCap : GATEWAY.photo.dailyCap;
    if (used >= limit) {
      return json(429, { ok: false, error: "daily_limit",
        message: "Daily free photo/vision limit reached (" + limit + "/day). It resets at midnight UTC.",
        used, limit });
    }
    const prompt = (typeof body.prompt === "string" && body.prompt.trim())
      ? body.prompt.trim().slice(0, 1000)
      : "Read all text in this image exactly. Output only the text.";
    try {
      const res = await fetchWithTimeout(
        "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL + ":generateContent",
        { method: "POST",
          headers: { "Content-Type": "application/json", "x-goog-api-key": cleanSecret(env.GEMINI_API_KEY) },
          body: JSON.stringify({ contents: [{ role: "user", parts: [
            { text: prompt }, { inlineData: { mimeType, data: body.data } }] }],
            generationConfig: { maxOutputTokens: 2000 } }) },
        30000, "gemini-vision");
      if (!res.ok) throw await providerHttpError("gemini-vision", res, env.GEMINI_API_KEY, 30000);
      const data = await withTimeout(res.json(), 10000, "gemini-vision");
      const parts = data && data.candidates && data.candidates[0] &&
        data.candidates[0].content && data.candidates[0].content.parts;
      const text = Array.isArray(parts)
        ? parts.map((x) => (x && typeof x.text === "string" ? x.text : "")).join("").trim() : "";
      if (!text) return json(502, { ok: false, error: "vision_empty",
        message: "Vision could not read this image. Try a clearer photo." });
      await store.put(countKey, used + 1);
      return json(200, { ok: true, text, model: GEMINI_MODEL, used: used + 1, limit });
    } catch (e) {
      console.error("vision error:", e && e.message);
      return json(502, { ok: false, error: "vision_error",
        message: "Vision could not read this image right now. Please try again." });
    }
  }

  if (path === "/photo" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return fail(400, "invalid_prompt", "Describe the photo first.");
    if (prompt.length > 2000) return fail(400, "prompt_too_long", "Keep the photo description under 2000 characters.");
    if (!env || (!env.AI && !env.AGNES_API_KEY)) {
      return fail(503, "photo_not_configured", "Server photo is not set up yet. Add your own Gemini/OpenAI key in Settings, or try again later.");
    }
    const sizes = { "9:16": "768x1344", "16:9": "1344x768", "1:1": "1024x1024" };
    const size = sizes[body.aspect] || "768x1344";
    const day = new Date().toISOString().slice(0, 10);
    const limit = auth.isOwner ? GATEWAY.photo.ownerDailyCap : GATEWAY.photo.dailyCap;
    const countKey = "photoday:" + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    if (used >= limit) {
      return json(429, { ok: false, error: "daily_limit",
        message: "Daily free photo limit reached (" + limit + "/day). It resets at midnight UTC.",
        used, limit });
    }
    const qualityPrompt = prompt + ". Ultra detailed, sharp focus, professional lighting, rich colours, high quality, no watermark, no logo, no text unless asked.";
    // Primary: Cloudflare Workers AI FLUX.1 schnell — fast (~seconds),
    // no watermark, free daily neurons. Fallback: Agnes image 2.5 flash.
    // FLUX.1 schnell accepts ONLY prompt + steps (max 8, prompt max 2048
    // chars) and returns a square JPEG. Passing width/height makes every
    // call fail (Workers AI error 5006, verified live 26 Dec 2026: FLUX
    // never succeeded, requests fell through to Agnes which then 429'd).
    // Aspect is therefore honoured only on the Agnes fallback; a square
    // photo that exists beats a 9:16 photo that errors.
    if (env && env.AI) {
      try {
        const flux = await withTimeout(env.AI.run("@cf/black-forest-labs/flux-1-schnell",
          { prompt: qualityPrompt.slice(0, 2048), steps: 8 }), 60000, "flux");
        const b64 = flux && typeof flux.image === "string" ? flux.image : "";
        if (b64) {
          await store.put(countKey, used + 1);
          return json(200, { ok: true, imageUrl: "", imageBase64: b64,
            model: "@cf/black-forest-labs/flux-1-schnell", size: "1024x1024",
            used: used + 1, limit });
        }
      } catch (e) { console.error("flux image error:", e && e.message); }
    }
    if (!env.AGNES_API_KEY) {
      return json(502, { ok: false, error: "photo_error", retryable: true,
        message: "Photo could not be created right now. Please try again in a minute." });
    }
    let data;
    try {
      // Agnes free tier rate-limits hard (HTTP 429 seen live 26 Dec 2026).
      // One quiet server-side retry after a short wait, hidden from user.
      for (let attempt = 0; attempt < 2; attempt++) {
        const res = await fetchWithTimeout("https://apihub.agnes-ai.com/v1/images/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json",
            Authorization: "Bearer " + cleanSecret(env.AGNES_API_KEY) },
          body: JSON.stringify({ model: "agnes-image-2.5-flash", prompt: qualityPrompt, size,
            extra_body: { response_format: "url" } }),
        }, timeoutMs(env, "AGNES_IMAGE_TIMEOUT_MS", 90000), "agnes-image");
        data = await withTimeout(res.json().catch(() => null), 15000, "agnes-image");
        if (res.ok) break;
        if ((res.status === 429 || res.status === 503) && attempt === 0) {
          await new Promise((r) => setTimeout(r,
            timeoutMs(env, "AGNES_IMAGE_RETRY_MS", 20000)));
          continue;
        }
        throw providerError("agnes-image", res.status, data, env.AGNES_API_KEY);
      }
    } catch (e) {
      console.error("agnes image error:", e && e.message);
      const detail = providerDetail(e);
      return json(502, { ok: false, error: "photo_error", retryable: true,
        message: "Photo could not be created right now" +
          (detail ? " (" + detail + ")" : "") + ". Please try again in a minute." });
    }
    const item = data && Array.isArray(data.data) ? data.data[0] : null;
    const imageUrl = item && typeof item.url === "string" && /^https:\/\//.test(item.url) ? item.url : "";
    const imageBase64 = item && typeof item.b64_json === "string" ? item.b64_json : "";
    if (!imageUrl && !imageBase64) {
      return json(502, { ok: false, error: "photo_error", retryable: true,
        message: "Photo service did not return an image. Please try again." });
    }
    await store.put(countKey, used + 1);
    return json(200, { ok: true, imageUrl, imageBase64,
      model: "agnes-image-2.5-flash", size, used: used + 1, limit });
  }


  // Real AI video via Agnes free tier (secret AGNES_API_KEY, $0 model
  // agnes-video-2.5-flash, ~1 req/min provider-side). Async: create task,
  // then poll /video/status. No paid model fallback, ever.
  if (path === "/video" && method === "POST") {
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const user = auth.identity;
    const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
    if (!prompt) return fail(400, "invalid_prompt", "Describe the video scene first.");
    if (prompt.length > 1000) return fail(400, "prompt_too_long", "Keep the scene description under 1000 characters.");
    if (!env || (!env.ZHIPU_API_KEY && !env.AGNES_API_KEY && !env.SILICONFLOW_API_KEY)) {
      return fail(503, "video_not_configured", "Free video is not switched on yet. Prompt and storyboard tools still work free.");
    }
    const aspect = ["9:16", "16:9", "1:1"].includes(body.aspect) ? body.aspect : "9:16";
    const duration = body.duration === 10 ? 10 : 5;
    const day = new Date().toISOString().slice(0, 10);
    const limit = auth.isOwner ? GATEWAY.video.ownerDailyCap : GATEWAY.video.dailyCap;
    const countKey = "videoday:" + user + ":" + day;
    const used = (await store.get(countKey)) || 0;
    if (used >= limit) {
      return json(429, { ok: false, error: "daily_limit",
        message: "Daily free video limit reached (" + limit + "/day). It resets at midnight UTC.",
        used, limit });
    }
    // Primary free route: Zhipu CogVideoX-Flash (free model, secret
    // ZHIPU_API_KEY from open.bigmodel.cn — no paid plan). Agnes queue is
    // often full, so a configured Zhipu key goes first; on any Zhipu
    // failure we fall through to Agnes -> SiliconFlow below.
    if (env && env.ZHIPU_API_KEY) {
      try {
        const zpSize = aspect === "16:9" ? "1280x720" : aspect === "1:1" ? "960x960" : "720x1280";
        const zpRes = await fetchWithTimeout("https://open.bigmodel.cn/api/paas/v4/videos/generations", {
          method: "POST",
          headers: { "Content-Type": "application/json",
            Authorization: "Bearer " + cleanSecret(env.ZHIPU_API_KEY) },
          body: JSON.stringify({ model: "cogvideox-flash", prompt,
            quality: "speed", with_audio: false, size: zpSize,
            duration: duration === 10 ? 10 : 5, fps: 30 }),
        }, 60000, "zhipu");
        const zpData = await withTimeout(zpRes.json().catch(() => null), 15000, "zhipu");
        if (zpRes.ok && zpData && zpData.id) {
          await store.put(countKey, used + 1);
          return json(200, { ok: true, videoId: "zp_" + String(zpData.id),
            status: "queued", model: "cogvideox-flash",
            provider: "zhipu", used: used + 1, limit });
        }
        console.error("zhipu video http", zpRes.status,
          safeProviderMessage(zpData, env.ZHIPU_API_KEY));
      } catch (zpErr) {
        console.error("zhipu video error:", zpErr && zpErr.message);
      }
    }
    if (!env.AGNES_API_KEY && !env.SILICONFLOW_API_KEY) {
      return json(502, { ok: false, error: "video_error", retryable: true,
        message: "The free video queue is full right now. The app will retry automatically." });
    }
    let data; let lastVideoError = null;
    for (let serverAttempt = 0; serverAttempt < 4; serverAttempt++) {
    try {
      if (serverAttempt > 0) await new Promise((r) => setTimeout(r, [4000, 8000, 15000][serverAttempt - 1]));
      const agnesHost = serverAttempt % 2 ? "apihub.agnes-ai.cn" : "apihub.agnes-ai.com";
      // Host/auth per official docs: apihub.agnes-ai.com (international;
      // api.agnes-ai.com is NOT the API host) + Authorization: Bearer key.
      const res = await fetchWithTimeout("https://" + agnesHost + "/v1/videos", {
        method: "POST",
        headers: { "Content-Type": "application/json",
          Authorization: "Bearer " + cleanSecret(env.AGNES_API_KEY) },
        // Agnes Video 2.5 Flash contract (official docs): mode required,
        // size must be string "720P", seconds as string "4"-"12", n=1.
        body: JSON.stringify({
          model: "agnes-video-2.5-flash", prompt, mode: "text",
          size: "720P", aspect_ratio: aspect,
          seconds: String(duration), n: 1,
        }),
      }, timeoutMs(env, "AGNES_TIMEOUT_MS", 90000), "agnes");
      data = await withTimeout(res.json().catch(() => null), 15000, "agnes");
      if (!res.ok) {
        // Agnes errors are {"detail":"..."} (401 key / 402 balance or
        // plan / 403 model access / 429 RPM) — surface status + message.
        throw providerError("agnes", res.status, data, env.AGNES_API_KEY);
      }
      break;
    } catch (e) {
      lastVideoError = e;
      const d0 = providerDetail(e);
      const q0 = /queue is full|retry later|busy/i.test(d0) || /http (429|503)/.test(d0);
      if (q0 && serverAttempt < 3) continue;
      console.error("agnes video error:", e && e.message);
      // Fallback: SiliconFlow Wan2.2 (secret SILICONFLOW_API_KEY; $1 new-user
      // credit ≈ 3 videos at $0.29 — finite, never auto-top-up).
      if (env && env.SILICONFLOW_API_KEY) {
        try {
          const sfSize = aspect === "16:9" ? "1280x720" : aspect === "1:1" ? "960x960" : "720x1280";
          const sfRes = await fetchWithTimeout("https://api.siliconflow.com/v1/video/submit", {
            method: "POST",
            headers: { "Content-Type": "application/json",
              Authorization: "Bearer " + cleanSecret(env.SILICONFLOW_API_KEY) },
            body: JSON.stringify({ model: "Wan-AI/Wan2.2-T2V-A14B", prompt,
              image_size: sfSize,
              negative_prompt: "flickering, distorted, unstable camera, watermark, text" }),
          }, 60000, "siliconflow");
          const sfData = await withTimeout(sfRes.json().catch(() => null), 15000, "siliconflow");
          if (sfRes.ok && sfData && sfData.requestId) {
            await store.put(countKey, used + 1);
            return json(200, { ok: true, videoId: "sf_" + String(sfData.requestId),
              status: "queued", model: "Wan-AI/Wan2.2-T2V-A14B",
              provider: "siliconflow", used: used + 1, limit });
          }
          console.error("siliconflow fallback http", sfRes.status,
            safeProviderMessage(sfData, env.SILICONFLOW_API_KEY));
        } catch (sfErr) {
          console.error("siliconflow fallback error:", sfErr && sfErr.message);
        }
      }
      const detail = providerDetail(e);
      const queueFull = /queue is full|retry later|busy/i.test(detail) ||
        /http (429|503)/.test(detail);
      return json(502, { ok: false, error: "video_error", retryable: queueFull,
        message: queueFull
          ? "The free video queue is full right now. The app will retry automatically."
          : "Video could not be started right now" +
            (detail ? " (" + detail + ")" : "") +
            ". The free video service may be busy — please try again in a minute." });
    }
    }
    const videoId = data && (data.video_id || data.id || data.task_id);
    if (!videoId) {
      const msg = safeProviderMessage(data, env.AGNES_API_KEY);
      return fail(502, "video_error",
        "Video service did not return a task" + (msg ? " (agnes: " + msg + ")" : "") +
        ". Please try again.");
    }
    await store.put(countKey, used + 1);
    return json(200, { ok: true, videoId: String(videoId),
      status: (data && data.status) || "queued",
      model: "agnes-video-2.5-flash", used: used + 1, limit });
  }

  if (path === "/video/status" && method === "GET") {
    const id = url.searchParams.get("id") || "";
    if (!/^[A-Za-z0-9._-]{3,160}$/.test(id)) {
      return fail(400, "invalid_id", "Missing video task id.");
    }
    // Zhipu CogVideoX-Flash tasks carry a zp_ prefix.
    if (id.startsWith("zp_")) {
      if (!env || !env.ZHIPU_API_KEY) {
        return fail(503, "video_not_configured", "Free video is not switched on yet.");
      }
      try {
        const zpRes = await fetchWithTimeout(
          "https://open.bigmodel.cn/api/paas/v4/async-result/" + encodeURIComponent(id.slice(3)), {
          headers: { Authorization: "Bearer " + cleanSecret(env.ZHIPU_API_KEY) },
        }, 30000, "zhipu");
        const zp = await withTimeout(zpRes.json().catch(() => null), 15000, "zhipu");
        if (!zpRes.ok) throw providerError("zhipu", zpRes.status, zp, env.ZHIPU_API_KEY);
        const st = String((zp && zp.task_status) || "");
        const vUrl = zp && Array.isArray(zp.video_result) && zp.video_result[0]
          ? String(zp.video_result[0].url || "") : "";
        const mapped = st === "SUCCESS" ? "completed" : st === "FAIL" ? "failed" : "in_progress";
        return json(200, { ok: true, status: mapped,
          progress: mapped === "completed" ? 100 : null,
          videoUrl: mapped === "completed" ? vUrl : "",
          detail: mapped === "failed" ? safeProviderMessage(zp, env.ZHIPU_API_KEY) : "",
          size: "", seconds: "" });
      } catch (e) {
        const detail = providerDetail(e);
        return fail(502, "video_error",
          "Could not check video progress" + (detail ? " (" + detail + ")" : "") + ". Please try again.");
      }
    }
    // SiliconFlow fallback tasks carry an sf_ prefix.
    if (id.startsWith("sf_")) {
      if (!env || !env.SILICONFLOW_API_KEY) {
        return fail(503, "video_not_configured", "Free video is not switched on yet.");
      }
      try {
        const sfRes = await fetchWithTimeout("https://api.siliconflow.com/v1/video/status", {
          method: "POST",
          headers: { "Content-Type": "application/json",
            Authorization: "Bearer " + cleanSecret(env.SILICONFLOW_API_KEY) },
          body: JSON.stringify({ requestId: id.slice(3) }),
        }, 30000, "siliconflow");
        const sf = await withTimeout(sfRes.json().catch(() => null), 15000, "siliconflow");
        if (!sfRes.ok) throw providerError("siliconflow", sfRes.status, sf, env.SILICONFLOW_API_KEY);
        const st = String((sf && sf.status) || "");
        const vUrl = sf && sf.results && Array.isArray(sf.results.videos) &&
          sf.results.videos[0] ? String(sf.results.videos[0].url || "") : "";
        const mapped = st === "Succeed" ? "completed" : st === "Failed" ? "failed" : "in_progress";
        return json(200, { ok: true, status: mapped,
          progress: mapped === "completed" ? 100 : null,
          videoUrl: mapped === "completed" ? vUrl : "",
          detail: mapped === "failed" ? safeProviderMessage(sf, env.SILICONFLOW_API_KEY) : "",
          size: "", seconds: "" });
      } catch (e) {
        const detail = providerDetail(e);
        return fail(502, "video_error",
          "Could not check video progress" + (detail ? " (" + detail + ")" : "") + ". Please try again.");
      }
    }
    if (!env || !env.AGNES_API_KEY) {
      return fail(503, "video_not_configured", "Free video is not switched on yet.");
    }
    let data;
    try {
      const res = await fetchWithTimeout("https://apihub.agnes-ai.com/agnesapi?video_id=" +
        encodeURIComponent(id) + "&model_name=agnes-video-2.5-flash", {
        headers: { Authorization: "Bearer " + cleanSecret(env.AGNES_API_KEY) },
      }, timeoutMs(env, "AGNES_TIMEOUT_MS", 30000), "agnes");
      data = await withTimeout(res.json().catch(() => null), 15000, "agnes");
      if (!res.ok) throw providerError("agnes", res.status, data, env.AGNES_API_KEY);
    } catch (e) {
      console.error("agnes video status error:", e && e.message);
      const detail = providerDetail(e);
      return fail(502, "video_error",
        "Could not check video progress" + (detail ? " (" + detail + ")" : "") +
        ". Please try again.");
    }
    const d = (data && (data.data || data)) || {};
    const rawUrl = d.url || d.video_url || (d.metadata && d.metadata.url) ||
      (typeof d.remixed_from_video_id === "string" && /^https?:\/\//.test(d.remixed_from_video_id)
        ? d.remixed_from_video_id : "");
    const status = String(d.status || (rawUrl ? "completed" : "in_progress")).toLowerCase();
    return json(200, { ok: true, status,
      progress: typeof d.progress === "number" ? d.progress : (status === "completed" ? 100 : null),
      videoUrl: status === "completed" ? rawUrl : "",
      // Failed tasks: surface Agnes' reason (redacted/truncated), else "".
      detail: status === "failed" ? safeProviderMessage(d, env.AGNES_API_KEY) : "",
      size: d.size || "", seconds: d.seconds || "" });
  }

  if (path === "/version" && method === "GET") {
    // Owner sets KV key "config:version" to announce a release, e.g.
    // {"latest":"1.6.3","versionCode":18,"url":"https://.../ZenvyraAI-v1.6.3.apk","notes":"What changed","force":false}
    // Default below = latest built version. It only announces an update
    // when KV config:version has a HIGHER versionCode + a public url.
    // Same answer for everyone: cache in-isolate 30s so an app-open
    // burst (100 users at once) is one KV read, not a hundred.
    const nowMs = Date.now();
    if (!versionCache.body || versionCache.expiresAt <= nowMs) {
      const cfg = await store.get("config:version");
      // Cache only a real release config; the no-config default is
      // never cached, so the owner's first config appears immediately.
      // A later release change lags at most 30s in this isolate.
      versionCache = {
        expiresAt: cfg && typeof cfg === "object" ? nowMs + 30000 : 0,
        body: cfg && typeof cfg === "object" ? {
          ok: true,
          latest: String(cfg.latest || "1.6.3"),
          versionCode: Number(cfg.versionCode) || 19,
          url: String(cfg.url || ""),
          notes: String(cfg.notes || ""),
          force: cfg.force === true,
        } : { ok: true, latest: "1.6.3", versionCode: 19, url: "", notes: "", force: false },
      };
    }
    return publicJson(200, versionCache.body, request, 30);
  }

  if (path.startsWith("/admin/")) {
    if (!auth || !auth.isOwner) {
      return fail(403, "owner_only", "Admin dashboard is available to the verified owner account only.");
    }
    if (path === "/admin/stats" && method === "GET") {
      const day = new Date().toISOString().slice(0, 10);
      const [usersRaw, bannedRaw, revenueRaw, actsRaw, referralRaw, usageRaw] =
        await Promise.all([
          store.get("admin:users"), store.get("admin:banned"),
          store.get("admin:revenue"), store.get("admin:activations"),
          store.get("admin:referrals"), store.get("admin:usage:" + day),
        ]);
      const users = usersRaw || {};
      const banned = bannedRaw || {};
      const revenue = revenueRaw || [];
      const acts = actsRaw || [];
      const referralTotals = referralRaw || { claims: 0, tokensGranted: 0 };
      const usageToday = usageRaw || {};
      const now = Date.now();
      // Historical guest identities (disabled 27 Dec 2026) are hidden:
      // Admin shows Google/Facebook accounts only.
      const identities = Object.keys(users)
        .filter((i) => users[i].typ !== "guest");
      const recent = identities
        .sort((a, b) => (users[b].lastSeen || 0) - (users[a].lastSeen || 0))
        .slice(0, 50);
      const trials = await Promise.all(
        recent.map((identity) => store.get("trial:" + identity)));
      const recentUsers = [];
      recent.forEach((identity, idx) => {
        const trial = trials[idx];
        const act = acts.find((a) => a.identity === identity);
        recentUsers.push({
          identity, typ: users[identity].typ,
          firstSeen: new Date(users[identity].firstSeen).toISOString(),
          lastSeen: new Date(users[identity].lastSeen).toISOString(),
          banned: !!banned[identity],
          trialEndsAt: trial ? new Date(trial.startedAt + TRIAL_DAYS * 86400000).toISOString() : null,
          proExpiry: act ? act.expiry : null,
        });
      });
      return json(200, { ok: true,
        users: { total: identities.length,
          google: identities.filter((i) => users[i].typ === "google").length,
          facebook: identities.filter((i) => users[i].typ === "facebook").length,
          activeToday: identities.filter((i) => now - (users[i].lastSeen || 0) < 86400000).length,
          banned: Object.keys(banned).length },
        usage: { chat: usageToday.chat || 0, search: usageToday.search || 0,
          voice: usageToday.voice || 0, photo: usageToday.photo || 0,
          video: usageToday.video || 0, builder: usageToday.builder || 0,
          chat_ok: usageToday.chat_ok || 0, chat_failed: usageToday.chat_failed || 0,
          search_ok: usageToday.search_ok || 0, search_failed: usageToday.search_failed || 0,
          voice_ok: usageToday.voice_ok || 0, voice_failed: usageToday.voice_failed || 0,
          photo_ok: usageToday.photo_ok || 0, photo_failed: usageToday.photo_failed || 0,
          video_ok: usageToday.video_ok || 0, video_failed: usageToday.video_failed || 0 },
        revenue: { totalInr: revenue.reduce((sum, e) => sum + (e.amountInr || 0), 0),
          entries: revenue.slice(0, 50) },
        referrals: { claims: referralTotals.claims || 0,
          tokensGranted: referralTotals.tokensGranted || 0,
          rewardTokens: REFERRAL_REWARD_TOKENS },
        activations: { total: acts.length,
          active: acts.filter((a) => !a.expiry || Date.parse(a.expiry) > now).length },
        recentUsers });
    }
    if (path === "/admin/revenue" && method === "POST") {
      const { body, error } = await readBody(request);
      if (error) return fail(400, error, "Request body must be valid JSON.");
      const amountInr = Number(body.amountInr);
      if (!Number.isFinite(amountInr) || amountInr <= 0 || amountInr > 10000000) {
        return fail(400, "invalid_amount", "amountInr must be a positive number.");
      }
      const revenue = (await store.get("admin:revenue")) || [];
      const entry = { id: newId("rev"), amountInr: Math.round(amountInr),
        note: typeof body.note === "string" ? body.note.slice(0, 200) : "",
        at: new Date().toISOString(), by: auth.identity };
      revenue.unshift(entry);
      await store.put("admin:revenue", revenue.slice(0, 1000));
      return json(201, { ok: true, entry,
        totalInr: revenue.reduce((sum, e) => sum + (e.amountInr || 0), 0) });
    }
    if (path === "/admin/activation" && method === "POST") {
      // Owner mints v2 codes here (ACTIVATION_SALT never leaves the server).
      if (!env.ACTIVATION_SALT) {
        return fail(503, "activation_not_configured", "ACTIVATION_SALT secret is not set on the server.");
      }
      const { body, error } = await readBody(request);
      if (error) return fail(400, error, "Request body must be valid JSON.");
      // Plans: monthly = ₹99 / 30 days, yearly = ₹899 / 365 days.
      const PLANS = { monthly: { days: 30, amountInr: 99 },
                      yearly: { days: 365, amountInr: 899 } };
      let plan = null, amountInr = null;
      if (body.plan !== undefined && body.plan !== "custom") {
        if (!PLANS[body.plan]) {
          return fail(400, "invalid_plan", "plan must be monthly, yearly or custom.");
        }
        plan = body.plan;
        amountInr = PLANS[plan].amountInr;
      }
      const days = plan ? PLANS[plan].days
        : Number.isInteger(body.days) ? body.days : 30;
      if (days < 1 || days > 3650) return fail(400, "invalid_days", "days must be 1-3650.");
      const expiryDate = new Date(Date.now() + days * 86400000);
      const expiry = expiryDate.toISOString().slice(0, 10).replace(/-/g, "");
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      const rand = new Uint8Array(6); crypto.getRandomValues(rand);
      const serial = [...rand].map((b) => alphabet[b % 36]).join("");
      const check = await activationV2Check(env, serial, expiry);
      return json(201, { ok: true, code: "ZENVYRA-" + serial + "-" + expiry + "-" + check,
        serial, days, plan: plan || "custom", amountInr,
        expiry: expiryDate.toISOString() });
    }
    if (path === "/admin/ban" && method === "POST") {
      const { body, error } = await readBody(request);
      if (error) return fail(400, error, "Request body must be valid JSON.");
      const identity = typeof body.identity === "string" ? body.identity.trim() : "";
      if (!identity || identity.length > 200) {
        return fail(400, "invalid_identity", "Send { identity, banned }.");
      }
      if (identity === OWNER_EMAIL) {
        return fail(400, "cannot_ban_owner", "The owner account cannot be banned.");
      }
      const banned = (await store.get("admin:banned")) || {};
      if (body.banned === true) {
        banned[identity] = { reason: typeof body.reason === "string" ? body.reason.slice(0, 200) : "",
          at: new Date().toISOString(), by: auth.identity };
      } else {
        delete banned[identity];
      }
      await store.put("admin:banned", banned);
      bannedCache = { value: banned, expiresAt: Date.now() + 15000 };
      return json(200, { ok: true, identity, banned: !!banned[identity] });
    }
  }

  return fail(404, "not_found", "Unknown route: " + method + " " + path);
}

/* Heavy-work gate: bounded concurrency per AI bucket (this isolate)
 * with a short FIFO wait. 100 users at once must not become 100
 * simultaneous upstream calls against free quotas, and nobody should
 * hang: over capacity = friendly retryable 503 + Retry-After.
 * Per-isolate only — a global queue is a later, owner-approved phase. */
const GATE_LIMITS = { chat: 60, search: 30, voice: 15, photo: 10, video: 6 };
const GATE_WAIT_MS = { chat: 10000, search: 10000, voice: 15000, photo: 15000, video: 15000 };
const gateState = {}; // bucket -> { running, waiters: [resolve] }
function gateBucketFor(path, method) {
  if (method !== "POST") return null;
  return path === "/chat" ? "chat" : path === "/search" ? "search"
    : path === "/voice" ? "voice" : path === "/video" ? "video"
    : path === "/photo" || path === "/vision" ? "photo" : null;
}
async function gateAcquire(bucket, env) {
  const limit = Math.max(1, Math.min(GATE_LIMITS[bucket],
    Number(env && env["GATE_" + bucket.toUpperCase()]) || GATE_LIMITS[bucket]));
  const st = gateState[bucket] || (gateState[bucket] = { running: 0, waiters: [] });
  if (st.running < limit) { st.running++; return true; }
  if (st.waiters.length >= 200) return false;
  const waitMs = timeoutMs(env, "GATE_WAIT_MS", GATE_WAIT_MS[bucket]);
  const got = await new Promise((resolve) => {
    const waiter = { resolve, timer: null };
    waiter.timer = setTimeout(() => {
      const i = st.waiters.indexOf(waiter);
      if (i >= 0) st.waiters.splice(i, 1);
      resolve(false);
    }, waitMs);
    st.waiters.push(waiter);
  });
  return got; // slot ownership transfers from gateRelease, running unchanged
}
function gateRelease(bucket) {
  const st = gateState[bucket];
  if (!st) return;
  const next = st.waiters.shift();
  if (next) { clearTimeout(next.timer); next.resolve(true); }
  else st.running = Math.max(0, st.running - 1);
}

export default {
  async fetch(request, env, ctx) {
    const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
    const bucket = gateBucketFor(path, request.method.toUpperCase());
    let gated = false;
    try {
      if (bucket) {
        gated = await gateAcquire(bucket, env || {});
        if (!gated) {
          return jsonResponse(503, { ok: false, error: "server_busy",
            retryable: true, retryAfterSeconds: 15,
            message: "Many people are using Zenvyra right now. Please wait a few seconds and try again." },
            request, { "Retry-After": "15" });
        }
      }
      const response = await handle(request, env || {});
      if (bucket) {
        // Bookkeeping off the response path: usage + lastOk were awaited
        // KV writes on two hot keys shared by every user.
        const bookkeeping = (async () => {
          try {
            const st = storage(env || {});
            const jobs = [bumpUsage(st, bucket,
              response.status < 400 ? "ok" : "failed")];
            if (response.status < 400) {
              jobs.push((async () => {
                const last = (await st.get("health:lastOk")) || {};
                last[bucket] = new Date().toISOString();
                await st.put("health:lastOk", last);
              })());
            }
            await Promise.all(jobs);
          } catch (e) { console.error("usage outcome failed:", e && e.message); }
        })();
        if (ctx && typeof ctx.waitUntil === "function") ctx.waitUntil(bookkeeping);
        else await bookkeeping; // local tests: deterministic
      }
      return response;
    } catch (err) {
      // Never leak stack traces to the client.
      console.error("zenvyra-server error:", err && err.message);
      return failResponse(500, "server_error", "Something went wrong on the server.", request);
    } finally {
      if (gated) gateRelease(bucket);
    }
  },
};
