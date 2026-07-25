/**
 * andro-cfw Telegram Bot API reverse proxy & serverless webhook engine.
 *
 * Provides multiple capabilities:
 * 1. Pass-through Reverse Proxy: Forwards requests unchanged to api.telegram.org.
 * 2. Serverless Webhook Engine: Handles Telegram updates directly at Cloudflare Edge.
 * 3. Live Usage Dashboard: Visiting the worker URL in a browser renders a
 *    real-time panel showing today's request count vs. the Cloudflare Workers
 *    Free plan daily quota (100,000 req/day) and time until the next reset.
 */

export interface Env {
  BOT_TOKEN?: string;
  SECRET_TOKEN?: string;
  FORWARD_WEBHOOK_URL?: string;
  USAGE_KV?: KVNamespace;
}

const TELEGRAM_ORIGIN = "https://api.telegram.org";
const DAILY_QUOTA = 100000; // Cloudflare Workers Free plan: 100k requests/day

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

async function recordRequest(env: Env, ctx: ExecutionContext): Promise<void> {
  if (!env.USAGE_KV) return;
  // Fire-and-forget: never let usage tracking slow down or break a real request.
  ctx.waitUntil(
    (async () => {
      try {
        const key = todayKey();
        const current = await env.USAGE_KV!.get(key);
        const count = (current ? parseInt(current, 10) : 0) + 1;
        await env.USAGE_KV!.put(key, String(count), { expirationTtl: 172800 }); // 2 days
      } catch {
        // KV write/read failures (e.g. free-tier write-rate limits) are
        // non-fatal -- the dashboard will simply show a slightly stale count.
      }
    })()
  );
}

