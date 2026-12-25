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
 * AUTH (security phase): every route except GET / + /app (web UI),
 * GET /health, GET /version, the policy pages and
 * POST /auth/guest requires `Authorization: Bearer <token>`:
 *   - Google users: a Google Sign-In ID token (what the app sends today;
 *     aud = the public web client id below, iss accounts.google.com) OR a
 *     Firebase ID token for project zenvyra-c3e34. Both are verified here
 *     (RS256 signature against the matching Google JWKS, iss/aud/exp/iat/sub;
 *     routed by iss, which only selects the verifier — signature and aud
 *     are still fully checked).
 *     Identity for KV keys/caps = verified email (preserves existing data),
 *     or "google:<sub>" if the token has no verified email. Owner caps only
 *     for the verified owner email.
 *   - Guests: a server-issued HMAC-SHA256 token from POST /auth/guest
 *     {deviceId}, signed with the Worker secret AUTH_SECRET (7-day expiry, jti rotation:
 *     re-minting revokes older tokens for the device).
 *     Identity = deviceId (preserves existing guest data). Device ids may
 *     not contain "@" or ":" so a guest can never collide with a Google
 *     email/sub identity. NOTE: anyone who learns a deviceId can mint a
 *     guest token for it, so the app must use a random, unshared device id.
 * The client-sent `user` string is IGNORED for identity/caps. Old app
 * versions without a token get a clean 401 telling the user to update;
 * deploy this server together with the app version that sends tokens.
 * If AUTH_SECRET is not set, /auth/guest returns 503 auth_not_configured
 * (Google tokens still verify; they need no server secret).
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
  video:  { route: "/video",  primary: "agnes agnes-video-2.5-flash (AGNES_API_KEY, $0 free tier, ~1 req/min)",
            fallback: "none (clean error; app keeps prompt/storyboard tools)",
            dailyCap: 5, ownerDailyCap: 50 },
  photo:  { route: "/photo",  primary: "agnes agnes-image-2.0-flash (AGNES_API_KEY, free all tiers, no watermark)",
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
const GUEST_TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60; // 7 days (hardened: rotation on re-mint)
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
const RATE_LIMITS_PER_HOUR = { guest: 20, chat: 300, search: 120, voice: 60, video: 30, photo: 60, activation: 20, admin: 120 };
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

function jsonResponse(status, body, request) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(request) },
  });
}

function failResponse(status, error, message, request) {
  return jsonResponse(status, { ok: false, error, message }, request);
}

// Guest device ids: random app-generated ids (UUIDs fit). No "@" / ":" so a
// guest identity can never equal a Google email or "google:<sub>" identity.
function validGuestDeviceId(id) {
  return typeof id === "string" && /^[A-Za-z0-9._-]{8,128}$/.test(id);
}

/* -------- auth: Google Sign-In / Firebase ID tokens + guest tokens -------- */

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
async function issueGuestToken(env, deviceId, store, request) {
  const now = Math.floor(Date.now() / 1000);
  const jti = newId("gt");
  const header = { alg: "HS256", typ: "JWT", kid: "guest-v2" };
  const payload = {
    sub: deviceId,
    jti,
    typ: "guest",
    iss: "zenvyra-server",
    aud: "zenvyra-app",
    iat: now,
    exp: now + GUEST_TOKEN_TTL_SECONDS,
  };
  // Device binding + rotation: only the latest jti for this deviceId is
  // valid; re-minting (new login / refresh) revokes every older token.
  // IP/UA are stored hashed, for abuse review only, never returned.
  if (store) {
    try {
      const ip = request ? (request.headers.get("cf-connecting-ip") ||
        (request.headers.get("x-forwarded-for") || "").split(",")[0].trim()) : "";
      const ua = request ? (request.headers.get("user-agent") || "") : "";
      await store.put("guest-session:" + deviceId, {
        jti, iat: now, exp: payload.exp,
        ipHash: ip ? (await sha256Hex(ip)).slice(0, 16) : null,
        uaHash: ua ? (await sha256Hex(ua)).slice(0, 16) : null,
      }, { expirationTtl: GUEST_TOKEN_TTL_SECONDS + 3600 });
    } catch (e) { console.error("guest session store failed:", e && e.message); }
  }
  const enc = (obj) => base64UrlEncode(new TextEncoder().encode(JSON.stringify(obj)));
  const signingInput = enc(header) + "." + enc(payload);
  const sig = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(env.AUTH_SECRET),
    new TextEncoder().encode(signingInput)
  );
  return { token: signingInput + "." + base64UrlEncode(sig), expiresAt: payload.exp };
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

