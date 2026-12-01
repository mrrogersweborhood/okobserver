// 🟢 worker.js
// OkObserver Cloudflare Worker — FULL REPLACEMENT (v2025-12-13a)
// (Filename is illustrative; paste into your Cloudflare Worker editor as the whole script.)
// 🟢 worker.js

/**
 * OkObserver Cloudflare Worker — FULL REPLACEMENT (v2025-12-13a)
 * - Proxies WordPress REST JSON from ORIGIN (see the ORIGIN setting below)
 * - Adds /auth/login + /auth/logout for JWT cookie sessions
 * - Injects Authorization: Bearer <jwt> to upstream when cookie present
 * - Never caches authenticated requests
 * - CORS for GitHub Pages (credentials supported for your GH origin)
 * - /status health endpoint
 * - Friendly / root text for Cloudflare preview
 */

// WHICH WEBSITE THE APP READS (the ONE place to change it):
//   TESTING (app not public yet): the new staging site.
//   Live since the app update of 2026-11-26.
const ORIGIN = "https://okobserver.org";
// Public pass-through: WordPress REST reads only. The /content/* helpers are routed before this list is checked.
// Anything else sent to the site could answer "not found" or "wrong password", and the site blocks this server's
// one address for good after 5 of those in 5 minutes, which would stop the app for every reader.
const API_ALLOW = ["/wp-json/"];
// The only reads the app makes through the pass-through. Anything else is refused here and never reaches the site.
// A new kind of read in the app must be added to these two lists (test_passthrough.mjs).
const PASSTHROUGH_PATH_RE = /^\/wp-json\/wp\/v2\/(?:(?:posts|pages)(?:\/\d+)?|categories|tags|comments)\/?$/;
// Settings that are passed on. Any other setting is left off (context=edit, status=draft, _method, rest_route...).
const PASSTHROUGH_PARAMS = new Set([
  "_embed", "_fields", "page", "per_page", "search", "slug", "orderby", "order", "before", "after",
  "categories", "categories_exclude", "tags", "exclude", "parent", "post", "nocache"
]);
const FAIL_WINDOW = 300;      // seconds, the site's own window
const FAIL_MAX = 3;           // stop sending after this many, safely under the site's 5
const UA = "Mozilla/5.0 (compatible; OkObserverApp)";


const CACHE_TTL = 300;        // seconds
const NOCACHE_QS = "nocache"; // append ?nocache=1 to bypass edge caching

/* ---------------- AUTH HELPERS ---------------- */

const JWT_COOKIE_NAME = "okobserver_jwt";
const JWT_MAX_AGE = 60 * 60 * 8; // 8 hours
const WP_JWT_ENDPOINT = `${ORIGIN}/wp-json/jwt-auth/v1/token`; // JWT Authentication for WP REST API

