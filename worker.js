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
   Source: assets/index.html (526223 bytes web build, gzip 156786)
   + server/web-shim.js. Re-run: node server/embed-web.mjs */
const WEB_APP_GZIP_B64 =
  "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" +
  "Mzf9EAgA";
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
