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
 * GET /version, GET /auth/config, GET /auth/facebook/start|callback,
 * GET /robots.txt + /sitemap.xml (SEO) and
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
            fallback: "agnes -> openrouter free (OPENROUTER_API_KEY) -> workers-ai 70B -> 8B (AI binding)",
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
 * model names stay server-side. Every entry is free: Gemini free key, Agnes
 * Flash $0 on AGNES_API_KEY, OpenRouter `:free` models / free router on
 * OPENROUTER_API_KEY (shared free quota: ~20 req/min, ~50 req/day for the
 * whole app until credits are bought — never buy without owner approval),
 * or the Cloudflare Workers AI free Neuron allowance via the AI binding.
 * OpenRouter's free lineup rotates, so specific `:free` entries fall back
 * to the `openrouter/free` router inside the same request. Availability is
 * reported in /health from the actual secret/binding presence. */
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
  { id: "openrouter-free", name: "OpenRouter Free", tag: "Smart",
    desc: "Auto-picks a free OpenRouter model for your question.",
    provider: "openrouter", upstream: "openrouter/free", timeoutMs: 15000 },
  { id: "nemotron-3-ultra-free", name: "Nemotron 3 Ultra (Free)", tag: "Reasoning",
    desc: "NVIDIA giant free model for hard reasoning.",
    provider: "openrouter", upstream: "nvidia/nemotron-3-ultra-550b-a55b:free", timeoutMs: 15000 },
  { id: "nemotron-3.5-lightning-free", name: "Nemotron 3.5 Lightning (Free)", tag: "Fast",
    desc: "Fast NVIDIA free model with very long context.",
    provider: "openrouter", upstream: "nvidia/nemotron-3.5-lightning:free", timeoutMs: 12000 },
  { id: "gemma-4-openrouter-free", name: "Gemma 4 (OpenRouter Free)", tag: "Balanced",
    desc: "Google Gemma 4 free route with long context.",
    provider: "openrouter", upstream: "google/gemma-4-26b-a4b-it:free", timeoutMs: 12000 },
  { id: "north-mini-code-free", name: "North Mini Code (Free)", tag: "Code",
    desc: "Cohere free coding model for programming help.",
    provider: "openrouter", upstream: "cohere/north-mini-code:free", timeoutMs: 12000 },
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
  if (model.provider === "openrouter") return !!(env && env.OPENROUTER_API_KEY);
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
async function callOpenRouterChat(env, messages, deadlineAt, model, timeoutCap, maxTokens) {
  const cap = timeoutCap || 12000;
  const remaining = deadlineAt ? deadlineAt - Date.now() : cap;
  if (remaining <= 0) throw new Error("openrouter timeout after " + cap + "ms");
  const ms = Math.min(timeoutMs(env, "OPENROUTER_TIMEOUT_MS", cap), remaining);
  // Only :free models / the free router may ever be sent — a paid upstream
  // here would spend the owner's balance, so refuse anything else.
  if (model !== "openrouter/free" && !String(model).endsWith(":free")) {
    throw new Error("openrouter paid model refused");
  }
  const body = {
    model, messages, max_tokens: maxTokens || MAX_CHAT_TOKENS, temperature: 0.7,
  };
  // Free lineup rotates: if this :free model retired, OpenRouter itself
  // retries on the free router within the same request/quota.
  if (model !== "openrouter/free") body.models = [model, "openrouter/free"];
  const res = await fetchWithTimeout(
    "https://openrouter.ai/api/v1/chat/completions",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": "Bearer " + cleanSecret(env.OPENROUTER_API_KEY),
        "HTTP-Referer": "https://zenvyra-server.zenvyra.workers.dev/",
        "X-Title": "Zenvyra.ai",
      },
      body: JSON.stringify(body),
    },
    ms, "openrouter"
  );
  if (!res.ok) throw await providerHttpError("openrouter", res, env.OPENROUTER_API_KEY, ms);
  const data = await withTimeout(res.json(), ms, "openrouter");
  const choice = data && Array.isArray(data.choices) ? data.choices[0] : null;
  let text = choice && choice.message && typeof choice.message.content === "string"
    ? choice.message.content.trim() : "";
  text = text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  if (!text) throw new Error("openrouter empty reply");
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
  if (entry.provider === "openrouter") {
    return callOpenRouterChat(env, messages, deadlineAt, entry.upstream, entry.timeoutMs, maxTokens);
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
/* SEO (27 Dec 2026): canonical origin for meta/sitemap. Update here +
   server/embed-web.mjs together if a custom domain is added. */
const SITE_ORIGIN = "https://zenvyra-server.zenvyra.workers.dev";
const SEO_PAGES = [
  { path: "/", changefreq: "weekly", priority: "1.0" },
  { path: "/privacy", changefreq: "monthly", priority: "0.5" },
  { path: "/terms", changefreq: "monthly", priority: "0.5" },
  { path: "/refund", changefreq: "monthly", priority: "0.4" },
  { path: "/acceptable-use", changefreq: "monthly", priority: "0.4" },
];
function robotsTxt(origin) {
  return "User-agent: *\n" +
    "Allow: /\n" +
    "Disallow: /app\n" +
    "Disallow: /admin/\n" +
    "Disallow: /auth/\n" +
    "Disallow: /chat\nDisallow: /search\nDisallow: /voice\n" +
    "Disallow: /photo\nDisallow: /vision\nDisallow: /video\n" +
    "Disallow: /credits\nDisallow: /tasks\nDisallow: /memory\n" +
    "Disallow: /referral\nDisallow: /activation/\nDisallow: /trial/\n" +
    "Disallow: /health\nDisallow: /version\n" +
    "\nSitemap: " + origin + "/sitemap.xml\n";
}
function sitemapXml(origin) {
  const urls = SEO_PAGES.map((p) =>
    "  <url><loc>" + origin + p.path + "</loc>" +
    "<changefreq>" + p.changefreq + "</changefreq>" +
    "<priority>" + p.priority + "</priority></url>").join("\n");
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n' +
    urls + "\n</urlset>\n";
}
function policyHtml(page, key) {
  const nav = Object.keys(POLICY_PAGES).map((k) =>
    '<a href="/' + (k === "acceptable" ? "acceptable-use" : k) + '">' + POLICY_PAGES[k].title + "</a>").join(" · ");
  const slug = key === "acceptable" ? "acceptable-use" : (key || "privacy");
  const desc = page.title + " for Zenvyra.ai, the all-in-one AI app " +
    "(chat, image, video, voice, coding) produced by Akshan Sidd. " +
    "7 days free, then ₹99/month or ₹899/year.";
  return "<!doctype html><html lang=\"en\"><head><meta charset=\"utf-8\">" +
    "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
    "<title>" + page.title + " — Zenvyra.ai</title>" +
    '<meta name="description" content="' + desc + '">' +
    '<meta name="robots" content="index,follow">' +
    '<link rel="canonical" href="' + SITE_ORIGIN + "/" + slug + '">' +
    '<meta property="og:type" content="website">' +
    '<meta property="og:site_name" content="Zenvyra.ai">' +
    '<meta property="og:title" content="' + page.title + ' — Zenvyra.ai">' +
    '<meta property="og:description" content="' + desc + '">' +
    '<meta property="og:url" content="' + SITE_ORIGIN + "/" + slug + '">' +
    '<meta property="og:image" content="' + SITE_ORIGIN + '/logo-full.webp">' +
    '<link rel="icon" type="image/webp" href="/logo-mark.webp">' +
    "<style>body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;margin:0;background:#0b1020;color:#e8ecf6;line-height:1.65}" +
    "main{max-width:760px;margin:0 auto;padding:28px 20px 48px}h1{font-size:28px;margin:6px 0 4px}h3{margin:26px 0 6px;font-size:17px}" +
    "p{margin:8px 0;color:#c9d2e6}a{color:#f5c542;text-decoration:none}.brand{font-weight:800;letter-spacing:.4px}" +
    ".nav{margin:14px 0 20px;font-size:14px}footer{margin-top:36px;font-size:13px;color:#8b96b5}</style></head><body><main>" +
    '<div class="brand">ZENVYRA.AI</div><h1>' + page.title + "</h1>" +
    '<div class="nav">' + nav + "</div>" + page.body +
    "<footer>Questions: open Help &amp; Support inside the Zenvyra AI app (WhatsApp support).</footer>" +
    "</main></body></html>";
}
function policyResponse(page, key) {
  return new Response(policyHtml(page, key), { status: 200, headers: {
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
   Source: assets/index.html (525375 bytes web build, gzip 156493)
   + server/web-shim.js. Re-run: node server/embed-web.mjs */
const WEB_APP_GZIP_B64 =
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
async function webAppResponse(request, env) {
  let html = await webAppHtml();
  /* Google Search Console HTML-tag verification without a rebuild:
     set the GOOGLE_SITE_VERIFICATION secret/var in Cloudflare to the
     content value Google gives, and the meta tag appears on "/".
     (The DNS / HTML-file methods work too; see report.) */
  const gsv = env && typeof env.GOOGLE_SITE_VERIFICATION === "string"
    ? env.GOOGLE_SITE_VERIFICATION.trim() : "";
  if (gsv && /^[A-Za-z0-9_-]+$/.test(gsv)) {
    html = html.replace("</head>",
      '<meta name="google-site-verification" content="' + gsv + '">\n</head>');
  }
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
    return webAppResponse(request, env);
  }
  // SEO: robots + sitemap (public, cacheable). Origin follows the
  // request host so a future custom domain works without code change.
  if (method === "GET" && path === "/robots.txt") {
    return new Response(robotsTxt(url.origin), { status: 200, headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=3600",
    }});
  }
  if (method === "GET" && path === "/sitemap.xml") {
    return new Response(sitemapXml(url.origin), { status: 200, headers: {
      "Content-Type": "application/xml; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
      "Cache-Control": "public, max-age=3600",
    }});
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
    return policyResponse(POLICY_PAGES[key], key);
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
      openrouter: env && env.OPENROUTER_API_KEY ? "configured" : "missing",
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
      "openrouter-free", "llama-3.3-70b", "llama-4-scout"];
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