async function handleLogin(request, env) {
  try {
    // Rate limit sign-in attempts per visitor address (binding LOGIN_LIMITER in wrangler.toml).
    // Fails open: if the binding is missing or errors, sign-in still works (Turnstile is still enforced).
    try {
      if (env && env.LOGIN_LIMITER) {
        const rlKey = request.headers.get("CF-Connecting-IP") || "unknown";
        const rl = await env.LOGIN_LIMITER.limit({ key: rlKey });
        if (rl && rl.success === false) {
          return json(
            429,
            { success: false, message: "Too many sign-in attempts. Please wait a minute and try again." },
            { "cache-control": "no-store", "pragma": "no-cache", "expires": "0", "retry-after": "60" },
            request
          );
        }
      }
    } catch (_) { /* never block sign-in because the limiter failed */ }

    let body = null;

    try {
      body = await request.json();
    } catch (_) {
      return json(
        400,
        { success: false, message: "Invalid JSON body." },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    const rawUsername = body && typeof body.username === "string" ? body.username : "";
    const rawPassword = body && typeof body.password === "string" ? body.password : "";

    const username = rawUsername.trim();
    const password = rawPassword;

    // Cloudflare Turnstile (same check the website login uses). Enforced only once the TURNSTILE_SECRET
    // secret is set on this Worker, so the app and Worker can be deployed in either order.
    const tsSecret = env && env.TURNSTILE_SECRET ? String(env.TURNSTILE_SECRET).trim() : "";
    if (tsSecret) {
      const noStore = { "cache-control": "no-store", "pragma": "no-cache", "expires": "0" };
      const tsToken = body && typeof body.turnstile === "string" ? body.turnstile : "";
      if (!tsToken) {
        return json(400, { success: false, message: "Please complete the verification check." }, noStore, request);
      }
      let tsOk = false;
      try {
        const form = new URLSearchParams({ secret: tsSecret, response: tsToken });
        const ip = request.headers.get("CF-Connecting-IP");
        if (ip) form.set("remoteip", ip);
        const vr = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
        const vj = await vr.json().catch(() => null);
        tsOk = !!(vj && vj.success);
      } catch (_) {
        return json(503, { success: false, message: "Verification service unavailable. Please try again." }, noStore, request);
      }
      if (!tsOk) {
        return json(403, { success: false, message: "Verification failed. Please try again." }, noStore, request);
      }
    }

    if (!username || !password) {
      return json(
        400,
        { success: false, message: "Username and password required." },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    if ((await recentFailures("login")) >= FAIL_MAX) {
      return json(
        429,
        { success: false, message: "Sign-in is paused for a few minutes after several failed attempts. Please try again shortly." },
        { "cache-control": "no-store", "pragma": "no-cache", "expires": "0", "retry-after": String(FAIL_WINDOW) },
        request
      );
    }

    const wpResp = await fetch(WP_JWT_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        // an unnamed request is challenged by Cloudflare Bot Fight Mode and never reaches the site
        "User-Agent": UA
      },
      body: new URLSearchParams({ username, password }).toString()
    });

    const rawText = await wpResp.text();
    let data = null;

    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch (_) {
      data = null;
    }

    // Plugin returns { token, user_email, user_nicename, user_display_name }
    if (!wpResp.ok || !data?.token) {
      const isUpstreamServerError = wpResp.status >= 500;

      if (!isUpstreamServerError) {
        await noteFailure("login");
        await new Promise((resolve) => setTimeout(resolve, 800));
      }

      return json(
        isUpstreamServerError ? 502 : 401,
        {
          success: false,
          message: isUpstreamServerError
            ? "Authentication service unavailable."
            : ((data && data.message) ? data.message : "Invalid credentials.")
        },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    const token = data.token;

    const user = {
      id: data?.data?.user?.id || null, // sometimes present, sometimes not
      name: data.user_display_name || data.user_nicename || username,
      email: data.user_email || null
    };

    const headers = new Headers(corsHeaders(request));
    headers.append("Set-Cookie", makeJwtCookie(token, JWT_MAX_AGE));
    headers.set("Content-Type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    headers.set("pragma", "no-cache");
    headers.set("expires", "0");

    return new Response(JSON.stringify({ success: true, user, token }), {
      status: 200,
      headers
    });
  } catch (err) {
    console.error("[Auth] Login failed:", err?.message || err);
    return json(
      500,
      {
        error: "Login failed",
        detail: String(err?.message || err || ""),
        path: new URL(request.url).pathname
      },
      {
        "cache-control": "no-store",
        "pragma": "no-cache",
        "expires": "0"
      },
      request
    );
  }
}

async function handleLogout(request) {
  const headers = new Headers(corsHeaders(request));
  headers.append("Set-Cookie", expireJwtCookie());
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("pragma", "no-cache");
  headers.set("expires", "0");

  return new Response(JSON.stringify({ success: true }), {
    status: 200,
    headers
  });
}
function makeJwtCookie(token, maxAge) {
  return [
    `${JWT_COOKIE_NAME}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=None",
    "Partitioned",
    `Max-Age=${maxAge}`
  ].join("; ");
}

function expireJwtCookie() {
  return [
    `${JWT_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=None",
    "Partitioned",
    "Max-Age=0"
  ].join("; ");
}

// Token from the app's explicit Authorization header (works when the browser blocks cross-site cookies), else the cookie.
function getJwtFromRequest(request) {
  const ah = request.headers.get("Authorization") || "";
  if (ah.toLowerCase().startsWith("bearer ")) {
    const t = ah.slice(7).trim();
    if (t) return t;
  }
  return getJwtFromCookie(request);
}

function getJwtFromCookie(request) {
  const cookie = request.headers.get("Cookie") || "";
  const parts = cookie.split(";").map((c) => c.trim());
  for (const p of parts) {
    if (p.startsWith(`${JWT_COOKIE_NAME}=`)) {
      return decodeURIComponent(p.slice(JWT_COOKIE_NAME.length + 1));
    }
  }
  return null;
}

/* ---------------- MAIN FETCH HANDLER ---------------- */

async function fetchUpstreamWithOptionalAuth(upstream, init, hadAuth) {
  const resp = await fetch(upstream, init);

  // If a bad/expired JWT breaks public reads (the site answers 401 or 403), retry once without Authorization.
  const method = String(init && init.method ? init.method : "GET").toUpperCase();
  const isSafeRead = method === "GET" || method === "HEAD";

  if (hadAuth && isSafeRead && (resp.status === 401 || resp.status === 403)) {
    const retryHeaders = new Headers(init.headers);
    retryHeaders.delete("Authorization");
    const retryInit = { ...init, headers: retryHeaders };
    return fetch(upstream, retryInit);
  }

  return resp;
}

/* ---------------- PEOPLE ONLY (Cloudflare Turnstile) ----------------
   The app earns a short pass by passing Turnstile (POST /human) and sends it with every content request.
   HUMAN_CHECK in wrangler.toml: "off", "watch" (note requests without a pass, still answer them) or "on".
   Needs the TURNSTILE_SECRET secret; without it the check stays off so the app keeps working. */
const HUMAN_PASS_SECONDS = 12 * 60 * 60;
const turnstileSecret = (env) => (env && env.TURNSTILE_SECRET ? String(env.TURNSTILE_SECRET).trim() : "");
function humanMode(env) {
  const m = String((env && env.HUMAN_CHECK) || "").trim().toLowerCase();
  return (m === "on" || m === "watch") && turnstileSecret(env) ? m : "off";
}
const humanKey = (env) => crypto.subtle.importKey("raw", new TextEncoder().encode("oo-human-pass-v1|" + turnstileSecret(env)),
  { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
// a pass works until it runs out, and only with the same browser name it was given to
const humanText = (until, request) => new TextEncoder().encode(until + "|" + (request.headers.get("User-Agent") || ""));

async function hasHumanPass(request, env, pass) {
  const m = /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(pass || "");
  if (!m || Number(m[1]) < Date.now() / 1000) return false;
  const sig = Uint8Array.from(atob(m[2].replace(/-/g, "+").replace(/_/g, "/") + "="), (c) => c.charCodeAt(0));
  return crypto.subtle.verify("HMAC", await humanKey(env), sig, humanText(m[1], request));
}

async function handleHuman(request, env) {
  const noStore = { "cache-control": "no-store" };
  const answer = (status, obj) => json(status, obj, noStore, request);
  if (!turnstileSecret(env)) return answer(503, { ok: false, message: "The check is not set up." });
  const ip = request.headers.get("CF-Connecting-IP") || "";
  try {
    // its own, roomier limit: many readers can share one address on a phone network
    if (env.HUMAN_LIMITER) {
      const rl = await env.HUMAN_LIMITER.limit({ key: ip || "unknown" });
      if (rl && rl.success === false) return answer(429, { ok: false, message: "Please wait a minute and try again." });
    }
  } catch (_) {}
  let token = "";
  try { token = String((await request.json()).turnstile || ""); } catch (_) {}
  if (!token || token.length > 2048) return answer(400, { ok: false, message: "Please complete the check." });
  let passed = false;
  try {
    const form = new URLSearchParams({ secret: turnstileSecret(env), response: token });
    if (ip) form.set("remoteip", ip);
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: form });
    const v = await r.json();
    passed = !!(v && v.success);
  } catch (_) {
    return answer(503, { ok: false, message: "The check is unavailable. Please try again." });
  }
  console.log(JSON.stringify({ oo_human: passed ? "passed" : "failed" }));
  if (!passed) return answer(403, { ok: false, message: "The check did not pass." });
  const expires = Math.floor(Date.now() / 1000) + HUMAN_PASS_SECONDS;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await humanKey(env), humanText(String(expires), request)));
  const b64 = btoa(String.fromCharCode(...sig)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return answer(200, { ok: true, pass: expires + "." + b64, expires });
}

// Content requests: check the pass, then take it off the address so caching and the website never see it.
async function humanGate(request, url, env) {
  const guarded = (request.method === "GET" || request.method === "HEAD") && /^\/(wp-json|content)\//.test(url.pathname);
  if (!guarded) return { request, url };
  const pass = url.searchParams.get("ooh");
  const mode = humanMode(env);
  if (mode !== "off" && !(await hasHumanPass(request, env, pass))) {
    if (mode === "on") {
      return { stop: json(403, { code: "oo_human_required", message: "Please open the Observer app to read this." }, { "cache-control": "no-store" }, request) };
    }
    console.log(JSON.stringify({ oo_human: "no pass", path: url.pathname }));
  }
  if (pass === null) return { request, url };
  const clean = new URL(url);
  clean.searchParams.delete("ooh");
  return { request: new Request(clean.toString(), request), url: clean };
}

export default {
  async fetch(request, env, ctx) {
    let url = new URL(request.url);

    if (url.pathname === "/human" && request.method === "POST") {
      return handleHuman(request, env);
    }
    const gate = await humanGate(request, url, env);
    if (gate.stop) return gate.stop;
    request = gate.request;
    url = gate.url;

    // Friendly root for Cloudflare Preview
    if (url.pathname === "/" && request.method === "GET") {
      return text(
        200,
        "OkObserver proxy is running. Try /status or /wp-json/wp/v2/posts?per_page=1",
        request,
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        }
      );
    }

/* ------------------ AUTH ROUTES (must come first) ------------------ */
if (url.pathname === "/auth/login" && request.method === "POST") {
  return handleLogin(request, env);
}
if (url.pathname === "/auth/logout" && request.method === "POST") {
  return handleLogout(request);
}

/* ------------------ AUTH STATUS (must come before API_ALLOW gate) ------------------ */
if (url.pathname === "/auth/status" && request.method === "GET") {
  const jwt = getJwtFromRequest(request);
  const hasToken = !!(jwt && jwt.trim());

  return json(
    200,
    {
      loggedIn: hasToken,
      hasToken
    },
    {
      "cache-control": "no-store",
      "pragma": "no-cache",
      "expires": "0"
    },
    request
  );
}
/* ------------------ AUTHOR POSTS (must come before API_ALLOW gate) ------------------ */
if (url.pathname === "/content/author-posts" && request.method === "GET") {
  return handleAuthorPosts(request, url, env);
}
/* ------------------ EVENTS (Observer's public Google Calendar; must come before API_ALLOW gate) ------------------ */
if (url.pathname === "/content/events" && request.method === "GET") {
  return handleEvents(request);
}
/* ------------------ TOPIC INDEX (the website's own Index list, shared with the app) ------------------ */
if (url.pathname === "/content/topic-index" && request.method === "GET") {
  return handleTopicIndex(request, env);
}
/* ------------------ ABOUT PAGE (the website's own designed About page, shared with the app) ------------------ */
if (url.pathname === "/content/about-page" && request.method === "GET") {
  return handleAboutPage(request, env);
}
/* ------------------ HELP PAGE (the website's own Help block, shared with the app) ------------------ */
if (url.pathname === "/content/help-page" && request.method === "GET") {
  return handleHelpPage(request);
}
/* ------------------ HOME EXTRAS (sponsor strip + Featured Columnists, read from the site's home page) ------------------ */
if (url.pathname === "/content/home-extras" && request.method === "GET") {
  return handleHomeExtras(request, env);
}
/* ------------------ GOOGLE REVIEWS (the ones the website shows under each story) ------------------ */
if (url.pathname === "/content/reviews" && request.method === "GET") {
  return handleReviews(request);
}
/* ------------------ AUTHOR ARCHIVES (app Archives screens; must come before API_ALLOW gate) ------------------ */
// WordPress/the host firewall block anonymous /users and ?author= requests, so these two read-only routes
// build author lists from ordinary public post lists instead (no login needed; summary fields only, no post body).
if (url.pathname === "/content/authors" && request.method === "GET") {
  return handleAuthorsList(request, env);
}
if (url.pathname === "/content/author-archive" && request.method === "GET") {
  return handleAuthorArchive(request, url, env);
}
// Finds an author by slug from the public author page (works for authors with no recent posts).
if (url.pathname === "/content/author-lookup" && request.method === "GET") {
  return handleAuthorLookup(request, url);
}
/* ------------------ FULL POST (must come before API_ALLOW gate) ------------------ */
if (url.pathname === "/content/full-post" && request.method === "GET") {
  return handleFullPost(request, url, env, ctx);
}

/* ---------------------- CORS Preflight ---------------------- */
if (request.method === "OPTIONS") {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}


    

    /* ------------------------- Health Check ------------------------- */
    if (url.pathname === "/status") {
      return json(
        200,
        {
          ok: true,
          now: new Date().toISOString(),
          upstream: ORIGIN,
          note: "Proxy is online; JSON passed through unmodified."
        },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    /* ---------- Allow only expected WP REST API routes ---------- */
    const allowed = API_ALLOW.some((p) => url.pathname.startsWith(p));
    if (!allowed) {
      return text(
        403,
        "Not allowed",
        request,
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        }
      );
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return text(405, "Not allowed", request, { "cache-control": "no-store" });
    }

    if (!PASSTHROUGH_PATH_RE.test(url.pathname)) {
      return text(403, "Not allowed", request, { "cache-control": "no-store" });
    }

    /* ----------------- Build upstream WordPress URL ----------------- */
    const upstream = new URL(`${ORIGIN}${url.pathname}`);
    for (const [name, value] of url.searchParams) {
      if (PASSTHROUGH_PARAMS.has(name)) upstream.searchParams.append(name, value);
    }

    /* ----------------- Prepare headers for upstream ----------------- */
    const fwdHeaders = new Headers(request.headers);
    // the method-override headers would make WordPress treat a read as a write
    ["origin", "referer", "cf-connecting-ip", "x-forwarded-for", "x-forwarded-proto",
      "x-http-method-override", "x-http-method", "x-method-override"]
      .forEach((h) => fwdHeaders.delete(h));
    fwdHeaders.delete("cookie"); // do NOT forward client cookies to WP; auth is via Authorization header only

    fwdHeaders.set("user-agent", "okobserver-proxy/1.3 (+workers)");

    /* ----------------------- JWT Injection ----------------------- */
// Prefer explicit Authorization header from the SPA (more reliable than cross-site cookies)
const clientAuth = request.headers.get("Authorization") || "";
let jwt = null;

if (clientAuth.toLowerCase().startsWith("bearer ")) {
  jwt = clientAuth.slice(7).trim();
} else {
  jwt = getJwtFromCookie(request);
}

const hadAuth = !!(jwt && jwt.trim());

if (hadAuth) {
  fwdHeaders.set("Authorization", `Bearer ${jwt.trim()}`);
} else {
  fwdHeaders.delete("Authorization");
}


    /* ---------------------- Cache Logic ---------------------- */
    const cacheable =
      !hadAuth &&
      (request.method === "GET" || request.method === "HEAD") &&
      !upstream.searchParams.has(NOCACHE_QS);

    const init = {
      method: request.method,
      headers: fwdHeaders,
      body:
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : request.body,
      ...(cacheable && {
        cf: {
          cacheEverything: true,
          cacheTtlByStatus: {
            "200-299": CACHE_TTL,
            "300-399": 60,
            "401": 0,
            "403": 0,
            "404": 0,
            "500-599": 0
          }
        }
      })
    };

    /* -------------------- Fetch WordPress -------------------- */
    let upstreamResp;
    try {
      upstreamResp = await fetchUpstreamWithOptionalAuth(upstream, init, hadAuth);
    } catch (err) {
      console.error("[Proxy] Upstream fetch failed:", err?.message || err);
      return jsonError(502, "Upstream fetch failed", err, request);
    }

    /* ------------------- Prepare Outgoing Headers ------------------- */
    const outHeaders = new Headers(upstreamResp.headers);
    Object.entries(corsHeaders(request)).forEach(([k, v]) => outHeaders.set(k, v));

    outHeaders.set(
      "access-control-allow-headers",
      request.headers.get("access-control-request-headers") ||
        "content-type, authorization, x-requested-with"
    );
    outHeaders.set("access-control-allow-methods", "GET,HEAD,POST,OPTIONS");
    outHeaders.set("access-control-max-age", "86400");

    // Allow embeds / oEmbed
    outHeaders.delete("content-security-policy");
    outHeaders.delete("x-frame-options");

    outHeaders.set("x-proxy-cache", cacheable ? "possible" : "bypass");

// IMPORTANT: never allow authenticated WP responses to be stored anywhere.
// This helps prevent the app Service Worker from caching/rehydrating the wrong JSON.
if (hadAuth) {
  outHeaders.set("cache-control", "no-store");
  outHeaders.set("pragma", "no-cache");
  outHeaders.set("expires", "0");

  // Merge Cookie into existing Vary header safely
  const vary = outHeaders.get("vary") || "";
  const parts = vary.split(",").map(v => v.trim()).filter(Boolean);
  if (!parts.some(v => v.toLowerCase() === "cookie")) {
    parts.push("Cookie");
  }
  outHeaders.set("vary", parts.join(", "));
} else if (upstreamResp.status >= 400) {
  outHeaders.set("cache-control", "no-store");
  outHeaders.set("pragma", "no-cache");
  outHeaders.set("expires", "0");
}
// Stream passthrough (JSON or otherwise)
return new Response(upstreamResp.body, {
  status: upstreamResp.status,
  headers: outHeaders
});

  }
};

/* ---------------- helpers ---------------- */
const NO_STORE = { "cache-control": "no-store", "pragma": "no-cache", "expires": "0" };

const PAGE_HEADERS = { "Accept": "text/html", "User-Agent": UA };
const DATA_HEADERS = { "Accept": "application/json", "User-Agent": UA };

// Recent failures, remembered for the site's 5-minute window (per Cloudflare location).
const failKey = (kind) => new Request("https://oo-cache.invalid/fail-" + kind);
async function failureTimes(kind) {
  try {
    const hit = await caches.default.match(failKey(kind));
    const list = hit ? await hit.json() : [];
    return list.filter((t) => Date.now() - t < FAIL_WINDOW * 1000);
  } catch (_) { return []; }
}
async function recentFailures(kind) { return (await failureTimes(kind)).length; }
async function noteFailure(kind) {
  try {
    const list = await failureTimes(kind);
    list.push(Date.now());
    await caches.default.put(failKey(kind), new Response(JSON.stringify(list), { headers: { "content-type": "application/json", "cache-control": "max-age=" + FAIL_WINDOW } }));
  } catch (_) {}
}
// Reads a public author page without risking the site's "too many missing pages" block:
// a name that was not found is remembered for an hour, and lookups pause after a few misses.
async function fetchAuthorPage(slug, page) {
  const miss = new Request("https://oo-cache.invalid/miss-author/" + slug + "/" + page);
  if (await caches.default.match(miss)) return null;
  if ((await recentFailures("missing")) >= FAIL_MAX) return null;
  const resp = await fetch(ORIGIN + "/author/" + slug + "/" + (page > 1 ? "page/" + page + "/" : ""), { headers: PAGE_HEADERS, redirect: "follow" });
  if (resp.status === 404) {
    await noteFailure("missing");
    await caches.default.put(miss, new Response("1", { headers: { "cache-control": "max-age=3600" } }));
  }
  return resp.ok ? resp : null;
}

// ---- Events: the Observer's public Google Calendar, turned into simple JSON for the app ----
// Same calendar the website's /calendar page uses. Works the same before and after launch.
const EVENTS_ICS_URL =
  "https://calendar.google.com/calendar/ical/c_022aa19feddf5005040e15ca786f4ad617a31388f97a591846f5efc32464080c%40group.calendar.google.com/public/basic.ics";

function icsUnescape(s) {
  return String(s || "").replace(/\\n/gi, "\n").replace(/\\,/g, ",").replace(/\\;/g, ";").replace(/\\\\/g, "\\");
}
function icsDate(v) {
  // 20261114T000000Z  or  20261114 (all-day)
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})Z?)?$/.exec(String(v || "").trim());
  if (!m) return null;
  if (m[4] === undefined) return { iso: `${m[1]}-${m[2]}-${m[3]}T12:00:00Z`, allDay: true };
  return { iso: `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z`, allDay: false };
}
function parseIcs(text) {
  const unfolded = String(text || "").replace(/\r?\n[ \t]/g, "");
  const events = [];
  const blocks = unfolded.split("BEGIN:VEVENT").slice(1);
  for (const raw of blocks) {
    const body = raw.split("END:VEVENT")[0];
    const f = {};
    for (const line of body.split(/\r?\n/)) {
      const i = line.indexOf(":");
      if (i < 1) continue;
      const name = line.slice(0, i).split(";")[0].toUpperCase();
      if (!(name in f)) f[name] = line.slice(i + 1);
    }
    const start = icsDate(f["DTSTART"]);
    if (!start || /CANCELLED/i.test(f["STATUS"] || "")) continue;
    const end = icsDate(f["DTEND"]) || start;
    events.push({
      title: icsUnescape(f["SUMMARY"]) || "Event",
      start: start.iso,
      end: end.iso,
      allDay: start.allDay,
      location: icsUnescape(f["LOCATION"]),
      description: icsUnescape(f["DESCRIPTION"])
    });
  }
  events.sort((a, b) => new Date(a.start) - new Date(b.start));
  return events;
}
async function handleEvents(request) {
  try {
    const resp = await fetch(EVENTS_ICS_URL, { headers: { "Accept": "text/calendar" } });
    if (!resp.ok) return json(502, { ok: false, error: "Calendar feed unavailable", status: resp.status }, NO_STORE, request);
    const events = parseIcs(await resp.text());
    return json(200, { ok: true, events }, { "cache-control": "public, max-age=600" }, request);
  } catch (err) {
    return jsonError(500, "events failed", err, request);
  }
}

// GET /content/home-extras -> { ok, sponsors:[{name,href,img}], columnists:[{name,href,img}] }
// The sponsor strip and Featured Columnists grid are built by the website, so the app reads them from the home
// page's HTML (one fetch, remembered 15 minutes) and the app always shows exactly what the website shows.
function htmlAttr(tag, name) {
  const m = tag.match(new RegExp("\\b" + name + "\\s*=\\s*(\"([^\"]*)\"|'([^']*)')", "i"));
  return m ? (m[2] !== undefined ? m[2] : m[3]) : "";
}
function htmlText(s) {
  return String(s || "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&#8217;|&#039;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/\s+/g, " ").trim();
}
function absUrl(u) {
  if (!u) return "";
  if (/^https?:\/\//i.test(u)) return u;
  if (u.startsWith("//")) return "https:" + u;
  return ORIGIN + (u.startsWith("/") ? "" : "/") + u;
}
function parseHomeExtras(html) {
  const sponsors = [];
  const sRe = /<a\b[^>]*okobserver-sponsor-card[^>]*>[\s\S]*?<\/a>/gi;
  let m;
  while ((m = sRe.exec(html))) {
    const block = m[0];
    const tag = block.slice(0, block.indexOf(">") + 1);
    const imgTag = (block.match(/<img\b[^>]*>/i) || [""])[0];
    const img = htmlAttr(imgTag, "data-src") || htmlAttr(imgTag, "src");
    if (!img || img.startsWith("data:")) continue;
    sponsors.push({ name: htmlAttr(tag, "aria-label") || htmlAttr(imgTag, "alt"), href: htmlAttr(tag, "href"), img: absUrl(img) });
  }
  const columnists = [];
  const seen = new Set();
  const cRe = /<a\b[^>]*okobserver-author-card-inner[^>]*>[\s\S]*?<\/a>/gi;
  while ((m = cRe.exec(html))) {
    const block = m[0];
    const tag = block.slice(0, block.indexOf(">") + 1);
    const imgTag = (block.match(/<img\b[^>]*>/i) || [""])[0];
    const nameM = block.match(/okobserver-author-name[^>]*>([\s\S]*?)<\/span>/i);
    const name = htmlText(nameM ? nameM[1] : "");
    const href = htmlAttr(tag, "href");
    const img = htmlAttr(imgTag, "data-src") || htmlAttr(imgTag, "src");
    if (!name || !href || seen.has(href)) continue;
    seen.add(href);
    columnists.push({ name, href, img: img && !img.startsWith("data:") ? absUrl(img) : "" });
  }
  // "Shop the Observer" picture + page
  const shopImg = (html.match(/https?:[^"'\s)]*Observer-Shop-booth[^"'\s)]*?\.(?:webp|jpe?g|png)/i) || [""])[0];
  const shop = shopImg ? { img: shopImg, href: ORIGIN + "/shop/" } : null;
  return { sponsors, columnists, shop };
}
// The website builds its Index (topic list) into one JSON file whose name changes whenever the list is rebuilt.
// This finds the current file from the site's own /index/ page and serves it to the app, cached at the edge
// for an hour, so the app and the website always share one list and nothing is copied by hand.
async function handleTopicIndex(request, env) {
  try {
    const cache = caches.default;
    const key = new Request("https://oo-cache.invalid/topic-index-live1");
    const hit = await cache.match(key);
    const out = { ...corsHeaders(request), "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=3600" };
    if (hit) return new Response(await hit.text(), { status: 200, headers: out });
    const headers = PAGE_HEADERS;
    const page = await fetch(ORIGIN + "/index/", { headers });
    if (!page.ok) return json(502, { ok: false, error: "Index page unavailable", status: page.status }, NO_STORE, request);
    const m = (await page.text()).match(/id="oogl"[^>]*data-index="([^"]+)"/);
    const src = m ? m[1].replace(/&amp;/g, "&") : "";
    if (!src.startsWith(ORIGIN + "/wp-content/uploads/oo-glossary/")) return json(502, { ok: false, error: "Index file not found" }, NO_STORE, request);
    const file = await fetch(src, { headers: DATA_HEADERS });
    if (!file.ok) return json(502, { ok: false, error: "Index file unavailable", status: file.status }, NO_STORE, request);
    const body = await file.text();
    await cache.put(key, new Response(body, { headers: { "content-type": "application/json", "cache-control": "max-age=3600" } }));
    return new Response(body, { status: 200, headers: out });
  } catch (err) {
    return jsonError(500, "topic index failed", err, request);
  }
}

// The website builds its About page as a designed block (<div class="ooan">). This reads that block from the
// rendered page, makes its picture and link addresses absolute and returns it for the app, cached for an hour.
async function handleAboutPage(request, env) {
  try {
    const cache = caches.default;
    const key = new Request("https://oo-cache.invalid/about-page-live1");
    const out = { "cache-control": "public, max-age=3600" };
    const hit = await cache.match(key);
    if (hit) return json(200, await hit.json(), out, request);
    const resp = await fetch(ORIGIN + "/about/", { headers: PAGE_HEADERS });
    if (!resp.ok) return json(502, { ok: false, error: "About page unavailable", status: resp.status }, NO_STORE, request);
    const page = await resp.text();
    const start = page.indexOf('<div class="ooan">');
    if (start < 0) return json(502, { ok: false, error: "About block not found" }, NO_STORE, request);
    let depth = 0, end = -1;
    const re = /<(\/?)div\b[^>]*>/g;
    re.lastIndex = start;
    let m;
    while ((m = re.exec(page))) {
      if (m[1] === "") depth++; else { depth--; if (depth === 0) { end = re.lastIndex; break; } }
    }
    if (end < 0) return json(502, { ok: false, error: "About block not closed" }, NO_STORE, request);
    let html = page.slice(start, end);
    // The Publication Information section sits right after the About block on the site; carry it along.
    const ms = page.indexOf('<section class="ooan-mast"', end);
    if (ms >= 0) {
      const me = page.indexOf("</section>", ms);
      if (me > ms) html += page.slice(ms, me + "</section>".length);
    }
    html = html
      .replace(/\ssrc="data:image\/svg\+xml;base64,[^"]*"/g, "")
      .replace(/\sdata-src="/g, ' src="')
      .replace(/\sclass="lazyload"/g, "")
      .replace(/\sstyle="--smush[^"]*"/g, "")
      .replace(/\s(src|href)="\/(?!\/)/g, (s, a) => " " + a + '="' + ORIGIN + "/");
    const data = { ok: true, html };
    await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=3600" } }));
    return json(200, data, out, request);
  } catch (err) {
    return jsonError(500, "about page failed", err, request);
  }
}

// The website's Help block (<div class="ooh" id="ooh">), minus the "open the app" teaser. Because it is read from the
// live page, the app only ever asks for videos the website itself is showing.
async function handleHelpPage(request) {
  try {
    const cache = caches.default;
    const key = new Request("https://oo-cache.invalid/help-page-live1");
    const out = { "cache-control": "public, max-age=900" };
    const hit = await cache.match(key);
    if (hit) return json(200, await hit.json(), out, request);
    const resp = await fetch(ORIGIN + "/help/", { headers: PAGE_HEADERS });
    if (!resp.ok) return json(502, { ok: false, error: "Help page unavailable", status: resp.status }, NO_STORE, request);
    const page = await resp.text();
    const start = page.indexOf('<div class="ooh" id="ooh"');
    if (start < 0) return json(502, { ok: false, error: "Help block not found" }, NO_STORE, request);
    let depth = 0, end = -1, m;
    const re = /<(\/?)div\b[^>]*>/g;
    re.lastIndex = start;
    while ((m = re.exec(page))) {
      if (m[1] === "") depth++; else { depth--; if (depth === 0) { end = re.lastIndex; break; } }
    }
    if (end < 0) return json(502, { ok: false, error: "Help block not closed" }, NO_STORE, request);
    const html = page.slice(start, end)
      .replace(/<script\b[\s\S]*?<\/script>/gi, "")
      .replace(/<aside class="ooh-teaser"[\s\S]*?<\/aside>/i, "")
      // the "App" topic explains how to get the app and shows it in a frame; readers here are already in it
      .replace(/<button\b[^>]*\bid="ooh-t-app"[\s\S]*?<\/button>/i, "")
      .replace(/<section\b[^>]*\bid="ooh-p-app"[\s\S]*?<\/section>/i, "")
      .replace(/<iframe\b[\s\S]*?<\/iframe>/gi, "")
      // the website loads pictures late with its own script, which the app does not run: use the real addresses
      .replace(/<img\b[^>]*\sdata-src=[^>]*>/gi, (tag) => tag
        .replace(/\ssrc="data:[^"]*"/i, "")
        .replace(/\sdata-sizes="[^"]*"/i, "")
        .replace(/\sdata-(src|srcset)=/gi, " $1=")
        .replace(/\blazyload\b/g, ""))
      .replace(/\s(src|href|poster|data-m|data-d)="\/(?!\/)/g, (x, n) => " " + n + '="' + ORIGIN + "/");
    const data = { ok: true, html };
    await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=900" } }));
    return json(200, data, out, request);
  } catch (err) {
    return jsonError(500, "help page failed", err, request);
  }
}

// "A Little More Observer": the website prints its Google reviews into every story page. Read them from a recent one.
function parseReviews(html) {
  const clean = (s) => htmlText(s).replace(/&#(\d+);/g, (m, n) => (+n < 0x110000 ? String.fromCodePoint(+n) : "")).replace(/&hellip;/g, "\u2026");
  const first = (s, re) => (s.match(re) || [])[1] || "";
  const out = [];
  for (const part of String(html).split(/class="ti-review-item\b/).slice(1)) {
    const name = clean(first(part, /class="ti-name">([\s\S]*?)<\/div>/));
    const text = clean(first(part, /<!-- R-CONTENT -->([\s\S]*?)<!-- R-CONTENT -->/));
    if (!name || !text) continue;
    const photoTag = first(part, /class="ti-profile-img">\s*(<img\b[^>]*>)/);
    const photo = htmlAttr(photoTag, "data-src") || htmlAttr(photoTag, "src") || "";
    const stars = Math.min(5, (part.match(/<img\b[^>]*\/star\/f\.svg[^>]*>/g) || []).length);
    out.push({ name, date: clean(first(part, /class="ti-date">([\s\S]*?)<\/div>/)), text, stars,
      photo: /^https:\/\/[a-z0-9.-]+\.googleusercontent\.com\//i.test(photo) ? photo : "" });
    if (out.length >= 10) break;
  }
  return out;
}

async function handleReviews(request) {
  try {
    const cache = caches.default;
    const key = new Request("https://oo-cache.invalid/reviews-1");
    const hit = await cache.match(key);
    if (hit) return json(200, await hit.json(), { "cache-control": "public, max-age=3600" }, request);
    const list = await fetch(ORIGIN + "/wp-json/wp/v2/posts?per_page=3&_fields=link", { headers: DATA_HEADERS });
    if (!list.ok) return json(502, { ok: false, error: "Story list unavailable" }, NO_STORE, request);
    let reviews = [];
    for (const row of await list.json()) {
      if (!row || !String(row.link || "").startsWith(ORIGIN + "/")) continue;
      const page = await fetch(row.link, { headers: PAGE_HEADERS });
      if (!page.ok) break;
      reviews = parseReviews(await page.text());
      if (reviews.length) break;
    }
    const data = { ok: true, reviews };
    if (!reviews.length) return json(200, data, NO_STORE, request);
    await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=21600" } }));
    return json(200, data, { "cache-control": "public, max-age=3600" }, request);
  } catch (err) {
    return jsonError(500, "reviews failed", err, request);
  }
}

async function handleHomeExtras(request, env) {
  try {
    const cache = caches.default;
    const key = new Request("https://oo-cache.invalid/home-extras-live1");
    const hit = await cache.match(key);
    if (hit) {
      return json(200, await hit.json(), { "cache-control": "public, max-age=900" }, request);
    }
    const headers = PAGE_HEADERS;
    const resp = await fetch(ORIGIN + "/", { headers });
    if (!resp.ok) return json(502, { ok: false, error: "Home page unavailable", status: resp.status }, NO_STORE, request);
    const data = Object.assign({ ok: true }, parseHomeExtras(await resp.text()));
    if (data.sponsors.length || data.columnists.length) {
      await cache.put(key, new Response(JSON.stringify(data), { headers: { "content-type": "application/json", "cache-control": "max-age=900" } }));
    }
    return json(200, data, data.sponsors.length || data.columnists.length ? { "cache-control": "public, max-age=900" } : NO_STORE, request);
  } catch (err) {
    return jsonError(500, "home extras failed", err, request);
  }
}

// Author archives WITHOUT /users or ?author= (the site firewall blocks those for anyone not logged in).
// Method: read ordinary public post lists (not blocked), look at each post's author, and work from that.
// Window: the most recent AUTHOR_SCAN_PAGES x 100 posts, so very old posts by an author may not appear.
// Results are remembered for 15 minutes (Cloudflare cache) so only the first request after that is slow.
async function cachedValue(key, producer) {
  const cache = caches.default;
  const req = new Request("https://oo-cache.invalid/" + key);
  const hit = await cache.match(req);
  if (hit) { try { return await hit.json(); } catch (_) {} }
  const value = await producer();
  if (!Array.isArray(value) || value.length === 0) return value; // never remember an empty answer
  await cache.put(req, new Response(JSON.stringify(value), { headers: { "content-type": "application/json", "cache-control": "max-age=900" } }));
  return value;
}
const AUTHOR_SCAN_PAGES = 10;

async function fetchScanPages(query, env) {
  // Public post lists, read exactly as a signed-out visitor would.
  const headers = DATA_HEADERS;
  const pages = [];
  for (let p = 1; p <= AUTHOR_SCAN_PAGES; p++) pages.push(p);
  const one = async (p) => {
      const u = `${ORIGIN}/wp-json/wp/v2/posts?per_page=100&page=${p}&status=publish&${query}`;
      const resp = await fetch(u, { headers });
      if (!resp.ok) return [];
      const rows = await resp.json().catch(() => []);
      return Array.isArray(rows) ? rows : [];
  };
  const results = [];
  for (let i = 0; i < pages.length; i += 3) results.push(...(await Promise.all(pages.slice(i, i + 3).map(one))));
  return results.flat();
}

// GET /content/authors  ->  { ok, authors: [{ id, name }] }  (authors of the recent posts, A-Z)
async function handleAuthorsList(request, env) {
  try {
    const authors = await cachedValue("authors-live1", async () => {
      const rows = await fetchScanPages("_embed=author&_fields=author,_links,_embedded", env);
      const seen = new Map();
      for (const post of rows) {
        const a = post && post._embedded && Array.isArray(post._embedded.author) ? post._embedded.author[0] : null;
        if (a && a.id && a.name && !seen.has(a.id)) seen.set(a.id, String(a.name));
      }
      return Array.from(seen, ([id, name]) => ({ id, name }));
    });
    return json(200, { ok: true, authors }, authors.length ? { "cache-control": "public, max-age=900" } : NO_STORE, request);
  } catch (err) {
    return jsonError(500, "authors failed", err, request);
  }
}

// GET /content/author-lookup?slug=joe-dorman  ->  { ok, id, name }   (reads the public author page: body class author-<id>)
async function handleAuthorLookup(request, url) {
  try {
    const slug = (url.searchParams.get("slug") || "").trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9-]{0,80}$/.test(slug)) return json(400, { ok: false, error: "Invalid slug" }, NO_STORE, request);
    const resp = await fetchAuthorPage(slug, 1);
    if (!resp) return json(404, { ok: false, error: "Author not found" }, NO_STORE, request);
    const html = await resp.text();
    const idm = html.match(/<body[^>]*class="[^"]*\bauthor-(\d+)\b/);
    const tm = html.match(/<title>([^<|]*)/);
    if (!idm) return json(404, { ok: false, error: "Author not found" }, NO_STORE, request);
    const name = (tm ? tm[1] : slug).replace(/&amp;/g, "&").replace(/&#8217;|&rsquo;/g, "’").trim();
    return json(200, { ok: true, id: parseInt(idm[1], 10), name }, { "cache-control": "public, max-age=3600" }, request);
  } catch (err) {
    return jsonError(500, "author-lookup failed", err, request);
  }
}

// GET /content/author-archive?author=ID&page=N&per_page=12
//   -> { ok, posts: [...summary posts with _embedded...], total, total_pages }
async function handleAuthorArchive(request, url, env) {
  try {
    const author = (url.searchParams.get("author") || "").trim();
    const perPage = Math.max(1, Math.min(30, parseInt(url.searchParams.get("per_page") || "12", 10) || 12));
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);
    if (!author || !/^\d+$/.test(author)) {
      return json(400, { ok: false, error: "Missing or invalid author" }, NO_STORE, request);
    }

    const pairs = await cachedValue("author-pairs-live1", async () => {
      const rows = await fetchScanPages("_fields=id,author", env);
      return rows.map((r) => [r.id, r.author]);
    });
    const ids = pairs.filter((r) => String(r[1]) === author).map((r) => r[0]);
    if (!ids.length) {
      // Author has nothing in the recent window: read the site's own public author page (needs the slug).
      const aslug = (url.searchParams.get("slug") || "").trim().toLowerCase();
      if (/^[a-z0-9][a-z0-9-]{0,80}$/.test(aslug)) {
        const pr = await fetchAuthorPage(aslug, page);
        if (pr) {
          const html = await pr.text();
          const found = [];
          const foundSlugs = [];
          const reImg = /class="oo-pc-img"[^>]*href="([^"]+)"/g;
          let m;
          while ((m = reImg.exec(html))) {
            try { const seg = new URL(m[1]).pathname.split("/").filter(Boolean).pop(); if (seg && !foundSlugs.includes(seg)) foundSlugs.push(seg); } catch (_) {}
          }
          const re = /post-(\d+) post type-post/g;
          while ((m = re.exec(html))) { if (!found.includes(m[1])) found.push(m[1]); }
          let tp = page;
          const re2 = /\/page\/(\d+)\//g;
          while ((m = re2.exec(html))) { tp = Math.max(tp, parseInt(m[1], 10)); }
          if (found.length || foundSlugs.length) {
            const up = new URL(ORIGIN + "/wp-json/wp/v2/posts");
            if (found.length) { up.searchParams.set("include", found.join(",")); up.searchParams.set("orderby", "include"); up.searchParams.set("per_page", String(found.length)); }
            else { up.searchParams.set("slug", foundSlugs.join(",")); up.searchParams.set("per_page", String(foundSlugs.length)); }
            up.searchParams.set("_embed", "author,wp:featuredmedia,wp:term");
            up.searchParams.set("_fields", "id,date,link,slug,title,excerpt,author,featured_media,categories,tags,_links,_embedded");
            const ur = await fetch(up.toString(), { headers: DATA_HEADERS });
            if (ur.ok) {
              let rows = await ur.json().catch(() => []);
              if (Array.isArray(rows) && !found.length) rows.sort((x, y) => foundSlugs.indexOf(x.slug) - foundSlugs.indexOf(y.slug));
              return json(200, { ok: true, posts: Array.isArray(rows) ? rows : [], total: 0, total_pages: tp }, NO_STORE, request);
            }
          }
        }
      }
    }
    const total = ids.length;
    const totalPages = Math.max(1, Math.ceil(total / perPage));
    const slice = ids.slice((page - 1) * perPage, page * perPage);
    if (!slice.length) {
      return json(200, { ok: true, posts: [], total, total_pages: totalPages }, NO_STORE, request);
    }

    const upstream = new URL(`${ORIGIN}/wp-json/wp/v2/posts`);
    upstream.searchParams.set("include", slice.join(","));
    upstream.searchParams.set("orderby", "include");
    upstream.searchParams.set("per_page", String(slice.length));
    upstream.searchParams.set("_embed", "author,wp:featuredmedia,wp:term");
    // Summary fields only: the post body ("content") is never requested.
    upstream.searchParams.set("_fields", "id,date,link,slug,title,excerpt,author,featured_media,categories,tags,_links,_embedded");
    const resp = await fetch(upstream.toString(), { headers: DATA_HEADERS });
    if (!resp.ok) {
      return json(resp.status, { ok: false, status: resp.status, error: "Upstream posts request failed" }, NO_STORE, request);
    }
    const posts = await resp.json().catch(() => []);
    return json(200, { ok: true, posts: Array.isArray(posts) ? posts : [], total, total_pages: totalPages }, NO_STORE, request);
  } catch (err) {
    return jsonError(500, "author-archive failed", err, request);
  }
}

async function handleAuthorPosts(request, url, env) {
  try {
    const author = (url.searchParams.get("author") || "").trim();
    const perPage = Math.max(1, Math.min(50, parseInt(url.searchParams.get("per_page") || "12", 10) || 12));
    const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10) || 1);

    if (!author || !/^\d+$/.test(author)) {
      return json(
        400,
        { ok: false, error: "Missing or invalid author" },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    // Public view only: this route answers anyone, so it must never use the site login (that returned
    // members-only story text to signed-out visitors). Card fields only; the story body is never requested.
    const headers = DATA_HEADERS;

// 🚀 SPEED OPTIMIZATION
const MAX_SCAN_PAGES = 4; // was 12 (huge slowdown)
const upstreamPerPage = 50;
const targetOffset = (page - 1) * perPage;

let matched = [];
let scannedPages = 0;
let reachedEnd = false;

for (let p = 1; p <= MAX_SCAN_PAGES; p++) {
      const upstream = new URL(`${ORIGIN}/wp-json/wp/v2/posts`);
      upstream.searchParams.set("per_page", String(upstreamPerPage));
      upstream.searchParams.set("page", String(p));
      upstream.searchParams.set("_embed", "author,wp:featuredmedia,wp:term");
      upstream.searchParams.set("_fields", "id,date,link,slug,title,excerpt,author,featured_media,categories,tags,_links,_embedded");

            const resp = await fetch(upstream.toString(), {
        method: "GET",
        headers
      });

      const data = await resp.json().catch(() => null);

      if (!resp.ok) {
        return json(
          resp.status,
          {
            ok: false,
            status: resp.status,
            upstream: upstream.pathname + upstream.search,
            error: data || null
          },
          {
            "cache-control": "no-store",
            "pragma": "no-cache",
            "expires": "0"
          },
          request
        );
      }

      if (!Array.isArray(data)) {
        return json(
          502,
          {
            ok: false,
            error: "Invalid upstream posts payload",
            upstream: upstream.pathname + upstream.search
          },
          {
            "cache-control": "no-store",
            "pragma": "no-cache",
            "expires": "0"
          },
          request
        );
      }

      const posts = data;
      scannedPages++;

      if (posts.length < upstreamPerPage) {
        reachedEnd = true;
      }

      for (const post of posts) {
        if (String(post && post.author) === author) {
          matched.push(post);
        }
      }

      if (matched.length >= targetOffset + perPage) {
        break;
      }

      if (reachedEnd) {
        break;
      }
    }

    const paged = matched.slice(targetOffset, targetOffset + perPage);

return json(
  200,
  {
    ok: true,
    posts: paged,
    total_matches_seen: matched.length,
    scanned_pages: scannedPages,
    reached_end: reachedEnd
  },
  {
    "cache-control": "no-store",
    "pragma": "no-cache",
    "expires": "0"
  },
  request
);
  } catch (err) {
    return jsonError(500, "author-posts failed", err, request);
  }
}

async function handleFullPost(request, url, env, ctx) {
  const __t0 = Date.now();
  let __tEnv = 0, __tFetch = 0, __tJson = 0;

  try {
    const id = (url.searchParams.get("id") || "").trim();
    if (!id) {
      return json(
        400,
        { ok: false, error: "Missing id" },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0"
        },
        request
      );
    }

    const jwt = getJwtFromRequest(request);
    const isAuthenticated = !!(jwt && jwt.trim());

    const __tEnv0 = Date.now();
    __tEnv = Date.now() - __tEnv0;

    const upstream = new URL(`${ORIGIN}/wp-json/wp/v2/posts/${encodeURIComponent(id)}`);
    upstream.searchParams.set("_embed", "author,wp:featuredmedia,wp:term");

    const publicCacheable =
      request.method === "GET" &&
      !isAuthenticated &&
      !url.searchParams.has(NOCACHE_QS);

    const cacheKey = new Request(`https://cache.okobserver/full-post-live?id=${encodeURIComponent(id)}`, {
      method: "GET"
    });

    if (!isAuthenticated) {
      const cached = await caches.default.match(cacheKey);
      if (cached) {
        const headers = new Headers(cached.headers);
        headers.set("x-oo-cache", "hit");
        headers.set("x-oo-debug-cache-key", cacheKey.url);
        headers.set("x-oo-debug-public-cacheable", "1");
        headers.set("x-oo-debug-authenticated", "0");
        return new Response(cached.body, {
          status: cached.status,
          headers
        });
      }
    }

    const requestHeaders = {
      "Accept": "application/json",
      "User-Agent": UA
    };

    if (isAuthenticated) {
      requestHeaders["Authorization"] = `Bearer ${jwt.trim()}`;
    }

    const __tFetch0 = Date.now();
    let resp = await fetch(upstream.toString(), {
      method: "GET",
      headers: requestHeaders,
      cf: publicCacheable
        ? {
            cacheEverything: true,
            cacheTtlByStatus: {
              "200-299": 300,
              "300-399": 60,
              "401": 0,
              "403": 0,
              "404": 0,
              "500-599": 0
            }
          }
        : undefined
    });

    if (isAuthenticated && (resp.status === 401 || resp.status === 403)) {
      resp = await fetch(upstream.toString(), {
        method: "GET",
        headers: {
          "Accept": "application/json"
        },
        cf: undefined
      });
    }

    __tFetch = Date.now() - __tFetch0;

    const __tJson0 = Date.now();
    const data = await resp.json().catch(() => null);
    __tJson = Date.now() - __tJson0;

    const timingHeaders = {
      "x-oo-env-ms": String(__tEnv),
      "x-oo-origin-ms": String(__tFetch),
      "x-oo-json-ms": String(__tJson),
      "x-oo-total-ms": String(Date.now() - __t0),
      "server-timing": `env;dur=${__tEnv}, origin;dur=${__tFetch}, json;dur=${__tJson}, total;dur=${Date.now() - __t0}`
    };

    if (!resp.ok) {
      const upstreamMessage =
        (data && typeof data === "object" && (
          data.message ||
          data.error ||
          (data.data && data.data.message)
        )) || "";

      const looksProtected =
        resp.status === 401 ||
        resp.status === 403 ||
        /members?\s*only/i.test(String(upstreamMessage)) ||
        /protected/i.test(String(upstreamMessage)) ||
        /forbidden/i.test(String(upstreamMessage)) ||
        /not allowed/i.test(String(upstreamMessage));

      if (looksProtected) {
        return json(
          200,
          {
            ok: true,
            protected: true,
            id: Number(id),
            excerpt: "",
            message: "This content is for members only"
          },
          {
            "cache-control": "no-store",
            "pragma": "no-cache",
            "expires": "0",
            "x-oo-cache": "bypass",
            "x-oo-debug-cache-key": cacheKey.url,
            "x-oo-debug-public-cacheable": publicCacheable ? "1" : "0",
            "x-oo-debug-authenticated": isAuthenticated ? "1" : "0",
            ...timingHeaders
          },
          request
        );
      }

      return json(
        resp.status,
        {
          ok: false,
          status: resp.status,
          upstream: upstream.pathname + upstream.search,
          error: data || null
        },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0",
          "x-oo-debug-cache-key": cacheKey.url,
          "x-oo-debug-public-cacheable": publicCacheable ? "1" : "0",
          "x-oo-debug-authenticated": isAuthenticated ? "1" : "0",
          ...timingHeaders
        },
        request
      );
    }

    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return json(
        502,
        {
          ok: false,
          error: "Invalid upstream post payload",
          upstream: upstream.pathname + upstream.search
        },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0",
          "x-oo-debug-cache-key": cacheKey.url,
          "x-oo-debug-public-cacheable": publicCacheable ? "1" : "0",
          "x-oo-debug-authenticated": isAuthenticated ? "1" : "0",
          ...timingHeaders
        },
        request
      );
    }

    const protectedFlag =
      !!data.password ||
      !!data.content?.protected ||
      !!data.excerpt?.protected;

    if (protectedFlag) {
      return json(
        200,
        {
          ok: true,
          protected: true,
          id: data.id || Number(id),
          excerpt:
            (data.excerpt && typeof data.excerpt.rendered === "string")
              ? data.excerpt.rendered
              : "",
          message: "This content is for members only",
          post: {
            id: data.id || Number(id),
            title: data.title || { rendered: "" },
            date: data.date || "",
            excerpt: data.excerpt || { rendered: "" },
            _embedded: data._embedded || {}
          }
        },
        {
          "cache-control": "no-store",
          "pragma": "no-cache",
          "expires": "0",
          "x-oo-cache": "bypass",
          "x-oo-debug-cache-key": cacheKey.url,
          "x-oo-debug-public-cacheable": publicCacheable ? "1" : "0",
          "x-oo-debug-authenticated": isAuthenticated ? "1" : "0",
          ...timingHeaders
        },
        request
      );
    }

    const response = json(
      200,
      { ok: true, post: data },
      {
        "cache-control": publicCacheable ? "public, max-age=300" : "no-store",
        "pragma": publicCacheable ? "public" : "no-cache",
        "expires": publicCacheable ? new Date(Date.now() + 300000).toUTCString() : "0",
        "x-oo-cache": publicCacheable ? "miss" : "bypass",
        "x-oo-debug-cache-key": cacheKey.url,
        "x-oo-debug-public-cacheable": publicCacheable ? "1" : "0",
        "x-oo-debug-authenticated": isAuthenticated ? "1" : "0",
        ...timingHeaders
      },
      request
    );

    if (response.ok && !isAuthenticated && ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(caches.default.put(cacheKey, response.clone()));
    }

    return response;

  } catch (err) {
    return jsonError(500, "full-post failed", err, request);
  }
}
function corsHeaders(req) {
  const reqOrigin = req.headers.get("Origin") || "";
  const ALLOWED_ORIGINS = ["https://mrrogersweborhood.github.io", "https://app.okobserver.org"];
  const allowedOrigin = ALLOWED_ORIGINS.includes(reqOrigin) ? reqOrigin : ALLOWED_ORIGINS[0];
  const path = new URL(req.url).pathname;

  const base = {
    "access-control-allow-methods": "GET,HEAD,POST,OPTIONS",
    "access-control-allow-headers":
      req.headers.get("access-control-request-headers") ||
      "content-type, authorization, x-requested-with",
    "access-control-max-age": "86400"
  };

  // If request comes from your GH Pages origin, allow credentials.
  if (reqOrigin === allowedOrigin) {
    return {
      ...base,
      "access-control-allow-origin": allowedOrigin,
      "access-control-allow-credentials": "true",
      "vary": "Origin"
    };
  }

  // Only allow wildcard CORS for public read-only routes
  const isPublicRoute =
    path.startsWith("/wp-json/") ||
    path.startsWith("/content/full-post") ||
    path.startsWith("/content/author-posts") ||
    path.startsWith("/content/events") ||
    path.startsWith("/content/home-extras") ||
    path.startsWith("/content/help-page") ||
    path === "/content/reviews" ||
    path === "/" ||
    path === "/status";

  if (isPublicRoute) {
    return {
      ...base,
      "access-control-allow-origin": "*"
    };
  }

  // All other routes (auth, internal) get NO wildcard CORS
  return base;
}
function text(status, body, req, extraHeaders) {
  return new Response(body, {
    status,
    headers: {
      ...corsHeaders(req),
      "content-type": "text/plain; charset=utf-8",
      ...(extraHeaders || {})
    }
  });
}

function json(status, obj, extraHeaders, req) {
  const headers = {
    ...corsHeaders(req),
    "content-type": "application/json; charset=utf-8",
    ...(extraHeaders || {})
  };
  return new Response(JSON.stringify(obj), { status, headers });
}

function jsonError(status, msg, err, req) {
  return json(
    status,
    {
      error: msg,
      detail: String(err?.message || err || ""),
      path: new URL(req.url).pathname
    },
    {
      "cache-control": "no-store",
      "pragma": "no-cache",
      "expires": "0"
    },
    req
  );
}
// 🔴 worker.js
// 🔴 worker.js
