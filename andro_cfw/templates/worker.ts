/**
 * andro-cfw Telegram Bot API reverse proxy & serverless webhook engine.
 *
 * Provides multiple capabilities:
 * 1. Pass-through Reverse Proxy: Forwards requests unchanged to api.telegram.org.
 * 2. Serverless Webhook Engine: Handles Telegram updates directly at Cloudflare Edge.
 * 3. Live Usage Dashboard: Visiting the worker URL in a browser renders a
 *    real-time panel showing today's request count vs. the Cloudflare Workers
 *    Free plan daily quota (100,000 req/day), a countdown to the next reset,
 *    and a live-updating feed of the most recent requests passing through
 *    the proxy (method, path, status, and how long ago it happened).
 *    Both the numbers and the feed refresh automatically via lightweight
 *    polling against a small JSON endpoint (GET /api/usage) -- no page
 *    reload needed.
 */

export interface Env {
  BOT_TOKEN?: string;
  SECRET_TOKEN?: string;
  FORWARD_WEBHOOK_URL?: string;
  USAGE_KV?: KVNamespace;
}

interface RecentEntry {
  t: number; // epoch ms
  m: string; // HTTP method
  p: string; // redacted path (+ query)
  s: number; // HTTP status returned
  d: number; // duration in ms
}

interface UsageState {
  count: number;
  recent: RecentEntry[];
}

const TELEGRAM_ORIGIN = "https://api.telegram.org";
const DAILY_QUOTA = 100000; // Cloudflare Workers Free plan: 100k requests/day
const RECENT_LIMIT = 14;

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS, PUT, DELETE",
  "Access-Control-Allow-Headers": "*",
};

// ------------------------------------------------------------------ //
// Usage tracking (best-effort, backed by Workers KV when bound)
// ------------------------------------------------------------------ //

function todayKey(): string {
  return `usage:${new Date().toISOString().slice(0, 10)}`; // usage:YYYY-MM-DD
}

function msUntilNextUtcMidnight(): number {
  const now = new Date();
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1));
  return next.getTime() - now.getTime();
}

/**
 * Strips bot tokens and other secrets out of a request path/query before
 * it's ever written to KV or shown on the live-requests feed.
 */
function redactPath(pathWithQuery: string): string {
  let out = pathWithQuery;
  // /bot<TOKEN>/method  (classic Bot API path shape)
  out = out.replace(/\/bot\d{6,12}:[A-Za-z0-9_-]{20,50}/gi, "/bot***");
  // /webhook/<token-like-segment>
  out = out.replace(/(\/webhook\/)[A-Za-z0-9_:-]{12,}/gi, "$1***");
  // ?token=... or &token=...
  out = out.replace(/([?&]token=)[^&]+/gi, "$1***");
  if (out.length > 64) out = out.slice(0, 61) + "...";
  return out;
}

async function recordRequest(
  env: Env,
  ctx: ExecutionContext,
  entry: RecentEntry
): Promise<void> {
  if (!env.USAGE_KV) return;
  // Fire-and-forget: never let usage tracking slow down or break a real request.
  ctx.waitUntil(
    (async () => {
      try {
        const key = todayKey();
        const raw = await env.USAGE_KV!.get(key);
        let state: UsageState = { count: 0, recent: [] };
        if (raw) {
          try {
            state = JSON.parse(raw);
          } catch {
            state = { count: 0, recent: [] };
          }
        }
        state.count = (state.count || 0) + 1;
        state.recent = [entry, ...(state.recent || [])].slice(0, RECENT_LIMIT);
        await env.USAGE_KV!.put(key, JSON.stringify(state), { expirationTtl: 172800 }); // 2 days
      } catch {
        // KV write/read failures (e.g. free-tier write-rate limits) are
        // non-fatal -- the dashboard will simply show a slightly stale reading.
      }
    })()
  );
}

async function getUsageSnapshot(env: Env): Promise<{ count: number; recent: RecentEntry[]; available: boolean }> {
  if (!env.USAGE_KV) return { count: 0, recent: [], available: false };
  try {
    const raw = await env.USAGE_KV.get(todayKey());
    if (!raw) return { count: 0, recent: [], available: true };
    const state: UsageState = JSON.parse(raw);
    return { count: state.count || 0, recent: state.recent || [], available: true };
  } catch {
    return { count: 0, recent: [], available: false };
  }
}

function formatDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSeconds / 3600);
  const m = Math.floor((totalSeconds % 3600) / 60);
  return `${h}h ${m}m`;
}

// ------------------------------------------------------------------ //
// Dashboard (rendered when a browser visits the worker URL)
// ------------------------------------------------------------------ //

function renderDashboard(
  workerHost: string,
  usage: { count: number; recent: RecentEntry[]; available: boolean },
  colo?: string
): string {
  const percent = Math.min(100, (usage.count / DAILY_QUOTA) * 100);
  const remaining = Math.max(0, DAILY_QUOTA - usage.count);
  const resetIn = formatDuration(msUntilNextUtcMidnight());

  const segmentCount = 28;

  const usageNote = usage.available
    ? ""
    : `<p class="note"><i>i</i>Usage storage isn't bound to this worker yet, so numbers below are placeholders, not live readings.</p>`;

  const initialState = {
    count: usage.count,
    dailyQuota: DAILY_QUOTA,
    recent: usage.recent,
    available: usage.available,
  };

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>andro-cfw · ${workerHost}</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@500;600;700&family=IBM+Plex+Sans:wght@400;500&family=IBM+Plex+Mono:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root {
    --bg: #0d1a1a;
    --bg-2: #0a1414;
    --surface: #122224;
    --surface-2: #0e1c1d;
    --line: #24393b;
    --text: #eaf3f1;
    --text-dim: #86a3a1;
    --copper: #e2a355;
    --teal: #4fc9b8;
    --good: #8fd19e;
    --good-bg: rgba(143,209,158,0.12);
    --warn: #e2a355;
    --warn-bg: rgba(226,163,85,0.12);
    --danger: #e2666a;
    --danger-bg: rgba(226,102,106,0.14);
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    background: var(--bg);
  }
  body {
    min-height: 100vh;
    font-family: "IBM Plex Sans", -apple-system, "Segoe UI", sans-serif;
    color: var(--text);
    display: flex;
    justify-content: center;
    padding: 48px 20px;
    background:
      radial-gradient(700px 380px at 15% 0%, rgba(79,201,184,0.07), transparent 60%),
      radial-gradient(600px 340px at 100% 10%, rgba(226,163,85,0.06), transparent 60%),
      var(--bg);
  }
  .sheet { width: 100%; max-width: 640px; }

  .top {
    display: flex; align-items: center; justify-content: space-between;
    padding-bottom: 18px; margin-bottom: 26px; border-bottom: 1px solid var(--line);
  }
  .top .id { display: flex; align-items: baseline; gap: 9px; min-width: 0; }
  .top .mark { font-family: "Space Grotesk", sans-serif; font-weight: 700; font-size: 16px; letter-spacing: -0.01em; flex-shrink: 0; }
  .top .host {
    font-family: "IBM Plex Mono", monospace; font-size: 12.5px; color: var(--text-dim);
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .pill {
    display: inline-flex; align-items: center; gap: 7px; flex-shrink: 0;
    padding: 5px 11px 5px 9px; border-radius: 20px; font-size: 12px; font-weight: 500;
    background: var(--good-bg); color: var(--good); white-space: nowrap;
    transition: background 0.4s ease, color 0.4s ease;
  }
  .pip { width: 6px; height: 6px; border-radius: 50%; background: currentColor; position: relative; }
  .pip::after {
    content: ""; position: absolute; inset: -4px; border-radius: 50%;
    border: 1px solid currentColor; opacity: 0.5;
    animation: breathe 2.6s ease-in-out infinite;
  }

  .transit { padding: 6px 0 30px; }
  .stations { display: flex; align-items: center; gap: 0; position: relative; }
  .station { display: flex; flex-direction: column; align-items: center; gap: 10px; width: 92px; flex-shrink: 0; }
  .station.edge { width: auto; flex: 1; min-width: 120px; }
  .node {
    width: 13px; height: 13px; border-radius: 50%; border: 2px solid var(--line);
    background: var(--bg-2); flex-shrink: 0;
  }
  .node.hub {
    width: 34px; height: 34px; border-radius: 10px; border: 1px solid var(--line);
    background: var(--surface); display: flex; align-items: center; justify-content: center;
    font-size: 15px;
  }
  .station-label { font-size: 11px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.07em; text-align: center; }
  .station-sub { font-family: "IBM Plex Mono", monospace; font-size: 10.5px; color: var(--text-dim); opacity: 0.7; }

  .track { flex: 1; height: 2px; background: var(--line); position: relative; margin: 0 -2px; align-self: flex-start; margin-top: 6px; }
  .track .pulse {
    position: absolute; top: -3px; width: 8px; height: 8px; border-radius: 50%;
    background: var(--teal); box-shadow: 0 0 8px rgba(79,201,184,0.7);
    animation: travel 3.2s linear infinite;
  }
  .track.right .pulse { animation-delay: 1.6s; }

  @keyframes travel {
    0% { left: 0%; opacity: 0; }
    8% { opacity: 1; }
    92% { opacity: 1; }
    100% { left: calc(100% - 8px); opacity: 0; }
  }
  @keyframes breathe {
    0%, 100% { transform: scale(0.85); opacity: 0.6; }
    50% { transform: scale(1.35); opacity: 0; }
  }
  @keyframes fadeIn {
    from { opacity: 0; transform: translateY(-4px); }
    to { opacity: 1; transform: translateY(0); }
  }

  .panel {
    background: var(--surface); border: 1px solid var(--line); border-radius: 14px;
    padding: 24px; margin-bottom: 16px;
  }
  .figures { display: flex; align-items: baseline; gap: 14px; flex-wrap: wrap; margin-bottom: 4px; }
  .figures .big { font-family: "Space Grotesk", sans-serif; font-weight: 700; font-size: 40px; line-height: 1; font-variant-numeric: tabular-nums; }
  .figures .of { color: var(--text-dim); font-size: 14px; }
  .state-label { font-size: 13px; color: var(--good); font-weight: 500; margin: 4px 0 20px; transition: color 0.4s ease; }

  .gauge { display: flex; gap: 3px; margin-bottom: 10px; }
  .seg { flex: 1; height: 20px; border-radius: 2px; background: var(--bg-2); border: 1px solid var(--line); transition: background 0.3s ease, border-color 0.3s ease; }
  .seg.on { border-color: transparent; }

  .stats { display: flex; gap: 24px; margin-top: 18px; flex-wrap: wrap; }
  .stat .num { font-family: "IBM Plex Mono", monospace; font-size: 15px; font-weight: 500; font-variant-numeric: tabular-nums; }
  .stat .lbl { font-size: 11px; color: var(--text-dim); text-transform: uppercase; letter-spacing: 0.06em; margin-top: 2px; }

  .note {
    margin: 18px 0 0; font-size: 12.5px; color: var(--warn);
    background: var(--warn-bg); border-radius: 8px; padding: 10px 12px 10px 34px;
    position: relative;
  }
  .note i {
    position: absolute; left: 12px; top: 9px; width: 15px; height: 15px; border-radius: 50%;
    background: var(--warn); color: var(--bg); font-style: normal; font-weight: 700; font-size: 10px;
    display: flex; align-items: center; justify-content: center;
  }

  .feed-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 14px; }
  .feed-head h2 { font-family: "Space Grotesk", sans-serif; font-size: 14px; font-weight: 600; margin: 0; }
  .live-tag {
    display: inline-flex; align-items: center; gap: 6px; font-size: 10.5px; color: var(--teal);
    text-transform: uppercase; letter-spacing: 0.08em; font-weight: 600;
  }
  .live-tag .pip { background: var(--teal); }
  .live-tag .pip::after { border-color: var(--teal); }

  .feed { display: flex; flex-direction: column; gap: 6px; min-height: 40px; }
  .feed-empty { color: var(--text-dim); font-size: 12.5px; padding: 14px 2px; }
  .feed-row {
    display: grid; grid-template-columns: 52px 1fr auto auto; align-items: center; gap: 10px;
    padding: 8px 10px; border-radius: 8px; background: var(--surface-2);
    font-family: "IBM Plex Mono", monospace; font-size: 12px;
    animation: fadeIn 0.35s ease;
  }
  .feed-row .method { color: var(--teal); font-weight: 600; }
  .feed-row .path { color: var(--text); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .feed-row .status { font-weight: 600; text-align: right; }
  .feed-row .status.ok { color: var(--good); }
  .feed-row .status.warn { color: var(--warn); }
  .feed-row .status.err { color: var(--danger); }
  .feed-row .ago { color: var(--text-dim); font-size: 11px; text-align: right; white-space: nowrap; }

  .foot { text-align: center; font-size: 11.5px; color: var(--text-dim); margin-top: 22px; }

  @media (prefers-reduced-motion: reduce) {
    .track .pulse, .pip::after { animation: none; }
    .track .pulse { left: 46%; opacity: 1; }
    .feed-row { animation: none; }
  }
  @media (max-width: 480px) {
    .station { width: 64px; }
    .station-sub { display: none; }
    .figures .big { font-size: 32px; }
    .stats { gap: 16px; }
    .feed-row { grid-template-columns: 40px 1fr auto; }
    .feed-row .ago { display: none; }
  }
</style>
</head>
<body>
  <div class="sheet">
    <div class="top">
      <div class="id">
        <span class="mark">andro-cfw</span>
        <span class="host">${workerHost}</span>
      </div>
      <span class="pill" id="statusPill"><span class="pip"></span><span id="statusLabel">Flowing freely</span></span>
    </div>

    <div class="transit">
      <div class="stations">
        <div class="station">
          <div class="node"></div>
          <div class="station-label">Your bot</div>
        </div>
        <div class="track"><div class="pulse"></div></div>
        <div class="station edge">
          <div class="node hub">☁</div>
          <div class="station-label">Cloudflare edge</div>
          <div class="station-sub">${colo || "auto"}</div>
        </div>
        <div class="track right"><div class="pulse"></div></div>
        <div class="station">
          <div class="node"></div>
          <div class="station-label">Telegram</div>
        </div>
      </div>
    </div>

    <div class="panel">
      <div class="figures">
        <span class="big" id="figCount">${usage.count.toLocaleString()}</span>
        <span class="of">of ${DAILY_QUOTA.toLocaleString()} requests today</span>
      </div>
      <div class="state-label" id="stateLabel">Flowing freely · ${percent.toFixed(1)}% of daily quota used</div>

      <div class="gauge" id="gauge">${Array.from({ length: segmentCount }, (_, i) => `<span class="seg" data-i="${i}"></span>`).join("")}</div>

      <div class="stats">
        <div class="stat">
          <div class="num" id="statRemaining">${remaining.toLocaleString()}</div>
          <div class="lbl">Remaining</div>
        </div>
        <div class="stat">
          <div class="num" id="statResetIn">${resetIn}</div>
          <div class="lbl">Until reset</div>
        </div>
        <div class="stat">
          <div class="num">00:00</div>
          <div class="lbl">Reset time (UTC)</div>
        </div>
      </div>

      ${usageNote}
    </div>

    <div class="panel">
      <div class="feed-head">
        <h2>Live requests</h2>
        <span class="live-tag"><span class="pip"></span>Auto-updating</span>
      </div>
      <div class="feed" id="feed"><div class="feed-empty">Waiting for the next request to pass through…</div></div>
    </div>

    <p class="foot" id="foot">Reading refreshed ${new Date().toISOString().replace("T", " ").slice(0, 19)} UTC · quota resets daily at 00:00 UTC</p>
  </div>

<script>
(function () {
  var DAILY_QUOTA = ${DAILY_QUOTA};
  var SEGMENTS = ${segmentCount};
  var state = ${JSON.stringify(initialState)};

  function statusClass(s) {
    if (s >= 500) return "err";
    if (s >= 400) return "warn";
    return "ok";
  }

  function timeAgo(ms) {
    var s = Math.max(0, Math.round((Date.now() - ms) / 1000));
    if (s < 2) return "just now";
    if (s < 60) return s + "s ago";
    var m = Math.floor(s / 60);
    if (m < 60) return m + "m ago";
    var h = Math.floor(m / 60);
    return h + "h ago";
  }

  function render() {
    var percent = Math.min(100, (state.count / DAILY_QUOTA) * 100);
    var remaining = Math.max(0, DAILY_QUOTA - state.count);

    document.getElementById("figCount").textContent = state.count.toLocaleString();
    document.getElementById("statRemaining").textContent = remaining.toLocaleString();

    var color = "good", label = "Flowing freely";
    if (percent >= 90) { color = "danger"; label = "Near daily limit"; }
    else if (percent >= 60) { color = "warn"; label = "Steady traffic"; }

    var pill = document.getElementById("statusPill");
    pill.style.background = "var(--" + color + "-bg)";
    pill.style.color = "var(--" + color + ")";
    document.getElementById("statusLabel").textContent = label;
    var stateLabelEl = document.getElementById("stateLabel");
    stateLabelEl.style.color = "var(--" + color + ")";
    stateLabelEl.textContent = label + " · " + percent.toFixed(1) + "% of daily quota used";

    var filled = Math.round((percent / 100) * SEGMENTS);
    var segs = document.querySelectorAll("#gauge .seg");
    segs.forEach(function (seg, i) {
      if (i < filled) {
        seg.classList.add("on");
        seg.style.background = "var(--" + color + ")";
      } else {
        seg.classList.remove("on");
        seg.style.background = "";
      }
    });

    var feed = document.getElementById("feed");
    if (!state.recent || state.recent.length === 0) {
      feed.innerHTML = '<div class="feed-empty">Waiting for the next request to pass through…</div>';
    } else {
      feed.innerHTML = state.recent.map(function (r) {
        return '<div class="feed-row">' +
          '<span class="method">' + r.m + '</span>' +
          '<span class="path" title="' + r.p + '">' + r.p + '</span>' +
          '<span class="status ' + statusClass(r.s) + '">' + r.s + '</span>' +
          '<span class="ago">' + timeAgo(r.t) + '</span>' +
        '</div>';
      }).join("");
    }
  }

  function tickClock() {
    // Re-render just the relative "Xs ago" labels every second, cheaply.
    var agos = document.querySelectorAll(".feed-row .ago");
    if (!state.recent) return;
    agos.forEach(function (el, i) {
      if (state.recent[i]) el.textContent = timeAgo(state.recent[i].t);
    });
  }

  async function poll() {
    try {
      var res = await fetch("/api/usage", { headers: { Accept: "application/json" } });
      if (!res.ok) return;
      var data = await res.json();
      state.count = data.count;
      state.recent = data.recent || [];
      document.getElementById("foot").textContent =
        "Reading refreshed " + new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC · quota resets daily at 00:00 UTC";
      render();
    } catch (e) {
      // Silent -- keep showing the last good reading.
    }
  }

  render();
  setInterval(poll, 4000);
  setInterval(tickClock, 1000);
})();
</script>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const startedAt = Date.now();

    // 1. Handle CORS preflight OPTIONS requests
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: CORS_HEADERS,
      });
    }

    // 2. Root endpoint: dashboard for browsers, plain-text health check otherwise
    if (url.pathname === "/" || url.pathname === "") {
      const accept = request.headers.get("Accept") || "";
      if (request.method === "GET" && accept.includes("text/html")) {
        const usage = await getUsageSnapshot(env);
        const colo = (request as any).cf?.colo as string | undefined;
        const html = renderDashboard(url.host, usage, colo);
        return new Response(html, {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8", ...CORS_HEADERS },
        });
      }
      return new Response("andro-cfw proxy & serverless engine is running.", {
        status: 200,
        headers: { "Content-Type": "text/plain", ...CORS_HEADERS },
      });
    }

    // 2b. Lightweight JSON endpoint the dashboard polls for live numbers +
    // the recent-requests feed. Not counted/logged itself.
    if (url.pathname === "/api/usage" && request.method === "GET") {
      const usage = await getUsageSnapshot(env);
      return new Response(
        JSON.stringify({ count: usage.count, dailyQuota: DAILY_QUOTA, recent: usage.recent, available: usage.available }),
        { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...CORS_HEADERS } }
      );
    }

    // 3. Serverless Webhook Handler (POST /webhook, /webhook?token=..., /webhook/:token)
    let response: Response;
    let statusForLog = 200;

    if (request.method === "POST" && url.pathname.includes("/webhook")) {
      // Optional Secret Token verification if configured
      if (env.SECRET_TOKEN) {
        const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (receivedSecret !== env.SECRET_TOKEN) {
          statusForLog = 401;
          response = new Response("Unauthorized", { status: 401 });
          await recordRequest(env, ctx, {
            t: startedAt,
            m: request.method,
            p: redactPath(url.pathname + url.search),
            s: statusForLog,
            d: Date.now() - startedAt,
          });
          return response;
        }
      }

      try {
        let token = url.searchParams.get("token") || env.BOT_TOKEN;
        if (!token) {
          const parts = url.pathname.split("/").filter(Boolean);
          const idx = parts.indexOf("webhook");
          if (idx !== -1 && parts.length > idx + 1) {
            token = parts[idx + 1];
          }
        }

        const update = (await request.json()) as any;

        // If a custom downstream webhook backend URL is configured, forward the update payload to it
        if (env.FORWARD_WEBHOOK_URL) {
          await fetch(env.FORWARD_WEBHOOK_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(update),
          });
        }

        if (update && update.message && update.message.text && token) {
          const chatId = update.message.chat.id;
          const text = update.message.text.trim();

          let replyText: string | null = null;

          if (text.startsWith("/start") || text.startsWith("/help")) {
            replyText =
              "🤖 *I'm Useless*\n\n" +
              "⚡ *Response Latency*: `~5 ms` (100% Serverless Edge)\n" +
              "🌐 *Host*: Cloudflare Worker\n" +
              "🔒 *Uptime*: 24/7 (No laptop/server required)";
          } else if (text.startsWith("/ping")) {
            replyText = "🏓 *Pong!* (Cloudflare Edge Latency: `< 5ms`)";
          } else if (text.startsWith("/status")) {
            replyText = "🟢 *Worker Status*: Healthy & Active\n🌐 *Region*: Cloudflare Anycast POP";
          } else if (text.startsWith("/echo ")) {
            replyText = `📢 ${text.slice(6)}`;
          }

          if (replyText) {
            const replyUrl = `${TELEGRAM_ORIGIN}/bot${token}/sendMessage`;
            await fetch(replyUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                chat_id: chatId,
                text: replyText,
                parse_mode: "Markdown",
              }),
            });
          }
        }
      } catch (err) {
        console.error("Webhook processing error:", err);
      }
      response = new Response("OK", { status: 200, headers: CORS_HEADERS });
    } else {
      // 4. Transparent Pass-through Reverse Proxy
      const targetUrl = TELEGRAM_ORIGIN + url.pathname + url.search;

      const init: RequestInit = {
        method: request.method,
        headers: request.headers,
        body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
        // @ts-ignore - required by Cloudflare Workers runtime for streaming bodies
        duplex: "half",
      };

      try {
        const upstreamResponse = await fetch(targetUrl, init);

        const responseHeaders = new Headers(upstreamResponse.headers);
        responseHeaders.set("Access-Control-Allow-Origin", "*");
        responseHeaders.set("X-Content-Type-Options", "nosniff");

        statusForLog = upstreamResponse.status;
        response = new Response(upstreamResponse.body, {
          status: upstreamResponse.status,
          statusText: upstreamResponse.statusText,
          headers: responseHeaders,
        });
      } catch (proxyErr) {
        console.error("Proxy error:", proxyErr);
        statusForLog = 502;
        response = new Response(
          JSON.stringify({ ok: false, error_code: 502, description: "Bad Gateway via andro-cfw proxy" }),
          { status: 502, headers: { "Content-Type": "application/json", ...CORS_HEADERS } }
        );
      }
    }

    await recordRequest(env, ctx, {
      t: startedAt,
      m: request.method,
      p: redactPath(url.pathname + url.search),
      s: statusForLog,
      d: Date.now() - startedAt,
    });

    return response;
  },
};