async function verifyGuestToken(env, jwt, store) {
  if (!env || !env.AUTH_SECRET) {
    return authError(503, "auth_not_configured",
      "Guest sign-in is not set up on the server yet. Please try again later.");
  }
  const p = jwt.payload;
  if (p.typ !== "guest" || p.iss !== "zenvyra-server" || p.aud !== "zenvyra-app" ||
      !validGuestDeviceId(p.sub)) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  let valid = false;
  try {
    valid = await crypto.subtle.verify(
      "HMAC",
      await hmacKey(env.AUTH_SECRET),
      base64UrlDecodeToBytes(jwt.signature),
      new TextEncoder().encode(jwt.signingInput)
    );
  } catch {
    valid = false;
  }
  if (!valid) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  const times = checkTimes(p);
  if (times === "expired") {
    return authError(401, "token_expired", "Guest session expired. Please reopen the app to continue.");
  }
  // Rotation/device binding: tokens minted after hardening carry a jti and
  // must match the stored session for the device. Legacy no-jti tokens are
  // rejected so a leaked old token cannot be replayed after deploy.
  if (typeof p.jti !== "string" || !p.jti) {
    return authError(401, "token_rotated", "Guest session was refreshed. Please reopen the app to continue.");
  }
  if (store) {
    try {
      const session = await store.get("guest-session:" + p.sub);
      if (!session || session.jti !== p.jti) {
        return authError(401, "token_rotated", "Guest session was refreshed. Please reopen the app to continue.");
      }
    } catch (e) { console.error("guest session check failed:", e && e.message); }
  }
  if (times !== "ok") {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  return { ok: true, typ: "guest", identity: p.sub, sub: p.sub, email: null, isOwner: false };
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

async function authenticate(request, env, store) {
  const header = request.headers.get("Authorization") || "";
  const m = header.match(/^Bearer\s+(.+)$/i);
  if (!m) {
    return authError(401, "unauthorized",
      "Please update the app to the latest version and sign in to continue.");
  }
  const jwt = parseJwt(m[1].trim());
  if (!jwt) {
    return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  }
  let auth = null;
  if (jwt.header.alg === "HS256") auth = await verifyGuestToken(env, jwt, store);
  else if (jwt.header.alg === "RS256") auth = await verifyGoogleIdToken(jwt);
  else return authError(401, "unauthorized", "Invalid sign-in token. Please sign in again or update the app to the latest version.");
  if (auth && auth.ok && store && !auth.isOwner) {
    try {
      const banned = await store.get("admin:banned");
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
    if (used >= limit) return { allowed: false, limit, used };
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
  }
  return record;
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
async function touchUser(store, auth) {
  try {
    const now = Date.now();
    const users = (await store.get("admin:users")) || {};
    const rec = users[auth.identity];
    if (rec && now - (rec.lastSeen || 0) < 3600000) return;
    users[auth.identity] = {
      typ: auth.typ, firstSeen: rec ? rec.firstSeen : now, lastSeen: now,
    };
    const keys = Object.keys(users);
    if (keys.length > 5000) {
      keys.sort((a, b) => (users[a].lastSeen || 0) - (users[b].lastSeen || 0));
      for (const k of keys.slice(0, keys.length - 5000)) delete users[k];
    }
    await store.put("admin:users", users);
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

/* ---------------- routes ---------------- */

const PROTECTED_ROUTES = new Set([
  "POST /trial/start",
  "GET /credits",
  "POST /credits/spend",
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
"privacy":{title:"Privacy Policy",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>Who we are</h3><p>Zenvyra.ai (the app is called Zenvyra AI) is produced by Akshan Sidd. This policy explains, in plain words, what data the app uses, where it goes, and the choices you have. Questions or requests: use Help & Support inside the app (WhatsApp support). We do not have a support email or postal address for this service, so please use the in-app route.</p><h3>Data stored on your phone</h3><p>Chats, photos, projects, skills, settings and any API keys you paste in Settings are stored on your phone. Your chat history is not uploaded to our server. API keys you add are sent only to the provider they belong to, never to the Zenvyra server, and are never included in data exports. Keep your phone and your keys safe; anyone with your unlocked phone may be able to use them.</p><h3>Google sign-in and guest use</h3><p>If you sign in with Google, the app receives your name, email address and profile photo from Google so it can personalise the app and verify your account with our server. We never receive or store your Google password. If you continue as a guest, the app creates a random device ID on your phone and our server issues a secure guest token for it. Please do not share your device ID or tokens.</p><h3>Free server features</h3><p>When you use free server chat, search, Deep Research, Feed or premium voice without your own key, the text you send (your message, search query or voice text) goes to the Zenvyra server, which forwards it to the AI provider that answers it \u2014 for example Google Gemini or Cloudflare Workers AI for chat, Tavily for search, and ElevenLabs for premium voice when that feature is switched on. Those providers process the content under their own privacy policies and terms. Our server does not store your chat messages; it only counts daily usage so free limits work fairly.</p><h3>Sync data on our server</h3><p>To run your trial, Pro activation, credits and features across sessions, our server stores a small amount of account data under your verified Google email, or under your guest device ID if you are not signed in: trial start date, credit counts, daily usage counts, task titles and results, scheduled reminders, and memory notes you choose to sync. We do not sell this data and we do not use it for advertising.</p><h3>Your own API keys and third parties</h3><p>If you select a provider with your own key (such as Gemini, Groq or OpenRouter), your message goes directly from your phone to that provider and their policies apply. Photo generation may use a free third-party image service, and links you open (for example WhatsApp, YouTube or a website) take you to those services, which have their own policies. We are not responsible for third-party services, but we only connect to them to provide the feature you asked for.</p><h3>Payments</h3><p>Pro is paid by UPI outside the app's own payment system: you pay with your UPI app or by scanning the QR code, then send the payment screenshot to us on WhatsApp so we can send your activation code. We never see or store your card number, bank password, UPI PIN or OTP \u2014 never share those with anyone, including us. Your payment screenshot and WhatsApp number are used only to verify payment and provide support.</p><h3>Microphone, notifications and permissions</h3><p>The microphone runs only when you tap a mic or voice button, and speech recognition may be provided by your phone's built-in service. The app asks only for the permissions a feature needs. There is no analytics SDK and no ad tracking in the app.</p><h3>How long we keep data, and deletion</h3><p>Phone data stays until you delete it in the app, reset app data, or uninstall. Server sync data (trial, credits, tasks, reminders, memory notes) is kept while your account is in use so the service works. To request deletion of your server data, contact us through Help & Support in the app (WhatsApp) from the account or device you used, and tell us clearly that you want your Zenvyra server data deleted. We will verify it is really you (for example by your Google email or device details) and delete the sync data we hold, except records we must keep for payment, fraud-prevention or legal reasons. Deleting server data may end your trial/Pro status and synced memory, and cannot be undone.</p><h3>Children</h3><p>Zenvyra AI is not directed at children under 13, and paid Pro should only be bought by an adult or with a parent/guardian's permission. If you believe a child has given us personal data, contact us through Help & Support and we will delete it.</p><h3>Security and changes</h3><p>We use sign-in verification, encrypted connections and daily limits to protect the service, but no system is perfectly secure, so please use a screen lock and keep your keys private. We may update this policy as the app grows; important changes will be shown in the app, and the effective date at the top will change. Continuing to use the app after a change means you accept the updated policy.</p>"},
"terms":{title:"Terms of Service",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>Welcome</h3><p>These Terms are an agreement between you and Zenvyra.ai, produced by Akshan Sidd, for using the Zenvyra AI app and its server features. By using the app you accept these Terms, our Privacy Policy, Refund & Cancellation Policy and Acceptable Use rules. If you do not agree, please do not use the app. Contact: Help & Support inside the app (WhatsApp support).</p><h3>What Zenvyra AI is</h3><p>Zenvyra AI is an AI assistant app: chat, voice, tools, photo creation, video prompts and storyboards, research and related features. Some features run free through our server with daily limits, some run through API keys you add yourself, and some features may be added, changed or removed over time. Real video generation runs free through our server with daily limits when switched on; Video Studio also creates prompts and storyboards.</p><h3>Trial, Pro and activation</h3><p>New users get a 7-day free trial. After the trial, Pro costs \u20b999 per month unless a different price is shown in the app before you pay. Payment is by UPI, then you send the payment screenshot on WhatsApp and receive an activation code. A code is for one account/device, is non-transferable, and must not be shared, sold or published. Pro runs for the period shown when you activate (normally 30 days per monthly payment) and does not auto-renew or auto-charge you; you choose whether to pay again. We may refuse or cancel activation obtained by fraud, fake screenshots, chargebacks or abuse.</p><h3>Free limits, credits and availability</h3><p>Free server features depend on free provider quotas that we do not control. Daily limits, credits, models and features may change, pause or run out for the day, and we do not guarantee uptime, speed, any particular AI model, or that a free feature will always be available. Credits are a usage counter, not money, and have no cash value. If you add your own API key, that provider's limits, pricing and terms apply to you directly.</p><h3>AI answers can be wrong</h3><p>AI output can be incomplete, outdated or simply wrong, and may sound confident while being incorrect. Zenvyra AI does not provide medical, legal, financial, tax or other professional advice. Always verify important matters yourself or with a qualified professional before acting. You are responsible for checking AI output before you rely on it, publish it, or use it in business, studies or legal/financial decisions.</p><h3>Your content and responsibility</h3><p>You keep ownership of the content you create. You give us permission to process your messages, files and prompts only as needed to operate the service (for example sending them to the AI provider that answers you). You are fully responsible for content you generate, upload, publish or share using the app, including making sure you have the rights to any text, image, voice or music you use and that your content does not break the law or anyone else's rights. Do not present AI output as a real person, real event or official statement when it is not.</p><h3>Our app and brand</h3><p>The Zenvyra name, logo, app design and software belong to Zenvyra.ai / Akshan Sidd. These Terms do not give you any right to copy, resell, reverse-engineer for misuse, or pass off the app or brand as your own. Feedback you send us may be used to improve the app without payment to you.</p><h3>Accounts, suspension and trial abuse</h3><p>Use only your own Google account and your own API keys. Do not create multiple accounts or devices to abuse the free trial or free limits, do not bypass payment, activation, rate limits or security, and do not attack, overload or scrape our server. We may limit, suspend or close access, and cancel activation, if we reasonably believe there is abuse, fraud, chargeback misuse, illegal use or a serious breach of these Terms. Where practical we will tell you why through support.</p><h3>Third-party providers</h3><p>Chat, search, voice, photo and other features may be provided by third parties such as Google, Cloudflare, Tavily, ElevenLabs and the provider of any key you add. Their terms and policies also apply, and their services may change or stop. We are not responsible for third-party outages, content or charges on your own provider accounts.</p><h3>Price and feature changes</h3><p>We may change prices, plans, limits or features for the future. Changes will be shown in the app before they affect a new payment; a price change does not change a Pro period you have already paid for. If a paid feature is permanently removed during your paid period, contact support and we will offer a fair solution under the Refund Policy.</p><h3>Liability</h3><p>The app is provided 'as is' and 'as available'. To the maximum extent allowed by law, we are not liable for indirect or consequential loss, loss of data, profits or business, or for decisions you make based on AI output. Nothing in these Terms limits liability that cannot legally be limited. Our total liability for a paid claim will not exceed the amount you paid us for Pro in the 3 months before the claim.</p><h3>Ending use, law and disputes</h3><p>You may stop using the app at any time and request server-data deletion as described in the Privacy Policy. These Terms are governed by the laws of India. If there is a problem, please contact us first through Help & Support in the app so we can try to solve it quickly and fairly; if it cannot be solved, disputes will be handled by the competent courts in India. If any part of these Terms is found unenforceable, the rest remains in effect.</p>"},
"refund":{title:"Refund & Cancellation Policy",body:"<p><b>Effective date: 24 December 2026 \u00b7 Zenvyra.ai \u2014 A Product by Akshan Sir \u00b7 Produced by Akshan Sidd</b></p><h3>How payment works</h3><p>Pro costs \u20b999 per month (unless a different price is shown in the app before you pay). You pay by UPI using your own UPI app or the QR code, send the payment screenshot on WhatsApp through Help & Support, and receive an activation code. Pro normally runs 30 days from activation. There is no auto-renewal and no auto-charge: when Pro ends, you simply choose whether to pay again.</p><h3>Digital service</h3><p>Zenvyra AI Pro is a digital service that starts as soon as your activation code is issued and used. Because of this, a Pro period that has already been used is generally non-refundable, and we do not refund unused days if you simply change your mind, stop using the app, or your own API key/provider stops working.</p><h3>When we will refund or fix it</h3><p>Contact support within 7 days of payment if: you paid twice for the same month (duplicate payment), your payment succeeded but activation failed and we cannot fix it, or we permanently remove a paid feature during your paid period with no fair alternative. In these cases we will first try to activate or extend your Pro; if that is not possible, we will refund the affected payment to the same UPI account it came from. Refunds are normally processed within 7 working days after approval; your bank/UPI app may take extra time to show it.</p><h3>What is not refundable</h3><p>We cannot refund payments sent to a wrong UPI ID that is not ours, payments where no screenshot/proof can be verified, activation codes that were shared, sold or used on another account, or accounts suspended for fraud, fake screenshots, chargeback misuse or serious abuse. Free trial time and free credits have no cash value.</p><h3>Cancellation</h3><p>There is nothing to cancel to stop future charges, because we never auto-charge you. If you do not pay again, Pro simply ends at the end of your paid period and the app returns to trial-ended/free limits. You may also ask us to delete your server data as described in the Privacy Policy; deleting data does not create a refund for a used period.</p><h3>How to ask</h3><p>Use Help & Support inside the app (WhatsApp), send your payment screenshot, UPI transaction/reference ID, date and the Google email or device you activated on, and explain the problem. Please contact us first before raising a bank chargeback, so we can fix genuine mistakes quickly. Fake or abusive chargebacks may lead to suspension.</p>"},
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

// Zenvyra web version (phone / tablet / laptop / computer): a single
// self-contained page served at GET / and GET /app. No external assets,
// no keys in the page — it mints a guest token (POST /auth/guest with a
// random device id kept in localStorage) and calls the same-origin API.
// Photo uses server /photo (Agnes, no watermark); video polls /video/status.
function webAppHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0b1020">
<meta name="description" content="Zenvyra AI on the web — chat, code, tasks, research, photo, video and voice. Produced by Akshan Sidd.">
<title>Zenvyra AI — Web</title>
<style>
*{box-sizing:border-box}
:root{--bg:#0b1020;--panel:#121a33;--panel2:#0f1730;--line:#26325c;--text:#eef1fb;--muted:#a7b2d4;--gold:#f5c542;--blue:#4f7cff;--ok:#3ddc97;--bad:#ff7a7a;--radius:16px}
html,body{margin:0;padding:0;background:radial-gradient(1100px 520px at 85% -10%,#1d2c63 0,var(--bg) 55%);color:var(--text);font-family:system-ui,-apple-system,"Segoe UI",Roboto,Helvetica,Arial,sans-serif}
a{color:var(--gold);text-decoration:none}a:hover{text-decoration:underline}
button,input,select,textarea{font:inherit;color:inherit}
header{position:sticky;top:0;z-index:20;display:flex;align-items:center;gap:12px;padding:12px 18px;background:rgba(11,16,32,.92);backdrop-filter:blur(8px);border-bottom:1px solid var(--line)}
.logo{width:40px;height:40px;flex:0 0 40px;border-radius:12px;display:grid;place-items:center;font-weight:900;font-size:22px;color:#0b1020;background:linear-gradient(135deg,var(--gold),#ffe08a 55%,var(--blue))}
.brand{line-height:1.15}.brand b{font-size:19px;letter-spacing:.6px}.brand span{display:block;font-size:12px;color:var(--muted)}
.spacer{flex:1}
.pill{display:inline-flex;align-items:center;gap:7px;padding:8px 13px;border:1px solid var(--line);border-radius:999px;background:var(--panel);font-size:13px;min-height:38px}
.dot{width:9px;height:9px;border-radius:50%;background:var(--muted)}.dot.ok{background:var(--ok)}.dot.bad{background:var(--bad)}
.layout{display:grid;grid-template-columns:330px minmax(0,1fr);gap:16px;max-width:1440px;margin:0 auto;padding:16px;align-items:start}
aside{display:grid;gap:14px;position:sticky;top:78px;max-height:calc(100dvh - 94px);overflow:auto;padding-right:2px;scrollbar-width:thin}
.card{background:linear-gradient(180deg,var(--panel),var(--panel2));border:1px solid var(--line);border-radius:var(--radius);padding:15px}
.card h2{margin:0 0 6px;font-size:15px;letter-spacing:.3px}.card p{margin:6px 0;color:var(--muted);font-size:13.5px;line-height:1.55}
.modes{display:grid;grid-template-columns:1fr 1fr;gap:8px}
.btn{appearance:none;border:1px solid var(--line);background:#18234a;color:var(--text);border-radius:12px;padding:11px 13px;min-height:44px;cursor:pointer;font-weight:650;text-align:center}
.btn:hover{border-color:var(--blue)}.btn:focus-visible,textarea:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--gold);outline-offset:2px}
.btn.active{background:linear-gradient(135deg,var(--gold),#ffd970);color:#141003;border-color:transparent}
.btn.primary{background:linear-gradient(135deg,var(--blue),#7aa2ff);border-color:transparent;color:#fff;width:100%}
.btn.gold{background:linear-gradient(135deg,var(--gold),#ffd970);border-color:transparent;color:#141003;width:100%}
.btn:disabled{opacity:.55;cursor:wait}
.row{display:flex;gap:8px}.row>*{flex:1}
label{font-size:13px;color:var(--muted);display:block;margin:10px 0 5px}
textarea,input[type=text],select{width:100%;background:#0a1128;border:1px solid var(--line);border-radius:12px;padding:11px 12px;min-height:44px}
textarea{resize:vertical;line-height:1.5}
.switch{display:flex;align-items:center;gap:10px;margin-top:12px;font-size:14px;color:var(--text);cursor:pointer}
.switch input{width:20px;height:20px;accent-color:var(--gold)}
.price{font-size:26px;font-weight:850}.price small{font-size:13px;color:var(--muted);font-weight:600}
.links{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:13.5px;margin-top:8px}
.health{font-size:13px;display:grid;gap:5px;margin-top:8px}
.health div{display:flex;justify-content:space-between;gap:12px;border-bottom:1px dashed rgba(255,255,255,.08);padding-bottom:4px}
.health span{color:var(--muted)}.health b{font-weight:650;text-align:right;word-break:break-word}
main{min-width:0;display:grid;gap:12px}
.hero{padding:20px}.hero h1{margin:0 0 6px;font-size:clamp(24px,4vw,38px);line-height:1.15}.hero p{max-width:760px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.chip{border:1px solid var(--line);background:#0a1128;color:var(--muted);border-radius:999px;padding:8px 12px;min-height:38px;cursor:pointer;font-size:13px}
.chip:hover{color:var(--text);border-color:var(--gold)}
#messages{display:grid;gap:12px;min-height:300px}
.msg{max-width:min(860px,94%);padding:13px 15px;border-radius:18px;line-height:1.6;white-space:pre-wrap;word-break:break-word;border:1px solid var(--line);background:var(--panel)}
.msg.user{justify-self:end;background:linear-gradient(135deg,#27448f,#1b2c63);border-bottom-right-radius:6px}
.msg.ai{justify-self:start;border-bottom-left-radius:6px}
.msg .who{font-size:11.5px;letter-spacing:.7px;text-transform:uppercase;color:var(--gold);font-weight:800;margin-bottom:5px}
.msg.user .who{color:#bcd0ff}
.msg img,.msg video{display:block;max-width:100%;width:min(520px,100%);border-radius:12px;margin-top:8px;background:#000}
.msg .src{margin-top:10px;font-size:13px;white-space:normal}.msg .src a{display:block;margin:3px 0}
.msg .acts{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
.msg .acts button{border:1px solid var(--line);background:#0a1128;border-radius:999px;padding:7px 12px;min-height:36px;cursor:pointer;font-size:13px}
.status{color:var(--muted);font-size:13.5px;min-height:20px}
.composer{position:sticky;bottom:12px;background:rgba(15,23,48,.96);border:1px solid var(--line);border-radius:20px;padding:12px;box-shadow:0 18px 44px rgba(0,0,0,.42)}
.composer .box{display:flex;gap:10px;align-items:flex-end}
#input{flex:1;min-height:52px;max-height:170px;font-size:16px}
#send{flex:0 0 auto;min-width:104px;min-height:52px;border-radius:14px}
.hint{color:var(--muted);font-size:12.5px;margin:8px 2px 0}
footer{max-width:1440px;margin:0 auto;padding:4px 18px 26px;color:var(--muted);font-size:13px;line-height:1.7}
@media(max-width:980px){.layout{grid-template-columns:1fr}aside{position:static;max-height:none;overflow:visible;grid-template-columns:1fr 1fr}main{order:-1}}
@media(max-width:640px){.layout{padding:10px;gap:10px}aside{grid-template-columns:1fr}.msg{max-width:100%}#send{min-width:82px}header{padding:10px 12px}.brand b{font-size:17px}.pill{padding:7px 10px}.hero{padding:16px}.composer{bottom:8px}}
</style>
</head>
<body>
<header>
  <div class="logo" aria-hidden="true">Z</div>
  <div class="brand"><b>ZENVYRA.AI</b><span>Produced by Akshan Sidd</span></div>
  <div class="spacer"></div>
  <span class="pill"><span class="dot" id="netDot"></span><span id="netText">Connecting…</span></span>
</header>

<div class="layout">
  <aside>
    <section class="card" aria-label="Modes">
      <h2>Mode</h2>
      <p>Pick how Zenvyra should answer. Replies match your language — English, Hindi or Hinglish.</p>
      <div class="modes" id="modes">
        <button class="btn active" data-mode="chat" type="button">Chat</button>
        <button class="btn" data-mode="code" type="button">Code</button>
        <button class="btn" data-mode="task" type="button">Task</button>
        <button class="btn" data-mode="research" type="button">Research</button>
      </div>
      <label for="modelSelect">AI Model · Free, no key</label>
      <select id="modelSelect">
        <option value="gemini-flash-lite" selected>Gemini Flash Lite · Fast</option>
        <option value="gemini-flash">Gemini Flash · Smart</option>
        <option value="agnes-3.0-flash">Agnes 3.0 Flash · Smart</option>
        <option value="agnes-2.5-flash">Agnes 2.5 Flash · Fast</option>
        <option value="llama-3.3-70b">Llama 3.3 70B · Smart</option>
        <option value="llama-4-scout">Llama 4 Scout · Balanced</option>
        <option value="mistral-small-3.1">Mistral Small 3.1 · Balanced</option>
        <option value="qwen2.5-coder-32b">Qwen2.5 Coder 32B · Code</option>
        <option value="gpt-oss-20b">GPT-OSS 20B · Reasoning</option>
        <option value="gemma-4-26b">Gemma 4 26B · Balanced</option>
      </select>
      <label class="switch"><input type="checkbox" id="searchToggle"> Search the web first</label>
      <p>Research mode always searches first, then answers with sources.</p>
    </section>

    <section class="card" aria-label="Photo">
      <h2>AI Photo</h2>
      <p>Free realistic photo. Describe it in detail for the best result.</p>
      <label for="photoPrompt">Photo description</label>
      <textarea id="photoPrompt" rows="3" placeholder="A cinematic mountain village at sunrise, golden light, ultra detailed"></textarea>
      <label for="photoAspect">Size</label>
      <select id="photoAspect">
        <option value="1024x1024">Square 1:1</option>
        <option value="720x1280" selected>Vertical 9:16</option>
        <option value="1280x720">Wide 16:9</option>
      </select>
      <p></p>
      <button class="btn primary" id="photoBtn" type="button">Generate Photo</button>
    </section>

    <section class="card" aria-label="Video">
      <h2>AI Video</h2>
      <p>Free cinematic video. Generation can take a few minutes — keep this tab open.</p>
      <label for="videoPrompt">Video scene</label>
      <textarea id="videoPrompt" rows="3" placeholder="A drone shot flying over a river valley at sunset, cinematic"></textarea>
      <div class="row">
        <div><label for="videoAspect">Size</label>
          <select id="videoAspect"><option>9:16</option><option>16:9</option><option>1:1</option></select></div>
        <div><label for="videoDuration">Length</label>
          <select id="videoDuration"><option value="5">5 seconds</option><option value="10">10 seconds</option></select></div>
      </div>
      <p></p>
      <button class="btn primary" id="videoBtn" type="button">Generate Video</button>
    </section>

    <section class="card" aria-label="Voice">
      <h2>Voice</h2>
      <p>Free voice uses your device. Premium voice is limited per day.</p>
      <label for="voiceText">Text to speak</label>
      <textarea id="voiceText" rows="3" placeholder="Type something, or leave empty to hear the last reply"></textarea>
      <p></p>
      <div class="row">
        <button class="btn" id="voiceBtn" type="button">Free Voice</button>
        <button class="btn" id="premiumVoiceBtn" type="button">Premium Voice</button>
      </div>
      <p id="voiceStatus" class="status"></p>
    </section>

    <section class="card" aria-label="Trial and Pro">
      <h2>7-Day Free Trial</h2>
      <p>Start free on phone, tablet, laptop or computer. No card needed.</p>
      <div class="price">₹99 <small>/ month Pro</small></div>
      <p>After the trial, Pro is ₹99 per month. Pay by UPI and send the payment screenshot on WhatsApp to get your activation code. No auto-charge.</p>
      <a class="btn gold" style="display:block;text-decoration:none" target="_blank" rel="noopener" href="https://wa.me/917457097180?text=Hello%20Zenvyra%20AI%20support%2C%20I%20need%20help%20with%20Zenvyra.">WhatsApp Support</a>
      <div class="links">
        <a href="/privacy">Privacy Policy</a><a href="/terms">Terms of Service</a>
        <a href="/refund">Refund Policy</a><a href="/acceptable-use">Acceptable Use</a>
      </div>
    </section>

    <section class="card" aria-label="App health">
      <h2>App Health</h2>
      <p>Live server status. If a feature shows “missing”, it is not switched on yet.</p>
      <button class="btn" id="healthBtn" type="button" style="width:100%">Refresh Health</button>
      <div class="health" id="healthPanel"><div><span>Status</span><b>Checking…</b></div></div>
    </section>
  </aside>

  <main>
    <section class="card hero">
      <h1>Zenvyra AI, now on the web.</h1>
      <p>Chat, write code, plan tasks, research with sources, create photos and videos, and listen with voice — on your phone, tablet, laptop or computer. Just type below. No sign-up needed to start.</p>
      <div class="chips">
        <button class="chip" type="button" data-prompt="Give me 5 viral video ideas for a history channel">Viral video ideas</button>
        <button class="chip" type="button" data-prompt="Write a simple HTML page for my shop">Make a website</button>
        <button class="chip" type="button" data-prompt="kya haal hai bhai">kya haal hai bhai</button>
        <button class="chip" type="button" data-prompt="Explain how to grow a YouTube channel from zero">Grow on YouTube</button>
      </div>
    </section>

    <div id="messages" aria-live="polite"></div>
    <div class="status" id="status"></div>

    <section class="composer" aria-label="Message composer">
      <div class="box">
        <textarea id="input" rows="2" placeholder="Message Zenvyra AI…" aria-label="Message Zenvyra AI"></textarea>
        <button class="btn primary" id="send" type="button" style="width:auto">Send</button>
      </div>
      <p class="hint">Press Enter to send · Shift + Enter for a new line · AI can make mistakes, please verify important facts.</p>
    </section>
  </main>
</div>

<footer>
  Zenvyra.ai — A Product by Akshan Sir · Produced by Akshan Sidd<br>
  <a href="/privacy">Privacy</a> · <a href="/terms">Terms</a> · <a href="/refund">Refund</a> · <a href="/acceptable-use">Acceptable Use</a> ·
  <a target="_blank" rel="noopener" href="https://wa.me/917457097180?text=Hello%20Zenvyra%20AI%20support">WhatsApp Support</a>
</footer>

<script>
"use strict";
var $=function(id){return document.getElementById(id)};
var messagesEl=$("messages"),inputEl=$("input"),statusEl=$("status");
var mode="chat",history=[],lastReply="",busy=false;
var MODE_PREFIX={
 chat:"",
 code:"Code mode: you are an expert programmer. Give clean, working, complete code with brief explanation, file names and run steps. ",
 task:"Task mode: turn this into a clear step-by-step plan with priorities, time estimates and a final checklist. ",
 research:"Research mode: give a deep, structured answer with key facts, pros and cons, and a clear conclusion. Use the web sources provided when present. "
};
function setStatus(t){statusEl.textContent=t||""}
function scrollDown(){window.scrollTo({top:document.body.scrollHeight,behavior:"smooth"})}
function addMsg(who,text){
 var d=document.createElement("div");d.className="msg "+(who==="You"?"user":"ai");
 var w=document.createElement("div");w.className="who";w.textContent=who;d.appendChild(w);
 var b=document.createElement("div");b.textContent=text;d.appendChild(b);
 messagesEl.appendChild(d);scrollDown();return d;
}
function addActions(box,text){
 var a=document.createElement("div");a.className="acts";
 var copy=document.createElement("button");copy.type="button";copy.textContent="Copy";
 copy.onclick=function(){if(navigator.clipboard)navigator.clipboard.writeText(text);copy.textContent="Copied";setTimeout(function(){copy.textContent="Copy"},1500)};
 var speak=document.createElement("button");speak.type="button";speak.textContent="Listen";
 speak.onclick=function(){speakFree(text)};
 a.appendChild(copy);a.appendChild(speak);box.appendChild(a);
}
function deviceId(){
 var id=null;try{id=localStorage.getItem("zenvyra_device_id")}catch(e){}
 if(!id||!/^[A-Za-z0-9._-]{3,128}$/.test(id)){
  id="web-"+(window.crypto&&crypto.randomUUID?crypto.randomUUID():Date.now().toString(36)+Math.random().toString(36).slice(2,12));
  try{localStorage.setItem("zenvyra_device_id",id)}catch(e){}
 }
 return id;
}
var tokenPromise=null;
function guestToken(force){
 if(tokenPromise&&!force)return tokenPromise;
 tokenPromise=(async function(){
  var saved=null,exp=0;
  try{saved=localStorage.getItem("zenvyra_guest_token");exp=Number(localStorage.getItem("zenvyra_guest_exp")||0)}catch(e){}
  if(!force&&saved&&exp>Date.now()+60000)return saved;
  var res=await fetch("/auth/guest",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({deviceId:deviceId()})});
  var data=await res.json().catch(function(){return{}});
  if(!res.ok||!data.token)throw new Error(data.message||"Could not start a guest session. Please refresh and try again.");
  try{localStorage.setItem("zenvyra_guest_token",data.token);
      localStorage.setItem("zenvyra_guest_exp",String(Date.parse(data.expiresAt)||(Date.now()+86400000)))}catch(e){}
  return data.token;
 })();
 tokenPromise.catch(function(){tokenPromise=null});
 return tokenPromise;
}
async function api(path,opts){
 opts=opts||{};
 for(var attempt=0;attempt<2;attempt++){
  var token=await guestToken(attempt>0);
  var headers={"Content-Type":"application/json","Authorization":"Bearer "+token};
  var res=await fetch(path,{method:opts.method||"POST",headers:headers,body:opts.body?JSON.stringify(opts.body):undefined});
  var data=await res.json().catch(function(){return{}});
  if(res.status===401&&attempt===0){try{localStorage.removeItem("zenvyra_guest_token")}catch(e){}continue}
  if(!res.ok)throw new Error(data.message||("Request failed ("+res.status+"). Please try again."));
  return data;
 }
 throw new Error("Session expired. Please refresh the page.");
}
async function searchWeb(query){
 var data=await api("/search",{body:{query:query.slice(0,300)}});
 return Array.isArray(data.results)?data.results:[];
}
async function sendChat(text){
 if(busy||!text.trim())return;
 busy=true;$("send").disabled=true;
 addMsg("You",text);inputEl.value="";
 var thinking=addMsg("Zenvyra AI","Thinking…");
 try{
  var sources=[],context="";
  if(mode==="research"||$("searchToggle").checked){
   thinking.lastChild.textContent="Searching the web…";
   try{sources=await searchWeb(text);
    if(sources.length)context="\\n\\nWeb sources:\\n"+sources.map(function(s,i){return (i+1)+". "+s.title+" — "+s.snippet+" ("+s.url+")"}).join("\\n");
   }catch(e){context="\\n\\n(Web search could not run: "+e.message+" Answer from your own knowledge and say so.)"}
   thinking.lastChild.textContent="Thinking…";
  }
  var msgs=history.slice(-16).concat([{role:"user",content:MODE_PREFIX[mode]+text+context}]);
  var data=await api("/chat",{body:{messages:msgs,model:$("modelSelect").value}});
  var reply=String(data.reply||"").trim()||"Sorry, I could not reply. Please try again.";
  thinking.lastChild.textContent=reply;lastReply=reply;
  history.push({role:"user",content:text},{role:"assistant",content:reply});
  if(history.length>24)history=history.slice(-24);
  if(sources.length){
   var src=document.createElement("div");src.className="src";
   var h=document.createElement("b");h.textContent="Sources";src.appendChild(h);
   sources.forEach(function(s){
    if(!/^https:\\/\\//.test(s.url||""))return;
    var a=document.createElement("a");a.href=s.url;a.target="_blank";a.rel="noopener";
    a.textContent=s.title||s.url;src.appendChild(a);
   });
   thinking.appendChild(src);
  }
  addActions(thinking,reply);
  setStatus(data.used&&data.limit?"Free chat today: "+data.used+" / "+data.limit:"");
 }catch(e){
  thinking.lastChild.textContent="Sorry — "+e.message;
 }finally{busy=false;$("send").disabled=false;scrollDown();inputEl.focus()}
}
try{var savedModel=localStorage.getItem("zenvyra_model");
 if(savedModel&&$("modelSelect").querySelector('option[value="'+savedModel+'"]'))$("modelSelect").value=savedModel;}catch(e){}
$("modelSelect").onchange=function(){try{localStorage.setItem("zenvyra_model",this.value)}catch(e){}};
$("send").onclick=function(){sendChat(inputEl.value)};
inputEl.addEventListener("keydown",function(e){
 if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();sendChat(inputEl.value)}
});
document.querySelectorAll("#modes .btn").forEach(function(b){
 b.onclick=function(){
  document.querySelectorAll("#modes .btn").forEach(function(x){x.classList.remove("active")});
  b.classList.add("active");mode=b.getAttribute("data-mode");
  if(mode==="research")$("searchToggle").checked=true;
  inputEl.placeholder=mode==="code"?"Describe the code you need…":mode==="task"?"What task should I plan?":mode==="research"?"What should I research deeply?":"Message Zenvyra AI…";
  inputEl.focus();
 };
});
document.querySelectorAll(".chip").forEach(function(c){
 c.onclick=function(){sendChat(c.getAttribute("data-prompt"))};
});
$("photoBtn").onclick=async function(){
 var prompt=$("photoPrompt").value.trim();
 if(!prompt){$("photoPrompt").focus();setStatus("Describe the photo first.");return}
 var size=$("photoAspect").value;
 var aspect=size==="1344x768"?"16:9":(size==="1024x1024"?"1:1":"9:16");
 var full=prompt+", professional photography, ultra detailed, realistic anatomy, correct hands and fingers, natural colors, high resolution. NOT cartoon, NOT anime, NOT illustration, no text, no watermark.";
 addMsg("You","Create a photo: "+prompt);
 var box=addMsg("Zenvyra AI","Creating your photo\u2026 this can take up to a minute.");
 try{
  var data=await api("/photo",{body:{prompt:full,aspect:aspect}});
  var url=data.imageUrl||(data.imageBase64?"data:image/png;base64,"+data.imageBase64:"");
  if(!url)throw new Error("no image");
  var img=document.createElement("img");img.alt=prompt;img.loading="lazy";img.src=url;
  box.childNodes[1].textContent="Here is your photo.";box.appendChild(img);
  var a=document.createElement("a");a.href=url;a.target="_blank";a.rel="noopener";a.textContent="Open full photo";
  var wrap=document.createElement("div");wrap.className="src";wrap.appendChild(a);box.appendChild(wrap);
 }catch(e){box.childNodes[1].textContent="The free photo service is busy. Please wait about a minute and tap Generate Photo again.";}
 scrollDown();
};
$("videoBtn").onclick=async function(){
 var prompt=$("videoPrompt").value.trim();
 if(!prompt){$("videoPrompt").focus();setStatus("Describe the video scene first.");return}
 var btn=$("videoBtn");btn.disabled=true;
 addMsg("You","Create a video: "+prompt);
 var box=addMsg("Zenvyra AI","Starting your video…");
 try{
  var data=await api("/video",{body:{prompt:prompt,aspect:$("videoAspect").value,duration:Number($("videoDuration").value)}});
  box.childNodes[1].textContent="Video started. Generating… please keep this tab open.";
  var id=data.videoId,deadline=Date.now()+6*60*1000,done=false;
  while(!done&&Date.now()<deadline){
   await new Promise(function(r){setTimeout(r,8000)});
   var st=await api("/video/status?id="+encodeURIComponent(id),{method:"GET"});
   if(st.status==="completed"&&st.videoUrl){
    box.childNodes[1].textContent="Your video is ready.";
    var v=document.createElement("video");v.controls=true;v.playsInline=true;v.src=st.videoUrl;box.appendChild(v);
    var a=document.createElement("a");a.href=st.videoUrl;a.target="_blank";a.rel="noopener";a.textContent="Open / download video";
    var wrap=document.createElement("div");wrap.className="src";wrap.appendChild(a);box.appendChild(wrap);
    done=true;
   }else if(st.status==="failed"){
    box.childNodes[1].textContent="Video generation failed"+(st.detail?": "+st.detail:"")+". Please try a different scene.";
    done=true;
   }else{
    box.childNodes[1].textContent="Generating your video…"+(typeof st.progress==="number"?" "+st.progress+"%":"")+" Please wait.";
   }
   scrollDown();
  }
  if(!done)box.childNodes[1].textContent="Your video is taking longer than usual. Please try again in a few minutes.";
 }catch(e){box.childNodes[1].textContent="Sorry — "+e.message}
 finally{btn.disabled=false;scrollDown()}
};
function speakFree(text){
 text=String(text||"").trim();
 if(!text){$("voiceStatus").textContent="Type text first, or chat to get a reply.";return}
 if(!("speechSynthesis" in window)){$("voiceStatus").textContent="Free voice is not supported in this browser. Try Premium Voice.";return}
 speechSynthesis.cancel();
 var u=new SpeechSynthesisUtterance(text.slice(0,900));
 u.lang=/[\\u0900-\\u097F]/.test(text)?"hi-IN":"en-IN";u.rate=0.98;
 speechSynthesis.speak(u);
 $("voiceStatus").textContent="Speaking with free device voice…";
}
$("voiceBtn").onclick=function(){speakFree($("voiceText").value.trim()||lastReply)};
$("premiumVoiceBtn").onclick=async function(){
 var text=($("voiceText").value.trim()||lastReply).trim();
 if(!text){$("voiceStatus").textContent="Type text first, or chat to get a reply.";return}
 var btn=$("premiumVoiceBtn");btn.disabled=true;
 $("voiceStatus").textContent="Creating premium voice…";
 try{
  var data=await api("/voice",{body:{text:text.slice(0,500)}});
  var audio=new Audio("data:"+(data.mime||"audio/mpeg")+";base64,"+data.audioBase64);
  await audio.play();
  $("voiceStatus").textContent="Playing premium voice."+(data.used&&data.limit?" Today: "+data.used+" / "+data.limit:"");
 }catch(e){
  $("voiceStatus").textContent="Premium voice: "+e.message+" Playing free voice instead.";
  speakFree(text);
 }finally{btn.disabled=false}
};
async function loadHealth(){
 var panel=$("healthPanel");
 try{
  var res=await fetch("/health");var h=await res.json();
  if(!res.ok||!h.ok)throw new Error("health check failed");
  $("netDot").className="dot ok";$("netText").textContent="Online";
  var rows=[["Status","Online"],["Chat AI",h.gemini==="configured"?"Ready":"Workers AI"],
   ["Web Search",h.search],["Premium Voice",h.voice],["AI Video",h.video],
   ["Guest Session",h.guestAuth],["Storage",h.storage],
   ["Trial",h.trialDays+" days free"],["Pro Price","₹"+h.priceInrPerMonth+" / month"]];
  panel.textContent="";
  rows.forEach(function(r){
   var d=document.createElement("div");
   var s=document.createElement("span");s.textContent=r[0];
   var b=document.createElement("b");b.textContent=String(r[1]||"—");
   d.appendChild(s);d.appendChild(b);panel.appendChild(d);
  });
 }catch(e){
  $("netDot").className="dot bad";$("netText").textContent="Offline";
  panel.textContent="";
  var d=document.createElement("div");var s=document.createElement("span");s.textContent="Status";
  var b=document.createElement("b");b.textContent="Could not reach server";
  d.appendChild(s);d.appendChild(b);panel.appendChild(d);
 }
}
$("healthBtn").onclick=loadHealth;
addMsg("Zenvyra AI","Hello! I am Zenvyra AI. Ask me anything, or pick Code, Task or Research mode. Photo, video and voice tools are on this page too.");
loadHealth();
guestToken(false).catch(function(){});
</script>
</body>
</html>`;
}
function webAppResponse() {
  return new Response(webAppHtml(), { status: 200, headers: {
    "Content-Type": "text/html; charset=utf-8",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    // Inline page + same-origin API + Pollinations photos + generated
    // video/audio playback. No other external assets are loaded.
    "Content-Security-Policy":
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
      "connect-src 'self'; img-src 'self' https: data:; " +
      "media-src 'self' https: data: blob:; base-uri 'none'; form-action 'none'; " +
      "frame-ancestors 'none'",
    "Cache-Control": "no-cache",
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


  // Public web version (phone/tablet/laptop/computer): no sign-in needed
  // to load; the page mints its own guest token for API calls.
  if (method === "GET" && (path === "/" || path === "/app")) {
    return webAppResponse();
  }

  // Public policy pages: no sign-in needed.
  if (method === "GET" && (path === "/privacy" || path === "/terms" ||
      path === "/refund" || path === "/acceptable-use" || path === "/policies")) {
    const key = path === "/policies" ? "privacy"
      : path === "/acceptable-use" ? "acceptable" : path.slice(1);
    return policyResponse(POLICY_PAGES[key]);
  }

  // Public: guest token issuance. Identity = deviceId; see header note.
  if (path === "/auth/guest" && method === "POST") {
    if (!env || !env.AUTH_SECRET) {
      return fail(503, "auth_not_configured",
        "Guest sign-in is not set up on the server yet. Please try again later.");
    }
    const rl = await rateLimit(store, request, "guest");
    if (!rl.allowed) {
      return json(429, { ok: false, error: "rate_limited",
        message: "Too many requests. Please try again later.", limit: rl.limit });
    }
    const { body, error } = await readBody(request);
    if (error) return fail(400, error, "Request body must be valid JSON.");
    const deviceId = body.deviceId || body.device_id || null;
    if (!validGuestDeviceId(deviceId)) {
      return fail(400, "invalid_device_id",
        "Send { deviceId: \"<random device id, 8-128 chars, letters/digits/._->\" }.");
    }
    const issued = await issueGuestToken(env, deviceId, store, request);
    return json(200, {
      ok: true,
      token: issued.token,
      tokenType: "Bearer",
      typ: "guest",
      identity: deviceId,
      expiresAt: new Date(issued.expiresAt * 1000).toISOString(),
    });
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
      : path.startsWith("/admin/") ? "admin" : null;
    await touchUser(store, auth);
    // Usage outcome (ok/failed) is recorded in the fetch wrapper once the
    // final status is known, so Admin distinguishes success from failure.
    if (bucket) {
      const rl = await rateLimit(store, request, bucket);
      if (!rl.allowed) {
        return json(429, { ok: false, error: "rate_limited",
          message: "Too many requests from this network. Please try again later.",
          limit: rl.limit });
      }
    }
  }

  if (path === "/health" && method === "GET") {
    return json(200, {
      ok: true,
      service: "zenvyra-server",
      version: 2,
      storage: store.mode,
      ai: env && env.AI && typeof env.AI.run === "function" ? "bound" : "missing",
      gemini: env && env.GEMINI_API_KEY ? "configured" : "missing",
      search: env && env.TAVILY_API_KEY ? "configured" : "missing",
      voice: env && env.ELEVENLABS_API_KEY ? "configured" : "missing",
      video: env && env.AGNES_API_KEY ? "configured" : "missing",
      videoModel: "agnes-video-2.5-flash",
      photo: env && env.AGNES_API_KEY ? "configured" : "missing",
      photoModel: "agnes-image-2.0-flash",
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
      auth: "google+firebase+guest",
      guestAuth: env && env.AUTH_SECRET ? "configured" : "missing",
      activationV2: env && env.ACTIVATION_SALT ? "configured" : "missing",
      trialDays: TRIAL_DAYS,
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
    return json(200, { ok: true, user, tasks });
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
    return json(200, { ok: true, user, notes });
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
    const sysMsg = messages.find((m) => m.role === "system");
    if (sysMsg) {
      if (!builderMode && !sysMsg.content.includes("NEVER explain, translate")) {
        sysMsg.content += "\n" + CHAT_GUARD;
      }
    } else {
      const lang = typeof body.language === "string" ? body.language.slice(0, 40) : "";
      messages.unshift({
        role: "system",
        content:
          "You are Zenvyra AI, a friendly assistant inside the Zenvyra.ai app. " +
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
  // agnes-image-2.0-flash — official docs: all resolution tiers free).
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
    if (!env || !env.AGNES_API_KEY) {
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
    let data;
    try {
      const res = await fetchWithTimeout("https://apihub.agnes-ai.com/v1/images/generations", {
        method: "POST",
        headers: { "Content-Type": "application/json",
          Authorization: "Bearer " + cleanSecret(env.AGNES_API_KEY) },
        body: JSON.stringify({ model: "agnes-image-2.0-flash", prompt, size,
          extra_body: { response_format: "url" } }),
      }, timeoutMs(env, "AGNES_IMAGE_TIMEOUT_MS", 90000), "agnes-image");
      data = await withTimeout(res.json().catch(() => null), 15000, "agnes-image");
      if (!res.ok) throw providerError("agnes-image", res.status, data, env.AGNES_API_KEY);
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
      model: "agnes-image-2.0-flash", size, used: used + 1, limit });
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
    if (!env || (!env.AGNES_API_KEY && !env.SILICONFLOW_API_KEY)) {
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
    let data;
    try {
      // Host/auth per official docs: apihub.agnes-ai.com (international;
      // api.agnes-ai.com is NOT the API host) + Authorization: Bearer key.
      const res = await fetchWithTimeout("https://apihub.agnes-ai.com/v1/videos", {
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
    } catch (e) {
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
    const cfg = await store.get("config:version");
    if (cfg && typeof cfg === "object") {
      return json(200, {
        ok: true,
        latest: String(cfg.latest || "1.6.3"),
        versionCode: Number(cfg.versionCode) || 19,
        url: String(cfg.url || ""),
        notes: String(cfg.notes || ""),
        force: cfg.force === true,
      });
    }
    return json(200, { ok: true, latest: "1.6.3", versionCode: 19, url: "", notes: "", force: false });
  }

  if (path.startsWith("/admin/")) {
    if (!auth || !auth.isOwner) {
      return fail(403, "owner_only", "Admin dashboard is available to the verified owner account only.");
    }
    if (path === "/admin/stats" && method === "GET") {
      const users = (await store.get("admin:users")) || {};
      const banned = (await store.get("admin:banned")) || {};
      const revenue = (await store.get("admin:revenue")) || [];
      const acts = (await store.get("admin:activations")) || [];
      const day = new Date().toISOString().slice(0, 10);
      const usageToday = (await store.get("admin:usage:" + day)) || {};
      const now = Date.now();
      const identities = Object.keys(users);
      const recent = identities
        .sort((a, b) => (users[b].lastSeen || 0) - (users[a].lastSeen || 0))
        .slice(0, 50);
      const recentUsers = [];
      for (const identity of recent) {
        const trial = await store.get("trial:" + identity);
        const act = acts.find((a) => a.identity === identity);
        recentUsers.push({
          identity, typ: users[identity].typ,
          firstSeen: new Date(users[identity].firstSeen).toISOString(),
          lastSeen: new Date(users[identity].lastSeen).toISOString(),
          banned: !!banned[identity],
          trialEndsAt: trial ? new Date(trial.startedAt + TRIAL_DAYS * 86400000).toISOString() : null,
          proExpiry: act ? act.expiry : null,
        });
      }
      return json(200, { ok: true,
        users: { total: identities.length,
          guests: identities.filter((i) => users[i].typ === "guest").length,
          google: identities.filter((i) => users[i].typ === "google").length,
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
      const days = Number.isInteger(body.days) ? body.days : 30;
      if (days < 1 || days > 3650) return fail(400, "invalid_days", "days must be 1-3650.");
      const expiryDate = new Date(Date.now() + days * 86400000);
      const expiry = expiryDate.toISOString().slice(0, 10).replace(/-/g, "");
      const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
      const rand = new Uint8Array(6); crypto.getRandomValues(rand);
      const serial = [...rand].map((b) => alphabet[b % 36]).join("");
      const check = await activationV2Check(env, serial, expiry);
      return json(201, { ok: true, code: "ZENVYRA-" + serial + "-" + expiry + "-" + check,
        serial, days, expiry: expiryDate.toISOString() });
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
      return json(200, { ok: true, identity, banned: !!banned[identity] });
    }
  }

  return fail(404, "not_found", "Unknown route: " + method + " " + path);
}

export default {
  async fetch(request, env) {
    try {
      const response = await handle(request, env || {});
      try {
        const path = new URL(request.url).pathname.replace(/\/+$/, "") || "/";
        const bucket = path === "/chat" ? "chat" : path === "/search" ? "search"
          : path === "/voice" ? "voice" : path === "/video" ? "video"
          : path === "/photo" || path === "/vision" ? "photo" : null;
        if (bucket && request.method.toUpperCase() === "POST") {
          await bumpUsage(storage(env || {}), bucket,
            response.status < 400 ? "ok" : "failed");
        }
      } catch (e) { console.error("usage outcome failed:", e && e.message); }
      return response;
    } catch (err) {
      // Never leak stack traces to the client.
      console.error("zenvyra-server error:", err && err.message);
      return failResponse(500, "server_error", "Something went wrong on the server.", request);
    }
  },
};