async function getUsageSnapshot(env: Env): Promise<{ count: number; available: boolean }> {
  if (!env.USAGE_KV) return { count: 0, available: false };
  try {
    const raw = await env.USAGE_KV.get(todayKey());
    return { count: raw ? parseInt(raw, 10) : 0, available: true };
  } catch {
    return { count: 0, available: false };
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

function renderDashboard(workerHost: string, usage: { count: number; available: boolean }, colo?: string): string {
  const percent = Math.min(100, (usage.count / DAILY_QUOTA) * 100);
  const remaining = Math.max(0, DAILY_QUOTA - usage.count);
  const resetIn = formatDuration(msUntilNextUtcMidnight());

  let barColor = "#22c55e"; // green
  let statusLabel = "Healthy";
  if (percent >= 90) {
    barColor = "#ef4444"; // red
    statusLabel = "Near Limit";
  } else if (percent >= 60) {
    barColor = "#f59e0b"; // amber
    statusLabel = "Moderate Usage";
  }

  const usageNote = usage.available
    ? ""
    : `<div class="note">⚠️ Usage tracking storage (KV) is not bound to this worker, showing 0 as a placeholder.</div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>andro-cfw · Worker Dashboard</title>
<style>
  :root {
    --bg: #0b0f1a;
    --card: #131a2b;
    --card-border: #232c42;
    --text: #e7ecf7;
    --muted: #8b93ab;
    --accent: #38bdf8;
    --accent2: #a78bfa;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    min-height: 100vh;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, Arial, sans-serif;
    background: radial-gradient(1200px 600px at 15% -10%, rgba(56,189,248,0.18), transparent 60%),
                radial-gradient(1000px 500px at 100% 0%, rgba(167,139,250,0.14), transparent 55%),
                var(--bg);
    color: var(--text);
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 32px 16px;
  }
  .wrap { width: 100%; max-width: 720px; }
  .brand {
    display: flex;
    align-items: center;
    gap: 10px;
    margin-bottom: 18px;
  }
  .brand .logo {
    width: 34px; height: 34px; border-radius: 10px;
    background: linear-gradient(135deg, var(--accent), var(--accent2));
    display: flex; align-items: center; justify-content: center;
    font-size: 18px;
  }
  .brand h1 { font-size: 17px; margin: 0; font-weight: 700; letter-spacing: 0.2px; }
  .brand span { color: var(--muted); font-size: 12.5px; }

  .card {
    background: linear-gradient(180deg, var(--card), rgba(19,26,43,0.75));
    border: 1px solid var(--card-border);
    border-radius: 18px;
    padding: 26px;
    box-shadow: 0 20px 60px rgba(0,0,0,0.35);
    backdrop-filter: blur(6px);
  }
  .row { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; flex-wrap: wrap; }
  .title { font-size: 22px; font-weight: 800; margin: 0 0 4px; }
  .sub { color: var(--muted); font-size: 13px; margin: 0; word-break: break-all; }

  .badge {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 6px 12px; border-radius: 999px; font-size: 12.5px; font-weight: 700;
    background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.08);
    white-space: nowrap;
  }
  .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--dot, #22c55e); box-shadow: 0 0 10px var(--dot, #22c55e); }

  .metrics {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 12px;
    margin-top: 24px;
  }
  .metric {
    background: rgba(255,255,255,0.03);
    border: 1px solid rgba(255,255,255,0.06);
    border-radius: 14px;
    padding: 14px 16px;
  }
  .metric .label { color: var(--muted); font-size: 11.5px; text-transform: uppercase; letter-spacing: 0.06em; margin-bottom: 6px; }
  .metric .value { font-size: 20px; font-weight: 800; }

  .bar-wrap { margin-top: 26px; }
  .bar-head { display: flex; justify-content: space-between; font-size: 12.5px; color: var(--muted); margin-bottom: 8px; }
  .bar-track {
    width: 100%; height: 14px; border-radius: 999px;
    background: rgba(255,255,255,0.06);
    overflow: hidden;
    border: 1px solid rgba(255,255,255,0.06);
  }
  .bar-fill {
    height: 100%; border-radius: 999px;
    background: linear-gradient(90deg, var(--fill-a), var(--fill-b));
    transition: width 0.6s ease;
  }

  .note {
    margin-top: 18px; font-size: 12.5px; color: #fbbf24;
    background: rgba(251,191,36,0.08); border: 1px solid rgba(251,191,36,0.25);
    padding: 10px 12px; border-radius: 10px;
  }

  .footer { margin-top: 20px; text-align: center; color: var(--muted); font-size: 12px; }
  .footer a { color: var(--accent); text-decoration: none; }

  @media (max-width: 520px) {
    .metrics { grid-template-columns: 1fr 1fr; }
  }
</style>
</head>
<body>
  <div class="wrap">
    <div class="brand">
      <div class="logo">☁️</div>
      <div>
        <h1>andro-cfw</h1>
        <span>Cloudflare Worker Reverse Proxy &amp; Serverless Engine</span>
      </div>
    </div>

    <div class="card">
      <div class="row">
        <div>
          <p class="title">Worker Dashboard</p>
          <p class="sub">${workerHost}${colo ? ` · edge&nbsp;colo&nbsp;${colo}` : ""}</p>
        </div>
        <div class="badge" style="--dot:${barColor}"><span class="dot"></span>${statusLabel}</div>
      </div>

      <div class="metrics">
        <div class="metric">
          <div class="label">Used Today</div>
          <div class="value">${usage.count.toLocaleString()}</div>
        </div>
        <div class="metric">
          <div class="label">Remaining</div>
          <div class="value">${remaining.toLocaleString()}</div>
        </div>
        <div class="metric">
          <div class="label">Resets In</div>
          <div class="value">${resetIn}</div>
        </div>
      </div>

      <div class="bar-wrap">
        <div class="bar-head">
          <span>Daily Quota Usage</span>
          <span>${percent.toFixed(1)}% of ${DAILY_QUOTA.toLocaleString()} req/day</span>
        </div>
        <div class="bar-track">
          <div class="bar-fill" style="width:${percent.toFixed(2)}%; --fill-a:${barColor}; --fill-b:${barColor}cc;"></div>
        </div>
      </div>

      ${usageNote}
    </div>

    <div class="footer">
      Powered by <a href="https://github.com/" target="_blank" rel="noopener">andro-cfw</a> ·
      Quota resets automatically at 00:00 UTC · This panel updates on every page load
    </div>
  </div>
</body>
</html>`;
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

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

    // Track every non-dashboard request that actually hits the proxy/webhook.
    await recordRequest(env, ctx);

    // 3. Serverless Webhook Handler (POST /webhook, /webhook?token=..., /webhook/:token)
    if (request.method === "POST" && url.pathname.includes("/webhook")) {
      // Optional Secret Token verification if configured
      if (env.SECRET_TOKEN) {
        const receivedSecret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
        if (receivedSecret !== env.SECRET_TOKEN) {
          return new Response("Unauthorized", { status: 401 });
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
      return new Response("OK", { status: 200, headers: CORS_HEADERS });
    }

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

      return new Response(upstreamResponse.body, {
        status: upstreamResponse.status,
        statusText: upstreamResponse.statusText,
        headers: responseHeaders,
      });
    } catch (proxyErr) {
      console.error("Proxy error:", proxyErr);
      return new Response(JSON.stringify({ ok: false, error_code: 502, description: "Bad Gateway via andro-cfw proxy" }), {
        status: 502,
        headers: { "Content-Type": "application/json", ...CORS_HEADERS },
      });
    }
  },
};
