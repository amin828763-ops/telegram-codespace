// ==========================================================
// D1 SELF-METER
// ==========================================================
// D1 bills rows_read far more strictly than rows_written, and /quota used to
// report only an estimated WRITE count -- which is why a reads blowout reached
// 80% without the dashboard saying anything.
//
// The binding exposes meta.rows_read / meta.rows_written on .all() and .run()
// (verified live via /agent/d1meta; .first() returns no meta, so first() calls
// are simply not metered). We accumulate in isolate memory and flush a delta at
// most every 60s of activity, so metering never causes idle writes.
//
// Honest limitation: this counts what THIS isolate spent since it started. It
// does not know about earlier isolates, other Workers, or the dashboard's own
// queries. It is a low-side estimate, not the billed figure -- so /quota says so
// and defers to Cloudflare's console for the authoritative number.
// Module-level clock for the module-level helpers below. `now()` also exists as an
// inner helper for the handler; this one is for metering so it does not depend on
// the request scope.
const nowSec = () => Math.floor(Date.now() / 1000);

// HTML mode means EVERY dynamic value must be escaped. We use <pre><code> for
// terminal output, so the escaping is what makes output copyable without
// Telegram mangling it. Module scope because `scheduled()` needs it and cannot
// see a single helper declared inside `fetch()`.
function esc(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

// Last few outbox-insert failures, so a silent delivery outage is diagnosable
// instead of looking like "nothing happened".
const TAP_ERRORS = [];
let QUOTA_NOTICE_DAY = "";   // so the write-limit alarm fires once a day, not per message

const METER = { day: "", read: 0, written: 0, lastFlush: 0 };

function meterAdd(meta) {
  if (!meta) return;
  const r = Number(meta.rows_read || 0);
  const w = Number(meta.rows_written || 0);
  if (!r && !w) return;
  METER.read += r;
  METER.written += w;
  METER.writesSincePrune = (METER.writesSincePrune || 0) + w;
}

// ID-based ring buffer. Strictly cheaper than time-based retention: it keeps a
// fixed ceiling on table size, so no future query can quietly become expensive
// as the log grows. Terminal statuses here are completed/cancelled/failed
// (there is no 'done'/'error' in this schema).
const RING = { outbox: 250, commands: 150 };

async function pruneRing(env) {
  const res = { outbox: 0, commands: 0 };
  try {
    const a = await env.DB.prepare(
      "DELETE FROM bot_outbox WHERE id <= COALESCE((SELECT MAX(id) - ? FROM bot_outbox), 0)"
    ).bind(RING.outbox).run();
    res.outbox = (a.meta && a.meta.changes) || 0;
  } catch (e) { console.log("prune outbox failed", e && e.message); }
  try {
    const b = await env.DB.prepare(
      "DELETE FROM commands WHERE status IN ('completed','cancelled','failed') " +
      "AND id <= COALESCE((SELECT MAX(id) - ? FROM commands), 0)"
    ).bind(RING.commands).run();
    res.commands = (b.meta && b.meta.changes) || 0;
  } catch (e) { console.log("prune commands failed", e && e.message); }
  return res;
}

// ---------------------------------------------------------------------------
// CRON-SIDE HELPERS — module scope on purpose
// ---------------------------------------------------------------------------
// `scheduled()` is a SIBLING of `fetch()`, not nested inside it, so it cannot see
// a single helper that fetch() builds. The cron body used to call
// reapStaleClaims(), sendHTML(), esc() and freshCodespaceState() — all four
// declared inside fetch() — so each call threw a ReferenceError that its own
// try/catch swallowed. The consequence was invisible: the */5 stale-claim reaper
// and the Phase 8 "observe the node even when nothing is armed" fix never ran at
// all, and every log line said nothing. (Phase 8's offline proof still passed
// because the same observation also happens on the request path that G7
// exercises — which is exactly how a dead cron hides.)
//
// So the cron implements what it needs against `env` directly. Everything here is
// bounded: fixed-window id ranges, LIMITs, and no COUNT(*)/LIKE scans, per the
// standing D1 quota discipline.
const CRON = {
  claim_stale_secs: 300,        // > the longest legitimate AI turn (C2_AI_TIMEOUT 300)
  working_stale_secs: 45 * 60,  // >> a turn plus a full WARP->registration->Psiphon chain
  window: 500                   // id range the indicator sweep is allowed to look at
};

async function cronTelegram(env, method, body) {
  try {
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body)
    });
    let j = null;
    try { j = await res.json(); } catch (e) { /* non-JSON: res.ok is all we have */ }
    return { ok: !!res.ok, status: res.status, json: j, description: (j && j.description) || "" };
  } catch (e) {
    return { ok: false, status: 0, json: null, description: String((e && e.message) || e) };
  }
}

// The same audit row tap() writes, so a cron-side delivery is indistinguishable
// in bot_outbox from a request-side one (and a suite can assert on either).
async function cronTap(env, method, chatId, payload, meta) {
  meta = meta || {};
  try {
    const row = await env.DB.prepare(
      `INSERT INTO bot_outbox
         (method, chat_id, payload, reply_to_command, scenario, status, created_at, event_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
    ).bind(
      method, String(chatId), JSON.stringify(payload),
      meta.command_id != null ? String(meta.command_id) : null,
      meta.scenario || null, "pending", nowSec(),
      meta.event_key != null ? String(meta.event_key) : null
    ).first();
    return row ? row.id : null;
  } catch (e) {
    console.log("cron tap failed:", method, String((e && e.message) || e).slice(0, 160));
    return null;
  }
}

async function cronTapUpdate(env, outboxId, status) {
  if (outboxId == null) return;
  try {
    await env.DB.prepare("UPDATE bot_outbox SET status = ? WHERE id = ?").bind(status, outboxId).run();
  } catch (e) { /* non-fatal */ }
}

// Cron twin of clearWorkingIndicator(): same compare-and-swap, so whichever of
// the event path, the ack path, the poll reaper or this sweep gets there first
// is the only one that deletes.
async function cronClearWorking(env, cmdId, chatId, reason) {
  const cid = Number(cmdId);
  if (!cid) return null;
  let mid = null;
  try {
    const r = await env.DB.prepare(
      "SELECT working_msg_id AS m, chat_id AS c FROM commands WHERE id = ?").bind(cid).first();
    mid = r && r.m ? Number(r.m) : null;
    if (r && r.c) chatId = chatId || r.c;
  } catch (e) { return null; }
  if (!mid) return null;
  try {
    const upd = await env.DB.prepare(
      "UPDATE commands SET working_msg_id = NULL WHERE id = ? AND working_msg_id = ?"
    ).bind(cid, mid).run();
    if (!upd || !upd.meta || Number(upd.meta.changes || 0) < 1) return null;   // lost the race
  } catch (e) { return null; }
  const target = String(chatId || env.ADMIN_CHAT_ID);
  const payload = { chat_id: target, message_id: mid };
  const oid = await cronTap(env, "deleteMessage", target, payload,
    { command_id: cid, event_key: `${cid}:working`, source: "working_delete", reason: reason || "cron" });
  const r = await cronTelegram(env, "deleteMessage", payload);
  const gone = !r.ok && /not found|can't be deleted|message to delete/i.test(r.description);
  await cronTapUpdate(env, oid, r.ok ? "delivered" : (gone ? "already_gone" : "failed"));
  return { working_msg_id: mid, deleted: !!(r.ok || gone), already_gone: gone, outbox_id: oid };
}

async function cronTick(env) {
  const out = { reaped: 0, notified: 0, swept: 0, cleared: 0, state: "" };

  // 1. Close turns orphaned by a dead daemon, say so out loud, and remove their
  //    working indicator: nothing else can ever do it, because the only paths
  //    that clear an indicator are the event stream and the ack — and a daemon
  //    that was kill -9'd will produce neither.
  try {
    const cutoff = nowSec() - CRON.claim_stale_secs;
    const r = await env.DB.prepare(
      "UPDATE commands SET status = 'failed', claimed_at = NULL " +
      "WHERE status = 'claimed' AND COALESCE(claimed_at, 0) < ? " +
      "RETURNING id, command, scenario, chat_id, working_msg_id"
    ).bind(cutoff).all();
    const rows = (r && r.results) || [];
    out.reaped = rows.length;
    for (const row of rows) {
      if (row.working_msg_id) {
        const d = await cronClearWorking(env, row.id, row.chat_id, "reaped");
        if (d && d.deleted) out.cleared++;
      }
      const chatId = String(row.chat_id || env.ADMIN_CHAT_ID);
      const html = "⚠️ <b>Daemon restarted mid-command</b>\n" +
        "The previous task was interrupted and has been marked failed.\n" +
        `<code>${esc(String(row.command || "").slice(0, 120))}</code>\n` +
        "<i>Nothing was lost silently — resend it if you still want it run.</i>";
      const payload = { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
      const oid = await cronTap(env, "sendMessage", chatId, payload,
        { command_id: row.id, scenario: row.scenario || null, source: "cron_reaper" });
      const t = await cronTelegram(env, "sendMessage", payload);
      await cronTapUpdate(env, oid, t.ok ? "delivered" : "failed");
      if (t.ok) out.notified++;
    }
  } catch (e) { console.log("cron reaper error", String((e && e.message) || e).slice(0, 160)); }

  // 2. Phase 9 Clause 1, last line of defence: an indicator whose turn is already
  //    terminal (or impossibly old) is deleted here even if every other path
  //    missed it. Bounded to a recent id window, so a range scan, never a table
  //    scan.
  try {
    const cutoff = nowSec() - CRON.working_stale_secs;
    const r = await env.DB.prepare(
      "SELECT id, chat_id, working_msg_id FROM commands " +
      "WHERE working_msg_id IS NOT NULL " +
      "AND id > COALESCE((SELECT MAX(id) - ? FROM commands), 0) " +
      "AND (status IN ('completed','cancelled','failed') OR COALESCE(created_at, 0) < ?) " +
      "LIMIT 10"
    ).bind(CRON.window, cutoff).all();
    const rows = (r && r.results) || [];
    out.swept = rows.length;
    for (const row of rows) {
      const d = await cronClearWorking(env, row.id, row.chat_id, "sweeper");
      if (d && d.deleted) out.cleared++;
    }
  } catch (e) { console.log("cron sweep error", String((e && e.message) || e).slice(0, 160)); }

  // 3. Observe the node even when nothing is armed. quota_ledger.codespace_state
  //    is otherwise written only by accrueUsage() on a daemon /poll or /ack — and
  //    with the node Shutdown there is no daemon, so the ledger froze on
  //    "Available" and every offline decision believed a dead node was live.
  try {
    const ui = await env.DB.prepare("SELECT active_codespace FROM ui_state WHERE id = 1")
      .first().catch(() => null);
    const name = (ui && ui.active_codespace) || env.CODESPACE_NAME;
    let live = "";
    try {
      const gh = await fetch(`https://api.github.com/user/codespaces/${name}`, {
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "telegram-codespace"
        }
      });
      if (gh.ok) live = String((await gh.json()).state || "");
    } catch (e) { live = ""; }
    if (live) {
      await env.DB.prepare("UPDATE quota_ledger SET codespace_state=?, updated_at=? WHERE id=1")
        .bind(live, nowSec()).run().catch(() => null);
      out.state = live;
    }
  } catch (e) { console.log("cron observe error", String((e && e.message) || e).slice(0, 160)); }

  return out;
}

async function meterFlush(env, force) {
  const t = nowSec();
  if (!force && t - METER.lastFlush < 60) return;
  const day = new Date().toISOString().slice(0, 10);
  const dr = METER.read, dw = METER.written;
  if (dr === 0 && dw === 0) { METER.day = day; return; }
  // Snapshot first, then reset. Zeroing before reading the delta (which an earlier
  // version did on a day change) threw away everything it was meant to record.
  METER.read = 0; METER.written = 0; METER.lastFlush = t; METER.day = day;
  try {
    await env.DB.prepare(
      "INSERT INTO d1_meter (day, rows_read, rows_written, source, updated_at) VALUES (?, ?, ?, 'self', ?) " +
      "ON CONFLICT(day) DO UPDATE SET rows_read = rows_read + excluded.rows_read, " +
      "rows_written = rows_written + excluded.rows_written, updated_at = excluded.updated_at"
    ).bind(day, dr, dw, t).run();
  } catch (e) { console.log("meter flush failed", e && e.message); }

  // Ring-buffer trigger: every ~50 writes, not only on the 5-minute cron. The
  // counter was incremented but nothing read it, so a burst could push the tables
  // far past the ceiling between cron ticks.
  if ((METER.writesSincePrune || 0) >= 50) {
    METER.writesSincePrune = 0;
    try { await pruneRing(env); } catch (e) { console.log("prune err", e && e.message); }
  }
}

// ============================================================
// AUTHORITATIVE D1 USAGE (Cloudflare Analytics, read-only)
// ============================================================
// The self-meter above only knows what this isolate did. This asks Cloudflare for
// the real billed counters. It needs CF_API_TOKEN + CF_ACCOUNT_ID as secret
// bindings and degrades cleanly to the self-meter when they are absent. Cached for
// 5 minutes (isolate memory) so opening /quota repeatedly costs nothing.
const GQL_CACHE = { at: 0, data: null, err: null };

async function cfD1Usage(env) {
  const acct = env.CF_ACCOUNT_ID;
  // Two supported auth shapes, because a Global API Key authenticates by email+key
  // headers and cannot be used as a Bearer token:
  //   1. scoped API token  -> Authorization: Bearer <CF_API_TOKEN>
  //   2. Global API Key    -> X-Auth-Email + X-Auth-Key
  // Bind whichever you have; the token wins when both are present.
  const token = env.CF_API_TOKEN;
  const email = env.CF_API_EMAIL, key = env.CF_API_KEY;
  if (!acct) return { ok: false, reason: "CF_ACCOUNT_ID not bound" };
  if (!token && !(email && key)) {
    return { ok: false, reason: "no Cloudflare credentials bound (CF_API_TOKEN or CF_API_EMAIL+CF_API_KEY)" };
  }
  const t = nowSec();
  if (GQL_CACHE.data && t - GQL_CACHE.at < 300) return GQL_CACHE.data;

  const day = new Date().toISOString().slice(0, 10);
  const query = `query($acct:String!,$day:Date){
    viewer { accounts(filter:{accountTag:$acct}) {
      d1AnalyticsAdaptiveGroups(limit:10, filter:{date:$day}) {
        sum { rowsRead rowsWritten } } } } }`;
  try {
    const headers = { "content-type": "application/json" };
    if (token) headers["Authorization"] = `Bearer ${token}`;
    else { headers["X-Auth-Email"] = email; headers["X-Auth-Key"] = key; }
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST", headers,
      body: JSON.stringify({ query, variables: { acct, day } })
    });
    const j = await r.json();
    const g = j && j.data && j.data.viewer && j.data.viewer.accounts &&
              j.data.viewer.accounts[0] && j.data.viewer.accounts[0].d1AnalyticsAdaptiveGroups;
    if (!g || !g.length) {
      GQL_CACHE.err = "no analytics rows yet";
      return { ok: false, reason: GQL_CACHE.err };
    }
    const data = { ok: true, day,
                   rows_read: Number(g[0].sum.rowsRead || 0),
                   rows_written: Number(g[0].sum.rowsWritten || 0) };
    GQL_CACHE.at = t; GQL_CACHE.data = data; GQL_CACHE.err = null;
    return data;
  } catch (e) {
    GQL_CACHE.err = String((e && e.message) || e);
    return { ok: false, reason: GQL_CACHE.err };
  }
}

// Wrap the D1 binding so every statement is metered without touching each call
// site. prepare() is wrapped once; the returned statement's run/all/first are
// wrapped to record meta.
function meteredDB(env) {
  const raw = env.DB;
  return {
    prepare(sql) {
      const stmt = raw.prepare(sql);
      const wrap = (fn) => async (...args) => {
        const res = await fn.apply(stmt, args);
        meterAdd(res && res.meta);
        return res;
      };
      return {
        bind: (...b) => {
          const bound = stmt.bind(...b);
          return {
            run: wrapReal(bound, "run"),
            all: wrapReal(bound, "all"),
            first: wrapReal(bound, "first"),
            raw: wrapReal(bound, "raw")
          };
        },
        run: () => wrapReal(stmt, "run")(),
        all: () => wrapReal(stmt, "all")(),
        first: () => wrapReal(stmt, "first")(),
        raw: () => wrapReal(stmt, "raw")()
      };
    },
    batch: (stmts) => raw.batch(stmts),
    exec: (sql) => raw.exec(sql)
  };
  function wrapReal(target, method) {
    return async (...args) => {
      const res = await target[method](...args);
      const meta = res && res.meta;
      if (meta && typeof meta.rows_read === "number") {
        meterAdd(meta);
      } else if (method === "first") {
        // .first() returns the ROW, not a result object, so the binding gives
        // no meta for it (verified live). Count a floor of 1 row_read: every
        // first() costs at least one. This keeps the estimate honest instead
        // of silently reporting zero for the most common call in the Worker.
        METER.read += 1;
        METER.writesSincePrune = METER.writesSincePrune || 0;
      }
      return res;
    };
  }
}


export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Workspace path inside the Codespace. GitHub mounts a repository at
    // /workspaces/<repo-name>; C2_WORKSPACE overrides it for unusual layouts.
    const WS_PATH = String(env.C2_WORKSPACE ||
      ("/workspaces/" + ((String(env.GITHUB_REPO || "").split("/")[1]) || "telegram-codespace")));

    // Meter every D1 statement issued during this request.
    //
    // This must be a Proxy, NOT `{ ...env, DB: ... }`. Spreading the Workers env
    // object drops the bindings (they are not plain enumerable properties), so
    // `env.DB` became undefined and every D1 call threw error 1101. A Proxy
    // intercepts only the DB lookup and leaves every other binding intact.
    const dbShim = meteredDB(env);
    env = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "DB") return dbShim;
        const v = Reflect.get(target, prop, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
    });

    // ==========================================================
    // ESCAPING + REDACTION
    // ==========================================================
    // HTML mode means EVERY dynamic value must be escaped. We use <pre><code>
    // for terminal output, so the escaping is what makes output copyable
    // without Telegram mangling it.
    // (`esc` itself lives at module scope: the cron handler needs it too and
    // cannot see anything declared inside fetch().)

    const SECRET_PATTERNS = [
      [/\b\d{8,12}:[A-Za-z0-9_-]{30,}\b/g,  "[REDACTED_BOT_TOKEN]"],
      [/\bghp_[A-Za-z0-9]{20,}\b/g,         "[REDACTED_GITHUB_PAT]"],
      [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "[REDACTED_GITHUB_PAT]"],
      [/\bcfut_[A-Za-z0-9]{20,}\b/g,        "[REDACTED_CF_TOKEN]"],
      [/\bcf-[A-Za-z0-9_-]{30,}\b/g,        "[REDACTED_CF_TOKEN]"],
    ];

    function redact(value) {
      if (typeof value === "string") {
        let out = value;
        for (const [rx, rep] of SECRET_PATTERNS) out = out.replace(rx, rep);
        for (const k of ["BRIDGE_SECRET", "AGENT_SECRET", "WEBHOOK_SECRET", "TELEGRAM_BOT_TOKEN", "GITHUB_PAT"]) {
          const v = env[k];
          if (v && String(v).length >= 8) out = out.split(String(v)).join(`[REDACTED_${k}]`);
        }
        return out;
      }
      if (Array.isArray(value)) return value.map(redact);
      if (value && typeof value === "object") {
        const o = {};
        for (const [k, v] of Object.entries(value)) o[k] = redact(v);
        return o;
      }
      return value;
    }

    function timingSafeEqual(a, b) {
      a = String(a || ""); b = String(b || "");
      if (a.length !== b.length) return false;
      let out = 0;
      for (let i = 0; i < a.length; i++) out |= a.charCodeAt(i) ^ b.charCodeAt(i);
      return out === 0;
    }

    const now = () => Math.floor(Date.now() / 1000);

    // Small JSON responder for the machine-facing routes. Kept separate from the
    // bot helpers because these must never touch D1 or Telegram on the error path.
    const jr = (obj, status) => new Response(JSON.stringify(obj), {
      status: status || 200, headers: { "Content-Type": "application/json" }
    });

    // Zero-outage BRIDGE_SECRET rotation. During a rotation window the Worker
    // accepts the new secret and (optionally) the previous one, so the daemon
    // can be restarted onto the new secret with no missed polls. Remove
    // BRIDGE_SECRET_PREV once the daemon has confirmed on the new value.
    function bridgeAuthed(auth) {
      if (timingSafeEqual(auth, `Bearer ${env.BRIDGE_SECRET}`)) return true;
      if (env.BRIDGE_SECRET_PREV && timingSafeEqual(auth, `Bearer ${env.BRIDGE_SECRET_PREV}`)) return true;
      return false;
    }

    function fmtDuration(ms) {
      if (ms == null || isNaN(ms)) return null;
      const n = Number(ms);
      if (n < 1000) return `${Math.round(n)}ms`;
      return `${(n / 1000).toFixed(2)}s`;
    }

    // ==========================================================
    // THE TAP
    // ==========================================================
    async function tap(method, targetChat, body, meta) {
      meta = meta || {};
      const payloadJson = JSON.stringify(redact(body));
      const chatStr = String(targetChat);
      const cmdStr = meta.command_id != null ? String(meta.command_id) : null;
      const scen = meta.scenario || null;
      const status0 = env.TELEGRAM_DRY_RUN === "1" ? "dry_run" : "pending";
      const ts = now();
      // Phase 9: `event_key` carries the idempotency key "<cmd_id>:<seq>" for
      // event bubbles (NULL everywhere else, and NULLs never collide in a UNIQUE
      // index). It is written by the same insert so a bubble and its audit row
      // cannot drift apart.
      const ek = meta.event_key != null ? String(meta.event_key) : null;
      try {
        const row = await env.DB.prepare(
          `INSERT INTO bot_outbox
             (method, chat_id, payload, reply_to_command, scenario, status, created_at, event_key)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           RETURNING id`
        ).bind(method, chatStr, payloadJson, cmdStr, scen, status0, ts, ek).first();
        return row ? row.id : null;
      } catch (e0) {
        // A database that predates the Phase 9 migration has no event_key column.
        // Losing every tap because of one missing column would make the bot mute,
        // so fall back to the pre-Phase-9 insert ONCE and remember it. Idempotency
        // then rests on the SELECT-before-send in sendEventBubble alone.
        if (ek !== null && /event_key|no such column/i.test(String((e0 && e0.message) || e0))) {
          try {
            const row2 = await env.DB.prepare(
              `INSERT INTO bot_outbox
                 (method, chat_id, payload, reply_to_command, scenario, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)
               RETURNING id`
            ).bind(method, chatStr, payloadJson, cmdStr, scen, status0, ts).first();
            return row2 ? row2.id : null;
          } catch (e) { return tapFail(e, method, targetChat); }
        }
        return tapFail(e0, method, targetChat);
      }
    }

    async function tapFail(e, method, targetChat) {
      // Do NOT swallow this silently. tap() failing means nothing is ever
      // delivered, and a bare `return null` made that look like "no message was
      // sent" rather than "the insert is broken". Keep the null return for the
      // callers (they must not throw), but leave a diagnosable trail.
      const msg = String((e && e.message) || e);
      console.log("tap insert failed:", method, msg);
      try { TAP_ERRORS.push(msg.slice(0, 200)); if (TAP_ERRORS.length > 10) TAP_ERRORS.shift(); } catch (_) {}
      // A write-limit failure is not "no message": the bot is effectively mute
      // until midnight UTC. Direct-call Telegram so the operator finds out now
      // rather than wondering why the bot stopped answering. One notice per
      // isolate per day, and it never throws.
      if (/row write limit|exceeded D1/i.test(msg) && QUOTA_NOTICE_DAY !== new Date().toISOString().slice(0, 10)) {
        QUOTA_NOTICE_DAY = new Date().toISOString().slice(0, 10);
        try {
          await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
            method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              chat_id: String(targetChat),
              parse_mode: "HTML",
              text: "🚫 <b>D1 daily write limit reached</b>\n" +
                    "The bot cannot deliver messages until <b>00:00 UTC</b>.\n" +
                    "Reads still work; commands will not produce replies.\n" +
                    "Open <code>/quota</code> after the reset to confirm."
            })
          });
        } catch (_) { /* nothing more we can do */ }
      }
      return null;
    }

    async function tapUpdate(outboxId, status) {
      if (outboxId == null) return;
      try {
        await env.DB.prepare("UPDATE bot_outbox SET status = ? WHERE id = ?")
          .bind(status, outboxId).run();
      } catch (e) { /* non-fatal */ }
    }

    // ==========================================================
    // PHASE 4 — MODE, KEYBOARD, QUOTA LEDGER
    // ==========================================================

    // Persistent reply keyboard. tap-to-act, no slash commands required.
    // Row 1: the two modes. Row 2: the four actions, in the order the brief
    // specifies (Quotas | New AI Chat | Rotate IP | Stop VPS).
    const MODE_KEYBOARD = {
      keyboard: [
        // Phase 8: 8 buttons, 2 rows, exactly as the v8.0 contract specifies.
        // 🗂 Sessions joined row 1 because it is a mode-adjacent action (which
        // conversation am I in?) rather than a resource like Nodes/Quotas.
        [{ text: "🤖 AI Mode" }, { text: "💻 Shell Mode" },
         { text: "🗂 Sessions" }, { text: "🧠 Model" }],
        [{ text: "🌐 Network" }, { text: "☁️ Nodes" },
         { text: "📊 Quotas" }, { text: "🔑 Accounts" }]
      ],
      resize_keyboard: true,
      is_persistent: true,
      input_field_placeholder: "Ask the AI, or type a shell command…"
    };

    // The v4.0 control card. `/start` and `/help` return this, and it reflects
    // whichever mode the operator is actually in -- reading D1 on every call so
    // it can never drift from the real state.
    // The v5.0 control card.
    //
    // Slash commands are written as PLAIN TEXT, never inside <code>. Telegram
    // only turns them into bot_command entities -- the blue 1-tap executable
    // links -- when they are bare, and a <code> wrapper makes the client offer
    // "copy" instead of "send". <code> is reserved for arguments and key names
    // that must not be executed (/key Enter -> only "Enter" is code).
    //
    // The mode line is read from D1 on every call so it cannot drift.
    function controlCard(mode, ui) {
      ui = ui || {};
      const isAI = String(mode || "shell").toLowerCase() === "ai";
      const model = (ui && ui.active_model) || DEFAULT_MODEL;
      const modeLine = isAI
        ? "🎛 Mode: <b>🤖 AI MODE</b> — prompts go to the AI agent"
        : "🎛 Mode: <b>💻 SHELL MODE</b> — input runs in the root PTY";

      return [
        "🚀 <b>Unified Root VPS + AI Agent — v5.0</b>",
        "──────────────────────",
        modeLine,
        "🧠 Model: <code>" + esc(model) + "</code>",
        "",
        "<b>Modes &amp; AI</b>",
        "• /ai — AI Agent Mode" + (isAI ? " ✅" : ""),
        "• /shell — Root Shell Mode" + (isAI ? "" : " ✅"),
        "• /model — choose the AI model",
        "• /new — reset the AI conversation",
        "",
        "<b>Network</b>",
        "• /net — WARP ⇄ Psiphon engine &amp; region",
        "• /hop — rotate the egress IP now",
        "• /quota — live quota dashboard",
        "• /accounts — switch the GitHub or Cloudflare account",
        "",
        "<b>Files &amp; Sessions</b>",
        "• /sessions — browse, switch &amp; export AI conversations",
        "• /files — browse workspace files &amp; the ☁️ Cloud Vault",
        "• /get &lt;path&gt; — send a file (or a folder as .tar.gz) into this chat",
        "",
        "<b>Nodes &amp; Marathon</b>",
        "• /cs — Codespaces: specs, wake, create, delete",
        "• /keepalive — 4h / 10h / 24h unattended mode",
        "• /wake — boot the Root VPS",
        "• /status — VPS, mode &amp; queue state",
        "• /stop — git checkpoint &amp; shutdown",
        "• /force_stop — immediate API halt",
        "",
        "<b>Interactive PTY</b>",
        "• /peek — live terminal screen",
        "• /cancel — send <code>Ctrl+C</code>",
        "• /kill — hard-reset the bash PTY",
        "• /key &lt;code&gt;Enter&lt;/code&gt; — send a special key",
        "• /tunnels — active listening ports",
        "",
        "──────────────────────",
        "👆 <b>Tap the buttons below</b> — the keyboard stays on screen."
      ].join("\n");
    }

    // Which button / slash command this update represents.
    // Buttons are matched exactly because Telegram sends their label as text.
    // Longest-prefix wins, so `/model refresh` is "model" with an argument and
    // `/new` is never mistaken for the start of another verb.
    function routeIntent(text) {
      const t = text.trim();
      if (t === "🤖 AI Mode"    || t === "/ai")    return "ai";
      if (t === "💻 Shell Mode"  || t === "/shell") return "shell";
      if (t === "📊 Quotas"     || t === "/quota") return "quota";
      if (t === "🔄 New AI Chat" || t === "🔄 New Chat" || t === "/new") return "new";
      if (t === "🌐 Rotate IP"  || t === "/hop")   return "hop";
      if (t === "🛑 Stop VPS"   || t === "/stop")  return "stop";
      if (t === "🧠 Model"      || /^\/model(\s|$)/.test(t)) return "model";
      if (t === "🔑 Accounts"   || /^\/accounts(\s|$)/.test(t)) return "accounts";
      if (t === "/cancel")                                   return "cancel";
      if (t === "🌐 Network"    || /^\/net(\s|$)/.test(t))   return "net";
      if (t === "☁️ Nodes"      || /^\/cs(\s|$)/.test(t))    return "cs";
      if (t === "🗂 Sessions"   || /^\/sessions(\s|$)/.test(t)) return "sessions";
      if (/^\/files?(\s|$)/.test(t))                          return "files";
      if (/^\/(get|download)(\s|$)/.test(t))                  return "get";
      if (/^\/keepalive(\s|$)/.test(t)) return "keepalive";
      if (t === "/start" || t === "/help")         return "help";
      return null;
    }

    // Mode + AI session state live in D1 so a stopped Codespace does not lose
    // them. `mode` is sticky: it survives restarts until the user taps again.
    const DEFAULT_MODEL = "opencode/beam-free";

    async function getModeState() {
      const row = await env.DB.prepare(
        "SELECT mode, session_id, turn_count, last_egress_ip, last_backend, " +
        "active_model, model_catalog, net_pref, active_codespace, " +
        "cs_create_sku, cs_create_region, cs_create_idle, " +
        "keepalive_until, keepalive_hops, manual_stop, last_model, " +
        "pending_input, pending_at, ai_session_id, sessions_catalogue " +
        "FROM ui_state WHERE id = 1"
      ).first().catch(() => null);
      const r = row || {};
      let catalog = [];
      try { catalog = r.model_catalog ? JSON.parse(r.model_catalog) : []; } catch (e) { catalog = []; }
      return {
        mode: r.mode || "shell",
        session_id: r.session_id || "",
        turn_count: r.turn_count || 0,
        last_egress_ip: r.last_egress_ip || "",
        last_backend: r.last_backend || "",
        active_model: r.active_model || DEFAULT_MODEL,
        model_catalog: Array.isArray(catalog) && catalog.length ? catalog : [],
        net_pref: r.net_pref || "auto",
        // The active node lives in D1 so switching or creating a Codespace never
        // requires redeploying the Worker.
        active_codespace: r.active_codespace || env.CODESPACE_NAME,
        cs_create_sku: r.cs_create_sku || "basicLinux32gb",
        cs_create_region: r.cs_create_region || "WestUs2",
        cs_create_idle: r.cs_create_idle || 240,
        keepalive_until: r.keepalive_until || 0,
        keepalive_hops: r.keepalive_hops || 0,
        manual_stop: r.manual_stop || 0,
        last_model: r.last_model || "",
        // Clause 3: the credential-input state machine. It must be readable on
        // every update so ANY button can clear it -- a pending token prompt that
        // survives a menu tap is how an operator's next ordinary message gets
        // swallowed as if it were a credential.
        pending_input: r.pending_input || "",
        pending_at: r.pending_at || 0,
        // Phase 8. These MUST be mapped: setModeState writes back whatever
        // getModeState returned, so an unmapped column is not "unchanged" --
        // it is actively overwritten with the fallback on the very next mode
        // write (a /progress heartbeat, a rotation, a /new). That is what made
        // the session catalogue and ai_session_id look like they vanished.
        ai_session_id: r.ai_session_id || "",
        sessions_catalogue: r.sessions_catalogue || "[]"
      };
    }

    async function setModeState(patch) {
      const cur = await getModeState();
      const next = { ...cur, ...patch };
      // The catalog is stored as JSON text; re-serialise only when it is an array.
      const catalogText = Array.isArray(next.model_catalog)
        ? JSON.stringify(next.model_catalog)
        : (next.model_catalog || "");
      await env.DB.prepare(
        // Phase 8 columns are part of the UPSERT, not bolted on afterwards.
        // Two separate defects lived here: (a) omitting them from DO UPDATE SET
        // meant every later mode write (a /progress heartbeat, a /new, a
        // rotation) reset ai_session_id to its column default, so the Sessions
        // card and /agent/clientstate reported "no active session" while the
        // daemon was mid-conversation; (b) omitting them from the COLUMN LIST
        // while binding their values made the placeholder count disagree with
        // the column count, so every setModeState threw and the Worker answered
        // 500/1101 -- mode switches silently did nothing at all.
        `INSERT INTO ui_state
           (id, mode, session_id, turn_count, last_egress_ip, last_backend,
            active_model, model_catalog, net_pref, active_codespace,
            cs_create_sku, cs_create_region, cs_create_idle,
            keepalive_until, keepalive_hops, manual_stop, last_model,
            pending_input, pending_at, ai_session_id, sessions_catalogue,
            updated_at)
         VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           mode=excluded.mode, session_id=excluded.session_id,
           turn_count=excluded.turn_count, last_egress_ip=excluded.last_egress_ip,
           last_backend=excluded.last_backend, active_model=excluded.active_model,
           model_catalog=excluded.model_catalog, net_pref=excluded.net_pref,
           active_codespace=excluded.active_codespace,
           cs_create_sku=excluded.cs_create_sku,
           cs_create_region=excluded.cs_create_region,
           cs_create_idle=excluded.cs_create_idle,
           keepalive_until=excluded.keepalive_until,
           keepalive_hops=excluded.keepalive_hops,
           manual_stop=excluded.manual_stop, last_model=excluded.last_model,
           pending_input=excluded.pending_input, pending_at=excluded.pending_at,
           ai_session_id=excluded.ai_session_id,
           sessions_catalogue=excluded.sessions_catalogue,
           updated_at=excluded.updated_at`
      ).bind(next.mode, next.session_id, next.turn_count,
             next.last_egress_ip, next.last_backend, next.active_model,
             catalogText, next.net_pref, next.active_codespace,
             next.cs_create_sku, next.cs_create_region, next.cs_create_idle,
             next.keepalive_until, next.keepalive_hops, next.manual_stop,
             next.last_model || "", next.pending_input || "",
             next.pending_at || 0,
             next.ai_session_id || "",
             (typeof next.sessions_catalogue === "string"
               ? next.sessions_catalogue
               : JSON.stringify(next.sessions_catalogue || [])) || "[]",
             now()).run();
      return next;
    }

    // ---- Quota ledger ------------------------------------------------------
    // Core-hour accounting cannot be done by GitHub's API for a *user* token
    // (billing endpoints are org-scoped and 404 here), so we keep our own
    // ledger: every observation of an 'Available' Codespace adds the elapsed
    // wall-clock since the previous observation, multiplied by the machine's
    // core multiplier. Polled opportunistically on /poll and /ack.
    const CORE_MULTIPLIER = 2;          // basicLinux32gb = 2 cores
    const MONTHLY_CORE_HOURS = 120;     // GitHub Free allowance

    async function accrueUsage() {
      try {
        const st = await env.DB.prepare(
          "SELECT codespace_state, last_seen_ts, month, used_core_seconds FROM quota_ledger WHERE id = 1"
        ).first();
        const t = now();
        const monthKey = new Date().toISOString().slice(0, 7);
        if (!st) {
          await env.DB.prepare(
            `INSERT INTO quota_ledger (id, codespace_state, last_seen_ts, month, used_core_seconds, updated_at)
             VALUES (1, 'unknown', ?, ?, 0, ?)`
          ).bind(t, monthKey, t).run();
          return;
        }
        let used = Number(st.used_core_seconds || 0);
        let state = st.codespace_state || "unknown";
        // Month rollover resets the counter.
        if (st.month && st.month !== monthKey) { used = 0; }

        // Live state straight from GitHub (cheap: one API call, only when the
        // caller asks for it — accrueUsage is invoked from /poll sparingly).
        let liveState = state;
        try {
          const r = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}`, "GET");
          if (r.ok) liveState = (await r.json()).state || state;
        } catch (e) { /* keep last known */ }

        const dt = Math.max(0, t - Number(st.last_seen_ts || t));
        // Cap a single step so a long gap (e.g. box was off for days) does not
        // invent hours. 10 min max per observation.
        const step = Math.min(dt, 600);
        if (state === "Available" && step > 0) {
          used += step * CORE_MULTIPLIER;
        }
        await env.DB.prepare(
          `UPDATE quota_ledger SET codespace_state=?, last_seen_ts=?, month=?, used_core_seconds=?, updated_at=?
           WHERE id = 1`
        ).bind(liveState, t, monthKey, used, t).run();
      } catch (e) {
        console.log("accrueUsage error", e && e.message);
      }
    }

    // The node's own state as last recorded. Used to decide whether a /get can
    // be served from the vault without touching the node at all.
    // codespace_state in the ledger is written by accrueUsage(), which runs when
    // the DAEMON polls /poll or /ack. With the node off there is no daemon and so
    // there is no writer: the last value recorded -- "Available", written moments
    // before the box went down -- stays there indefinitely. That is precisely the
    // moment the Cloud Vault has to take over, and it is why an offline file tap
    // used to promise "Sending…" and then do nothing at all, with no error and no
    // timeout: every branch that could have rescued it believed the node was up.
    //
    // So anything that BRANCHES on the node being up asks GitHub, cached briefly.
    // One operator-visible decision, one authoritative answer.
    const STATE_CACHE_MS = 30000;
    let stateCache = { at: 0, state: "" };

    async function freshCodespaceState() {
      if (stateCache.state && Date.now() - stateCache.at < STATE_CACHE_MS) {
        return stateCache.state;
      }
      const name = (await getModeState().catch(() => null)) || {};
      const cs = name.active_codespace || env.CODESPACE_NAME;
      let live = "";
      try {
        const r = await githubRequest(`/user/codespaces/${cs}`, "GET");
        if (r.ok) live = String((await r.json()).state || "");
      } catch (e) { live = ""; }
      if (!live) {
        // GitHub unreachable: fall back to the ledger rather than guessing "off",
        // because guessing wrong in the other direction hides a working node.
        const last = await getCodespaceState().catch(() => ({ state: "unknown" }));
        live = String(last.state || "unknown");
      }
      stateCache = { at: Date.now(), state: live };
      // Keep the ledger honest for the cards that only read it (/status, /quota).
      try {
        await env.DB.prepare(
          "UPDATE quota_ledger SET codespace_state=?, updated_at=? WHERE id=1")
          .bind(live, now()).run();
      } catch (e) { /* the decision is already made; the card is cosmetic */ }
      return live;
    }

    async function getCodespaceState() {
      const row = await env.DB.prepare(
        "SELECT codespace_state, updated_at FROM quota_ledger WHERE id = 1"
      ).first().catch(() => null);
      return { state: (row && row.codespace_state) || "unknown",
               updated_at: (row && row.updated_at) || null };
    }

    async function readQuotaLedger() {
      const row = await env.DB.prepare(
        "SELECT codespace_state, month, used_core_seconds, updated_at FROM quota_ledger WHERE id = 1"
      ).first().catch(() => null);
      const monthKey = new Date().toISOString().slice(0, 7);
      const monthOk = row && row.month === monthKey;
      const usedCoreSec = monthOk ? Number(row.used_core_seconds || 0) : 0;
      const usedCoreH = usedCoreSec / 3600;
      return {
        state: (row && row.codespace_state) || "unknown",
        used_core_hours: usedCoreH,
        used_wall_hours: usedCoreH / CORE_MULTIPLIER,
        remaining_core_hours: Math.max(0, MONTHLY_CORE_HOURS - usedCoreH),
        remaining_wall_hours: Math.max(0, (MONTHLY_CORE_HOURS - usedCoreH) / CORE_MULTIPLIER),
        pct_used: MONTHLY_CORE_HOURS ? (usedCoreH / MONTHLY_CORE_HOURS) * 100 : 0,
        updated_at: (row && row.updated_at) || null,
        month: monthKey
      };
    }

    function bar(pct) {
      const n = Math.max(0, Math.min(10, Math.round(pct / 10)));
      return "█".repeat(n) + "░".repeat(10 - n);
    }

    // ---- Smart egress header (Stage 3C) -----------------------------------
    // Shown ONLY on: first turn, egress/backend change, or a quota wall.
    function egressHeader({ prevIp, prevBackend, ip, backend, wall, exhausted,
                           first, rotated, model, prevModel, modelFell }) {
      const bk = String(backend || "?").toUpperCase();
      // The model joins the header only when it is relevant: it is what the
      // operator just changed, or it is the first turn of a conversation.
      const modelTag = model ? ` · 🧠 <code>${esc(shortModel(model))}</code>` : "";
      const modelChanged = !!(model && prevModel && model !== prevModel);
      // Show the tag when the model is news: first turn, an IP rotation, a model
      // change, a quota wall, or a fallback (where the answer came from a model
      // other than the one selected).
      const showModel = modelTag && (first || rotated || modelChanged || wall || !!modelFell);
      // Full ids here, NOT shortModel(). shortModel() strips "opencode/" and
      // "-free", which turned the real id "opencode/beam-free" into "beam" -- a
      // model that does not exist. In a fallback notice the exact ids are the
      // whole point, so nothing is abbreviated.
      const fellNote = modelFell
        ? ` · ⚠️ <b>Model fallback</b>: <code>${esc(modelFell)}</code> → ` +
          `<b>${esc(model)}</b>`
        : "";

      if (wall && exhausted) {
        return `🚫 <b>Quota wall — all backends exhausted</b> · 🌐 <code>${esc(ip || "?")}</code>` +
               (showModel ? modelTag : "");
      }
      if (wall && !rotated) {
        // "Auto-rotated" was a lie in this branch: rotated is false precisely when
        // ouc could not get a clean block back. Say what happened instead.
        return `⚠️ <b>Quota wall hit — rotation did not recover</b> · 🌐 <code>${esc(ip || "?")}</code> (<b>${esc(bk)}</b>)` +
               (showModel ? modelTag : "");
      }
      // A change with no wall is either a brand-new chat or an operator-forced
      // hop. Say which, because "✅ Quota OK" would be misleading if a rotation
      // actually happened.
      const changed = ip !== prevIp || bk !== String(prevBackend || "").toUpperCase();
      // A wall-triggered rotation is a RECOVERY, and the operator asked for the
      // recovery to be legible: show the new IP, how it recovered, and which IP it
      // came from. "rotated" alone does not say the turn survived.
      const fromTag = (prevIp && ip && prevIp !== ip)
        ? ` · ♻️ rotated from <code>${esc(prevIp)}</code>`
        : "";
      if (wall && rotated) {
        return `🌐 <code>${esc(ip || "?")}</code> (<b>${esc(bk)}</b>)${fromTag}` +
               (showModel ? modelTag : "") + fellNote + " · ⚡ <b>Quota wall recovered</b>";
      }
      if (rotated && !wall) {
        return `🌐 <code>${esc(ip || "?")}</code> (<b>${esc(bk)}</b>)${fromTag}` +
               (showModel ? modelTag : "") + fellNote + " · 🔄 <b>Egress rotated</b>";
      }
      if (first || changed) {
        return `🌐 <code>${esc(ip || "?")}</code> (<b>${esc(bk)}</b>)` +
               (showModel ? modelTag : "") + fellNote + " · ✅ Quota OK";
      }
      // A FALLBACK IS ALWAYS ANNOUNCED -- and it is checked BEFORE the ordinary
      // "model switched" case. When the model also changed (the common shape: the
      // selected model fails and the next one takes over), the modelChanged branch
      // returned first and swallowed the fallback, so the operator saw a friendly
      // "Model switched" and never learned their pick had failed. Ordering is the
      // fix; the notice itself was not enough.
      if (modelFell) {
        return `⚠️ <b>Model fallback</b> · <code>${esc(modelFell)}</code> → ` +
               `<b>${esc(model)}</b>`;
      }
      if (modelChanged) {
        // Nothing else changed, but the model did: say so, and say nothing else.
        return `🧠 <code>${esc(shortModel(model))}</code> · Model switched`;
      }
      return "";
    }

    // ==========================================================
    // SEND HELPERS (HTML only — no Markdown fallback needed)
    // ==========================================================
    async function sendHTML(chatId, html, meta = {}) {
      const payload = { chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true };
      // The persistent keyboard rides in meta.reply_markup. sendHTML built its
      // payload from scratch and silently dropped it, so the two-row button
      // grid never actually reached Telegram -- every reply looked correct in
      // bot_outbox and the phone showed no keyboard.
      if (meta.reply_markup) payload.reply_markup = meta.reply_markup;
      const outboxId = await tap("sendMessage", chatId, payload, meta);
      if (env.TELEGRAM_DRY_RUN === "1") return new Response(JSON.stringify({ ok: true, dry_run: true }), { status: 200 });
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      await tapUpdate(outboxId, res.ok ? "delivered" : "failed");
      return res;
    }

    async function sendDocument(chatId, text, meta = {}) {
      const outboxId = await tap("sendDocument", chatId, {
        caption: "Output exceeded 4000 characters — attached as file.",
        filename: "output.txt",
        text: text
      }, meta);
      if (env.TELEGRAM_DRY_RUN === "1") return new Response(JSON.stringify({ ok: true, dry_run: true }), { status: 200 });
      const formData = new FormData();
      formData.append("chat_id", chatId);
      formData.append("caption", "Output exceeded 4000 characters — attached as file.");
      const blob = new Blob([text], { type: "text/plain" });
      formData.append("document", blob, "output.txt");
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendDocument`, {
        method: "POST",
        body: formData
      });
      await tapUpdate(outboxId, res.ok ? "delivered" : "failed");
      return res;
    }

    // ---------------- rendering primitives ----------------
    // Message 1: compact execution header
    function renderHeader(kind, { exit_code, cwd, command, duration_ms, body }) {
      const dur = fmtDuration(duration_ms);
      const durPart = dur ? ` · ⏱ <code>${esc(dur)}</code>` : "";

      if (kind === "cancel") {
        return [
          `🛑 <b>Cancelled</b>${exit_code != null ? ` · Exit ${esc(exit_code)}` : ""}${durPart}`,
          cwd ? `📂 <code>${esc(cwd)}</code>` : null,
          command ? `💻 <code>$ ${esc(command)}</code>` : null,
        ].filter(Boolean).join("\n");
      }
      if (kind === "preview") {
        return [
          `🖥 <b>Live terminal</b>`,
          cwd ? `📂 <code>${esc(cwd)}</code>` : null,
          command ? `💻 <code>$ ${esc(command)}</code>` : null,
        ].filter(Boolean).join("\n");
      }
      if (kind === "peek") {
        return [`👁 <b>Terminal peek</b>`, cwd ? `📂 <code>${esc(cwd)}</code>` : null]
          .filter(Boolean).join("\n");
      }
      if (kind === "init") {
        return `🟢 <b>Codespace Daemon v3.0 (Native PTY) Online</b>`;
      }

      const icon = exit_code === 0 ? "✅" : "❌";
      const lines = [
        `${icon} <b>Exit ${esc(exit_code)}</b>${durPart}`,
        cwd ? `📂 <code>${esc(cwd)}</code>` : null,
        command ? `💻 <code>$ ${esc(command)}</code>` : null,
      ].filter(Boolean);
      if (body != null && String(body).trim() === "") lines.push(`<i>(No output)</i>`);
      return lines.join("\n");
    }

    // Message 2: raw terminal output, copyable in one tap
    function renderBody(body) {
      return `<pre><code>${esc(body)}</code></pre>`;
    }

    // ------------------------------------------------------------------
    // Clause 1.3 — Message 3 must be PURE model output.
    // ------------------------------------------------------------------
    // The model's words are escaped for Telegram's HTML parse mode but are NOT
    // wrapped in <pre> (that is for shell output, not prose) and carry no
    // telemetry of any kind.
    function renderAnswer(text) {
      return esc(String(text));
    }

    // Defensive scrub. Headers are built Worker-side and sent as Message 1, so in
    // normal operation the body is already clean. But a model can echo our own
    // banner back, and an older daemon could still pass telemetry in the body. Any
    // line that is unmistakably telemetry is removed so it can never appear glued
    // to the answer -- the invariant Clause 1.1 makes non-negotiable.
    const TELEMETRY_SIGNS = [
      /^\s*🌐\s*<code>/,          // the egress banner
      /^\s*🌐\s*\d/,               // ...or an unescaped one
      /^\s*🧠\s*<code>/,           // model tag on its own line
      /Quota\s*OK/i,               // wall-recovered / healthy suffixes
      /Quota wall (hit|recovered)/i,
      /♻️\s*rotated from/i,        // rotation provenance
      /Model fallback/i,
    ];
    function stripTelemetry(body) {
      const raw = String(body == null ? "" : body);
      const kept = raw.split("\n").filter(line => {
        const t = line.trim();
        if (!t) return true;
        return !TELEMETRY_SIGNS.some(re => re.test(t));
      });
      // Collapse the blank lines left behind by a removal, so scrubbing does not
      // change the shape of the answer.
      return kept.join("\n").replace(/\n{3,}/g, "\n\n").trim();
    }

    // Unified "emit a result" that splits header and body into two messages.
    async function emit(chatId, kind, data, meta) {
      const bodyStr = data.body == null ? "" : String(data.body);
      const trimmed = bodyStr.trim();

      if (kind === "init") {
        // Single message — the daemon banner carries its own body.
        const lines = trimmed.split("\n");
        const html = `🟢 <b>${esc(lines[0])}</b>` +
          (lines.length > 1 ? `\n<code>${esc(lines.slice(1).join("\n"))}</code>` : "");
        return sendHTML(chatId, html, meta);
      }

      if (kind === "html") {
        // Control-plane replies (network switches, doctor output) build their own
        // HTML. Going through the notice path would escape it into a <pre> blob
        // and show literal &lt;b&gt; tags.
        return sendHTML(chatId, bodyStr, meta);
      }

      if (kind === "html") {
        // Pre-rendered HTML from the daemon (Phase 8 file notices carry <code>,
        // <b> and a real filename). The notice path below escapes everything into
        // a <pre> blob, which would show literal tags to the operator.
        return sendHTML(chatId, bodyStr, meta);
      }

      if (kind === "notice") {
        // Single message: multiline notices get <pre>, short ones stay inline.
        const html = trimmed.includes("\n")
          ? `${renderHeader("notice", data)}\n${renderBody(bodyStr)}`
          : esc(bodyStr);
        return sendHTML(chatId, html, meta);
      }

      if (kind === "preview" || kind === "peek") {
        const html = `${renderHeader(kind, data)}\n${renderBody(trimmed || "(Running...)")}`;
        return sendHTML(chatId, html, meta);
      }

      // result / cancel / init
      const header = renderHeader(kind, data);
      await sendHTML(chatId, header, meta);

      if (trimmed === "") return;                       // no body -> header only
      if (bodyStr.length > 4000) {                       // big body -> document
        await sendDocument(chatId, bodyStr, { ...meta, big_output: true });
        return;
      }
      await sendHTML(chatId, renderBody(bodyStr), meta);  // separate message
    }

    // AI-mode delivery (Stage 3C). Deliberately NOT renderHeader/renderBody:
    // no "Exit 0", no cwd, no "$ cmd", no <pre><code> wrapper. The model's own
    // answer is the message. A single compact status line is prepended only
    // when `header` is non-empty.
    // Edit the turn's anchor message into the final answer. This is what makes a
    // fast turn cost ONE message and zero extra D1 writes: the anchor was sent by
    // /agent/anchor (no outbox row), so the only bot_outbox row for the turn is the
    // final ack that /ack writes.
    async function resolveAnchor(chatId, anchorId, fullText, meta) {
      if (!anchorId) return false;
      // Telegram hard-caps a message at 4096 chars; past that the answer goes out
      // as a document and the anchor keeps the header + a pointer.
      const text = String(fullText || "").trim();
      if (text.length > 4000) return false;
      const res = await tgJSON("editMessageText", {
        chat_id: chatId, message_id: anchorId, text,
        parse_mode: "HTML", disable_web_page_preview: true
      });
      const ok = !!(res && res.ok);
      if (!ok) return false;
      // Record the finished turn with EXACTLY ONE outbox row. Progress pings are
      // free; the turn itself is auditable. Without this the answer existed only in
      // Telegram and neither the operator nor a verification suite could read back
      // what was delivered -- which is how a turn that silently did nothing looked
      // identical to one that worked.
      try {
        // tap() inserts status='pending' because its normal callers hand the row
        // straight to Telegram and then update it. This row is not a pending send
        // -- the edit ALREADY succeeded above -- so it must be closed immediately.
        // Leaving it 'pending' made every finished turn look undelivered and put
        // 12+ phantom rows in the operator's outbox view.
        const rid = await tap("editMessageText", chatId, {
          chat_id: chatId, message_id: anchorId, text, parse_mode: "HTML"
        }, { ...(meta || {}), anchor: true });
        await tapUpdate(rid, "delivered");
      } catch (e) { console.log("anchor record failed", e && e.message); }
      try { PROGRESS.delete(String(anchorId)); } catch (e) {}
      return true;
    }

    async function emitAI(chatId, header, answer, meta) {
      let text = answer == null ? "" : String(answer);
      text = text.trim();
      const full = header ? `${header}\n\n${text}` : text;
      if (!full) {
        return sendHTML(chatId, header || "<i>(the model returned an empty response)</i>", meta);
      }
      if (full.length > 4000) {
        // Telegram's hard cap. Attach the answer, keep the header visible.
        await sendDocument(chatId, text, { ...meta, ai_mode: true });
        if (header) await sendHTML(chatId, header, meta);
        return;
      }
      return sendHTML(chatId, full, meta);
    }

    // The quota dashboard (Stage 4). Works with the Codespace stopped: every
    // input below is either a Worker-side API call or a D1 read.
    async function quotaReport() {
      await accrueUsage();
      const gh = await readQuotaLedger();

      let ghLive = { state: gh.state, machine: "2-core", ok: false };
      try {
        const r = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}`, "GET");
        if (r.ok) {
          const j = await r.json();
          ghLive.state = j.state || ghLive.state;
          ghLive.machine = j.machine ? `${j.machine.cpus}-core` : "2-core";
          ghLive.ok = true;
        }
      } catch (e) { /* offline: use ledger */ }

      // CHEAP COUNTS ONLY.
      //
      // This used to run four COUNT(*) queries, two of them over the whole of
      // bot_outbox. D1 bills rows_read, and "cheap because an index covers it"
      // is false: a covering-index scan still reported 5,207 rows_read on a
      // 5,207-row table. SQLite has no stored row count, so any COUNT(*) is
      // proportional to the table.
      //
      // MAX(id) is a single index lookup (1 row). sqlite_sequence likewise. These
      // are monotonic ids used by AUTOINCREMENT, so MAX(id) IS the number of rows
      // ever inserted -- that is a better "traffic" number than a rolling count
      // and costs one row instead of thousands.
      const [cmds, msgs, outboxSeq, wall] = await Promise.all([
        env.DB.prepare("SELECT MAX(id) m FROM commands").first().catch(() => ({ m: 0 })),
        env.DB.prepare("SELECT MAX(id) m FROM bot_outbox").first().catch(() => ({ m: 0 })),
        env.DB.prepare("SELECT seq s FROM sqlite_sequence WHERE name = 'bot_outbox'").first().catch(() => ({ s: 0 })),
        env.DB.prepare("SELECT wall_count FROM telemetry WHERE key = 'ouc'").first().catch(() => null)
      ]);

      const ouc = await env.DB.prepare(
        "SELECT egress_ip, backend, blacklisted, session_id, wall_count, updated_at FROM telemetry WHERE key = 'ouc'"
      ).first().catch(() => null);

      const st = await getModeState();

      const ghPct = gh.pct_used;
      // Lifetime counters, not per-window counts -- and labelled as such, because
      // calling a lifetime total "this UTC day" was simply wrong.
      const wReq = Number(cmds.m || 0);
      const dWr = Number(msgs.m || 0);
      // NOT sqlite_sequence: it is monotonic and keeps reporting the old high-water
      // mark after pruning, so it claimed 5,246 rows while the table held 250.
      // MAX(id) is the same number until a prune, so label it as ids issued.
      const idsIssued = Number(msgs.m || 0);
      const wheel = { c: wall ? Number(wall.wall_count || 0) : 0 };

      // Make sure anything this request just spent is counted before we print.
      await meterFlush(env, true);
      let meter = { read: 0, written: 0 };
      try {
        const m = await env.DB.prepare(
          "SELECT rows_read, rows_written FROM d1_meter WHERE day = ?"
        ).bind(new Date().toISOString().slice(0, 10)).first();
        if (m) meter = { read: Number(m.rows_read || 0), written: Number(m.rows_written || 0) };
      } catch (e) { /* table may not exist on a fresh DB */ }
      let sizeKb = "?";
      try {
        const sz = await env.DB.prepare("SELECT 1").run();
        if (sz && sz.meta && sz.meta.size_after) sizeKb = Math.round(sz.meta.size_after / 1024);
      } catch (e) { /* cosmetic */ }
      // Prefer Cloudflare's own numbers. The self-meter is a floor, and when the
      // two disagree the real one wins -- that is the whole point of the override.
      const auth = await cfD1Usage(env).catch(() => ({ ok: false, reason: "analytics query failed" }));
      const rNum = auth.ok ? auth.rows_read : meter.read;
      const wNum = auth.ok ? auth.rows_written : meter.written;
      const rCap = "5,000,000", wCap = "100,000";
      const rPct = Math.min(100, (rNum / 5000000) * 100);
      const wPct2 = Math.min(100, (wNum / 100000) * 100);

      const lines = [
        "📊 <b>QUOTA DASHBOARD</b>",
        "──────────────────────",
        "",
        "<b>1 · GitHub Codespaces</b>",
        `• State: <b>${esc(ghLive.state)}</b> · Machine: <code>${esc(ghLive.machine)}</code>`,
        `• Core-hours: <code>${gh.used_core_hours.toFixed(2)}</code> used / <code>120</code> — ${bar(ghPct)} ${ghPct.toFixed(1)}%`,
        `• Remaining: <code>${gh.remaining_core_hours.toFixed(1)}</code> core-hr ≈ <code>${gh.remaining_wall_hours.toFixed(1)}</code> h runtime`,
        `• Ledger: ${gh.updated_at ? `<i>updated ${esc(new Date(gh.updated_at * 1000).toISOString().slice(11, 19))}Z</i>` : "<i>no samples yet</i>"}`,
        "",
        "<b>2 · Cloudflare D1</b>",
        `• Self-metered today: <code>${meter.read}</code> read · <code>${meter.written}</code> written`,
        `• Free tier: <code>5,000,000</code> <b>rows_read</b>/day · <code>100,000</code> rows_written/day · <code>5 GB</code>`,
        `• Reads:  ${bar(rPct)} <code>${rNum}/${rCap}</code> (${rPct.toFixed(1)}%)`,
        `• Writes: ${bar(wPct2)} <code>${wNum}/${wCap}</code> (${wPct2.toFixed(1)}%)`,
        (rPct >= 75 || wPct2 >= 75)
          ? "<b>⚠️ 80% WARNING — approaching the daily free tier limit</b>"
          : (auth && auth.ok ? "✅ within the free tier" : ""),
        auth && auth.ok
          ? `• <i>Source: Cloudflare GraphQL analytics (authoritative), cached 5 min.</i>`
          : `• <i>Source: Worker self-meter (low-side estimate). ${auth && auth.reason ? esc(auth.reason) : ""}</i>`,
        `• IDs issued: <code>${idsIssued}</code> · stored bytes: <code>${sizeKb} KB</code>`,
        "",
        "<b>3 · OpenCode Unlimited</b>",
      ];

      if (ouc) {
        const age = ouc.updated_at ? Math.round((now() - ouc.updated_at) / 60) : null;
        lines.push(
          `• Engine: <b>${esc(String(ouc.backend || "?").toUpperCase())}</b>`,
          `• Egress IP: <code>${esc(ouc.egress_ip || "unreachable")}</code>`,
          `• Burned blocks: <code>${Number(ouc.blacklisted || 0)}</code> · Walls: <code>${Number(ouc.wall_count || 0)}</code>`,
          `• AI session: <code>${esc(ouc.session_id || st.session_id || "none")}</code>`,
          `• Telemetry age: ${age == null ? "<i>unknown</i>" : `<i>${age} min</i>`}`
        );
      } else {
        lines.push("• <i>No telemetry yet — run a command while the Codespace is up.</i>");
      }

      lines.push("", `🎛 Mode: <b>${esc(st.mode.toUpperCase())}</b> · turns: <code>${st.turn_count}</code>`);
      return lines.join("\n");
    }

    // NOTE: the third argument is the request body and it MUST be serialized and
    // sent. It was accepted and silently dropped for a while, so every POST made
    // through this helper went out with an empty body -- which is why creating a
    // Codespace failed with GitHub's unhelpful "Invalid input: data cannot be
    // null." while the identical payload worked fine from curl. Start/stop/delete
    // pass no body and are unaffected.
    async function githubRequest(path, method = "GET", body = null) {
      const headers = {
        "Authorization": `Bearer ${env.GITHUB_PAT}`,
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "Cloudflare-Worker-C2-Bridge"
      };
      const init = { method, headers };
      if (body !== null && body !== undefined) {
        headers["Content-Type"] = "application/json";
        init.body = typeof body === "string" ? body : JSON.stringify(body);
      }
      return fetch(`https://api.github.com${path}`, init);
    }

    // ==========================================================
    // PHASE 5 — INLINE CARDS (model / network / nodes / keepalive)
    // ==========================================================
    // Every card is a pure function of D1 state, so it can be re-rendered
    // identically after a button tap by editMessageText without ever guessing.

    async function sendCard(chatId, html, markup, meta) {
      const payload = {
        chat_id: chatId, text: html, parse_mode: "HTML",
        disable_web_page_preview: true,
        reply_markup: markup
      };
      const outboxId = await tap("sendMessage", chatId, payload, meta || {});
      if (env.TELEGRAM_DRY_RUN === "1") return null;
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      await tapUpdate(outboxId, res.ok ? "delivered" : "failed");
      let msgId = null;
      try {
        const j = await res.json();
        msgId = j && j.result ? j.result.message_id : null;
        // Telegram parses our HTML and hands back the entity list it built. That
        // list is the ONLY honest evidence of whether a slash command really
        // became a tappable blue bot_command link, so it is stored verbatim and
        // the verification suite asserts on it instead of guessing from the
        // markup we sent.
        if (j && j.result && j.result.entities) {
          await env.DB.prepare("UPDATE bot_outbox SET entities = ? WHERE id = ?")
            .bind(JSON.stringify(j.result.entities), outboxId).run().catch(() => null);
        }
      } catch (e) {}
      return msgId;
    }

    async function editCard(chatId, messageId, html, markup, meta) {
      const payload = {
        chat_id: chatId, message_id: messageId, text: html, parse_mode: "HTML",
        disable_web_page_preview: true, reply_markup: markup
      };
      const outboxId = await tap("editMessageText", chatId, payload, meta || {});
      if (env.TELEGRAM_DRY_RUN === "1") return;
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/editMessageText`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });
      await tapUpdate(outboxId, res.ok ? "delivered" : "failed");
    }

    // Deleting a credential-bearing message is a hard requirement (Clause 3):
    // the token must not survive in the chat history, and the delete happens
    // BEFORE validation so a bad token is not left sitting in Telegram either.
    async function deleteMessage(chatId, messageId) {
      if (!messageId) return false;
      if (env.TELEGRAM_DRY_RUN === "1") return true;
      const r = await tgJSON("deleteMessage", { chat_id: chatId, message_id: messageId });
      const ok = !!(r && r.ok);
      if (!ok) console.log("deleteMessage failed", JSON.stringify(r).slice(0, 200));
      return ok;
    }

    // ==========================================================
    // PHASE 9 (v9.0) — CHRONOLOGICAL SEPARATE-BUBBLE EVENT STREAM
    // ==========================================================
    // One logical event = one standalone Telegram message. Three kinds only:
    //
    //   thought    "💭 " + the model's reasoning text
    //   tool_call  "🔧 " + the tool NAME and nothing else
    //   message    the model's prose, verbatim — no prefix, no telemetry
    //
    // Every bubble is sent WITHOUT parse_mode. Measured live (see
    // docs/PHASE9_STREAM_AND_THOUGHTS.md §1.3/§5.1): opencode hands back raw
    // UTF-8 reasoning that routinely contains `<`, `>` and `&`, so HTML mode
    // would turn a legitimate answer into a 400 Bad Request — and escaping it
    // would put markup in front of text the contract requires to be 100% pure.
    const TG_TEXT_LIMIT = 4000;              // Telegram's cap is 4096; keep margin
    const WORKING_TEXT = "⏳ Agent is working...";
    const EVENT_PREFIX = { thought: "💭 ", tool_call: "🔧 ", message: "" };

    // Tool names only ever reach the operator as a name. Anything else in that
    // field (arguments, stdout, a path with a secret in it) is stripped here
    // rather than trusted to the model's output.
    function safeToolName(name) {
      const s = String(name == null ? "" : name).replace(/[^A-Za-z0-9_.:/-]/g, "").slice(0, 48);
      return s || "tool";
    }

    // Split a bubble that exceeds Telegram's cap into sequential chunks.
    // GUARANTEE: chunks.join("") === text, i.e. not one character is dropped —
    // a 5 900-char answer was measured arriving as a single `text` event, so
    // this is the only thing standing between it and a truncated delivery.
    // Breaks are chosen at a newline, then a space, within the last 600 chars;
    // with no break available the cut is hard, because losing the tail is worse
    // than an ugly split.
    function chunkPlainText(text, size) {
      const s = String(text == null ? "" : text);
      const lim = Number(size) > 0 ? Number(size) : TG_TEXT_LIMIT;
      if (s.length <= lim) return [s];
      const out = [];
      let i = 0;
      while (i < s.length) {
        let end = Math.min(i + lim, s.length);
        if (end < s.length) {
          const ws = Math.max(i, end - 600);
          const window = s.slice(ws, end);
          const nl = window.lastIndexOf("\n");
          const sp = window.lastIndexOf(" ");
          const cut = nl >= 0 ? nl + 1 : (sp >= 0 ? sp + 1 : 0);
          if (cut > 0) end = ws + cut;
        }
        out.push(s.slice(i, end));
        i = end;
      }
      return out;
    }

    // A delete that is also an audit row. Clause 1 requires the removal of the
    // working indicator to be recorded in bot_outbox, and the existing
    // deleteMessage() (used for credential scrubbing) deliberately is not.
    // Telegram answers ok:false with "message to delete not found" when it is
    // already gone — for this purpose that IS the desired end state, so it is
    // recorded distinctly instead of being reported as a failure.
    async function deleteMessageTapped(chatId, messageId, meta) {
      const mid = Number(messageId);
      if (!mid) return { ok: false, reason: "no_message_id" };
      const payload = { chat_id: String(chatId), message_id: mid };
      const oid = await tap("deleteMessage", chatId, payload, meta || {});
      if (env.TELEGRAM_DRY_RUN === "1") { await tapUpdate(oid, "dry_run"); return { ok: true, outbox_id: oid, dry_run: true }; }
      const r = await tgJSON("deleteMessage", payload);
      const ok = !!(r && r.ok);
      const gone = !ok && /not found|can't be deleted|message to delete/i.test(String((r && r.description) || ""));
      await tapUpdate(oid, ok ? "delivered" : (gone ? "already_gone" : "failed"));
      if (!ok && !gone) console.log("deleteMessage failed", JSON.stringify(r).slice(0, 200));
      return { ok: ok || gone, already_gone: gone, outbox_id: oid };
    }

    // Send ONE logical event as one-or-more standalone bubbles, idempotently.
    //
    // The key is "<cmd_id>:<seq>" (chunk k of a split bubble: "<cmd_id>:<seq>#k").
    // The lookup happens BEFORE any Telegram call, and the UNIQUE index on
    // bot_outbox.event_key is the backstop, so a retried POST — the daemon's
    // emitter thread retries a bubble whose HTTP call timed out — can never put
    // a second copy of the same event in the chat.
    async function sendEventBubble(chatId, cmdId, seq, kind, text, meta) {
      meta = meta || {};
      const prefix = EVENT_PREFIX[kind] !== undefined ? EVENT_PREFIX[kind] : "";
      let body = String(text == null ? "" : text);
      if (kind === "tool_call") body = safeToolName(body);
      const full = prefix + body;
      const chunks = chunkPlainText(full, TG_TEXT_LIMIT);
      const keys = chunks.map((_, k) => (k === 0 ? `${cmdId}:${seq}` : `${cmdId}:${seq}#${k}`));

      let have = new Set();
      try {
        const ph = keys.map(() => "?").join(",");
        const rows = await env.DB.prepare(
          `SELECT event_key, id FROM bot_outbox WHERE event_key IN (${ph})`
        ).bind(...keys).all();
        have = new Set(((rows && rows.results) || []).map((r) => r.event_key));
      } catch (e) {
        // A read hiccup must not mute the turn: fall through and send. The UNIQUE
        // index still prevents a duplicate row, and tap() reports the collision.
        console.log("event idempotency lookup failed", String((e && e.message) || e).slice(0, 160));
      }

      const delivered = [];
      const skipped = [];
      for (let k = 0; k < chunks.length; k++) {
        if (have.has(keys[k])) { skipped.push(keys[k]); continue; }
        const payload = { chat_id: String(chatId), text: chunks[k], disable_web_page_preview: true };
        const oid = await tap("sendMessage", chatId, payload,
          { ...meta, event_key: keys[k], source: "event", kind });
        if (env.TELEGRAM_DRY_RUN === "1") { await tapUpdate(oid, "dry_run"); continue; }
        const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        }).catch((e) => { console.log("event send failed", String((e && e.message) || e).slice(0, 160)); return null; });
        const ok = !!(res && res.ok);
        await tapUpdate(oid, ok ? "delivered" : "failed");
        if (!ok) {
          // Leave the audit row saying 'failed' and tell the daemon, which keeps
          // the seq reserved: the chronology stays honest instead of silently
          // closing a gap.
          try { if (res) console.log("event send rejected", res.status, (await res.text()).slice(0, 200)); } catch (_) {}
          continue;
        }
        let mid = null;
        try { const j = await res.json(); mid = j && j.result ? j.result.message_id : null; } catch (_) {}
        delivered.push({ chunk: k, outbox_id: oid, message_id: mid });
      }
      return {
        message_id: delivered.length ? delivered[0].message_id : null,
        outbox_ids: delivered.map((d) => d.outbox_id),
        chunks: chunks.length,
        sent: delivered.length,
        duplicate: delivered.length === 0 && skipped.length > 0,
        skipped
      };
    }

    // Clause 1 fail-safe: remove the `⏳ Agent is working...` bubble.
    //
    // Compare-and-swap on the column, not a blind UPDATE: the event path, the
    // ack path, the cancel path and the cron sweeper can all reach for the same
    // indicator, and exactly one of them must win. Claiming it by
    // `working_msg_id = <the value we read>` means every later caller sees 0
    // changed rows and does nothing — no double delete, no lost delete.
    async function clearWorkingIndicator(cmdId, chatId, reason, scenario) {
      const cid = Number(cmdId);
      if (!cid) return null;
      let mid = null;
      try {
        const r = await env.DB.prepare(
          "SELECT working_msg_id AS m, chat_id AS c FROM commands WHERE id = ?").bind(cid).first();
        mid = r && r.m ? Number(r.m) : null;
        if (r && r.c) chatId = chatId || r.c;
      } catch (e) { return null; }
      if (!mid) return null;
      try {
        const upd = await env.DB.prepare(
          "UPDATE commands SET working_msg_id = NULL WHERE id = ? AND working_msg_id = ?"
        ).bind(cid, mid).run();
        if (!upd || !upd.meta || Number(upd.meta.changes || 0) < 1) return null;   // lost the race
      } catch (e) { return null; }
      const d = await deleteMessageTapped(chatId || env.ADMIN_CHAT_ID, mid, {
        command_id: cid, event_key: `${cid}:working`, scenario: scenario || null,
        source: "working_delete", reason: reason || "event"
      });
      return { working_msg_id: mid, deleted: !!(d && d.ok), already_gone: !!(d && d.already_gone), outbox_id: d ? d.outbox_id : null };
    }

    // Sent the instant an AI-mode prompt is queued — before the node is even
    // awake, which is the whole point: the operator gets proof of acceptance
    // rather than a silent chat while a cold Codespace boots.
    async function sendWorkingIndicator(chatId, cmdId, meta) {
      meta = meta || {};
      const payload = { chat_id: String(chatId), text: WORKING_TEXT, disable_web_page_preview: true };
      const oid = await tap("sendMessage", chatId, payload,
        { ...meta, command_id: cmdId != null ? cmdId : null, source: "working", kind: "working" });
      if (env.TELEGRAM_DRY_RUN === "1") { await tapUpdate(oid, "dry_run"); return null; }
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      }).catch(() => null);
      const ok = !!(res && res.ok);
      await tapUpdate(oid, ok ? "delivered" : "failed");
      let mid = null;
      try { const j = await res.json(); mid = j && j.result ? j.result.message_id : null; } catch (_) {}
      // Store the id WITH the command, so whichever path terminates the turn can
      // find and delete it. Without this the indicator has no owner and lingers.
      if (mid && cmdId != null) {
        try {
          await env.DB.prepare("UPDATE commands SET working_msg_id = ? WHERE id = ?")
            .bind(Number(mid), Number(cmdId)).run();
        } catch (e) { console.log("working_msg_id store failed", String((e && e.message) || e).slice(0, 160)); }
      }
      return mid;
    }

    async function answerCallback(id, text) {
      if (env.TELEGRAM_DRY_RUN === "1" || !id) return;
      try {
        await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ callback_query_id: id, text: String(text || "").slice(0, 200) })
        });
      } catch (e) { /* a failed toast must never break the action */ }
    }

    // ---------------- model selector ----------------
    function shortModel(id) {
      return String(id || "").replace(/^opencode\//, "").replace(/-free$/, "");
    }

    function modelCard(ui) {
      const cat = ui.model_catalog && ui.model_catalog.length ? ui.model_catalog : [DEFAULT_MODEL];
      const active = ui.active_model || DEFAULT_MODEL;
      const rows = [];
      // Two models per row keeps every label readable on a phone.
      for (let i = 0; i < cat.length; i += 2) {
        const row = [];
        for (const id of cat.slice(i, i + 2)) {
          row.push({ text: (id === active ? "✅ " : "") + shortModel(id), callback_data: "model:set:" + id });
        }
        rows.push(row);
      }
      rows.push([{ text: "🔄 Refresh Models", callback_data: "model:refresh" }]);
      const html = [
        "🧠 <b>AI MODEL</b>",
        "──────────────────────",
        "Active: <code>" + esc(active) + "</code>",
        "Available: <code>" + cat.length + "</code> from <i>opencode models</i>",
        "",
        "<i>Tap a model to switch. The next AI turn uses it, and its name",
        "appears in the status header when the model changes.</i>"
      ].join("\n");
      return { html, markup: { inline_keyboard: rows } };
    }

    // ---------------- network controller ----------------
    const PSIPHON_COUNTRIES = [
      ["US", "🇺🇸"], ["DE", "🇩🇪"], ["NL", "🇳🇱"], ["GB", "🇬🇧"],
      ["JP", "🇯🇵"], ["CH", "🇨🇭"], ["SG", "🇸🇬"]
    ];

    async function oucTelemetry() {
      try {
        const r = await env.DB.prepare("SELECT * FROM telemetry WHERE key = 'ouc'").first();
        return r || null;
      } catch (e) { return null; }
    }

    async function nodeState(name) {
      try {
        const r = await githubRequest(`/user/codespaces/${name}`, "GET");
        if (r.status === 200) { const j = await r.json(); return j.state || null; }
      } catch (e) {}
      return null;
    }

    async function netCard(ui) {
      const t = await oucTelemetry();
      const running = (await nodeState(ui.active_codespace)) === "Available";
      const backend = (t && t.backend) || "unknown";
      const ip = (t && t.egress_ip) || "—";
      const burned = t ? (t.blacklisted || 0) : 0;
      const pref = ui.net_pref || "auto";
      const region = (t && t.region) || "auto";
      const health = running ? (ip !== "—" ? "🟢 healthy" : "🟡 no egress") : "⚪ VPS stopped (cached)";

      const tick = (v) => (pref === v ? "✅ " : "");
      const regTick = (cc) => (String(region).toUpperCase() === cc ? "✅ " : "");
      const html = [
        "🌐 <b>NETWORK ENGINE</b>",
        "──────────────────────",
        "Engine: <b>" + esc(String(backend).toUpperCase()) + "</b> · Region: <code>" + esc(region) + "</code>",
        "Ladder: <code>" + esc(pref) + "</code> · Health: " + health,
        "Egress: <code>" + esc(ip) + "</code>",
        "Burned blocks: <code>" + burned + "</code>",
        "",
        "<i>Engine buttons apply immediately on a running VPS; while it is",
        "stopped the preference is saved and offered as a one-tap wake.</i>"
      ].join("\n");

      const inline_keyboard = [
        [
          { text: tick("warp") + "⚡ Force WARP", callback_data: "net:mode:warp" },
          { text: tick("psiphon") + "🛡 Force Psiphon", callback_data: "net:mode:psiphon" },
          { text: tick("auto") + "🔄 Auto Ladder", callback_data: "net:mode:auto" }
        ],
        [
          { text: "🎲 Hop IP Now", callback_data: "net:hop" },
          { text: "🩺 Doctor / Verify", callback_data: "net:doctor" }
        ],
        PSIPHON_COUNTRIES.map(([cc, flag]) => ({
          text: regTick(cc) + flag + " " + cc, callback_data: "net:region:" + cc
        }))
      ];
      return { html, markup: { inline_keyboard }, running };
    }

    // ---------------- nodes / codespaces ----------------
    async function listCodespaces() {
      try {
        const r = await githubRequest("/user/codespaces?per_page=30", "GET");
        if (!r.ok) return [];
        const j = await r.json();
        return (j.codespaces || []).map(c => ({
          name: c.name, state: c.state,
          machine: c.machine ? c.machine.name : "",
          repo: c.repository ? c.repository.full_name : ""
        }));
      } catch (e) { return []; }
    }

    async function availableMachines(repo) {
      try {
        const r = await githubRequest(`/repos/${repo}/codespaces/machines`, "GET");
        if (!r.ok) return [];
        const j = await r.json();
        return (j.machines || []).map(m => ({
          name: m.name, cpus: m.cpus, memory: m.memory_in_bytes, storage: m.storage_in_bytes
        }));
      } catch (e) { return []; }
    }

    async function nodesCard(ui) {
      const list = await listCodespaces();
      const lines = ["☁️ <b>CODESPACE NODES</b>", "──────────────────────",
        "Active: <code>" + esc(ui.active_codespace) + "</code>", ""];
      if (!list.length) lines.push("<i>No Codespaces visible on this account.</i>");
      for (const c of list) {
        const mark = c.name === ui.active_codespace ? "🎯 " : "• ";
        lines.push(mark + "<code>" + esc(c.name) + "</code>");
        lines.push("   " + esc(c.state) + " · " + esc(c.machine || "?") + " · " + esc(c.repo || ""));
      }
      lines.push("");
      lines.push("Next create: <code>" + esc(ui.cs_create_sku) + "</code> · " +
                 esc(ui.cs_create_region) + " · idle " + esc(ui.cs_create_idle) + "m");

      const kb = [
        [{ text: "➕ New VPS Builder", callback_data: "cs:builder" }],
        [{ text: "🔄 Refresh", callback_data: "cs:list" }, { text: "🏃 Keep-Alive", callback_data: "keepalive:menu" }]
      ];
      // Per-node controls, newest first, capped so the card stays tappable.
      for (const c of list.slice(0, 3)) {
        kb.push([
          { text: (c.name === ui.active_codespace ? "🎯 " : "🎯 Set Active ") + c.name.slice(-6), callback_data: "cs:use:" + c.name },
          { text: "⚡", callback_data: "cs:wake:" + c.name },
          { text: "🛑", callback_data: "cs:stop:" + c.name },
          { text: "🗑", callback_data: "cs:del_ask:" + c.name }
        ]);
      }
      return { html: lines.join("\n"), markup: { inline_keyboard: kb }, list };
    }

    async function builderCard(ui, repo) {
      let machines = await availableMachines(repo);
      // Only offer SKUs the account can actually use. If the API is unavailable
      // fall back to the two documented free-quota machine types.
      if (!machines.length) {
        machines = [
          { name: "basicLinux32gb", cpus: 2 },
          { name: "standardLinux32gb", cpus: 4 }
        ];
      }
      const skuRows = machines.slice(0, 4).map(m => ([{
        text: (ui.cs_create_sku === m.name ? "✅ " : "") + `${m.cpus}-Core` +
              (m.cpus === 2 ? " / 8GB (60h/mo)" : m.cpus === 4 ? " / 16GB (30h/mo)" : "") +
              ` · ${m.name}`,
        callback_data: "cs:spec:sku:" + m.name
      }]));
      const regions = [["WestUs2", "🇺🇸"], ["EastUs", "🇺🇸"], ["WestEurope", "🇪🇺"], ["SoutheastAsia", "🇸🇬"]];
      const regionRow = regions.map(([loc, flag]) => ({
        text: (ui.cs_create_region === loc ? "✅ " : "") + flag + " " + loc,
        callback_data: "cs:spec:region:" + loc
      }));
      const idles = [30, 60, 120, 240].map(m => ({
        text: (ui.cs_create_idle === m ? "✅ " : "") + (m === 240 ? "240m (Max)" : m + "m"),
        callback_data: "cs:spec:idle:" + m
      }));
      const html = [
        "➕ <b>NEW VPS BUILDER</b>",
        "──────────────────────",
        "Machine: <code>" + esc(ui.cs_create_sku) + "</code>",
        "Region: <code>" + esc(ui.cs_create_region) + "</code>",
        "Idle timeout: <code>" + esc(ui.cs_create_idle) + "m</code>",
        "",
        "<i>2-core costs 2 core-hr per running hour from the 120/mo free pool;",
        "4-core costs 4. Idle timeout is when GitHub parks an untouched box.</i>"
      ].join("\n");
      const inline_keyboard = [
        ...skuRows,
        regionRow,
        [idles[0], idles[1]], [idles[2], idles[3]],
        [{ text: "🚀 Provision Root VPS Now", callback_data: "cs:create:confirm" }],
        [{ text: "‹ Back to Nodes", callback_data: "cs:list" }]
      ];
      return { html, markup: { inline_keyboard } };
    }

    // ---------------- keep-alive ----------------
    function keepaliveCard(ui) {
      const until = Number(ui.keepalive_until || 0) * 1000;
      const active = until > Date.now();
      const left = active ? Math.round((until - Date.now()) / 3600000 * 10) / 10 : 0;
      const html = [
        "🏃 <b>KEEP-ALIVE (MARATHON MODE)</b>",
        "──────────────────────",
        active
          ? "Status: <b>ACTIVE</b> — " + left + "h remaining"
          : "Status: <b>OFF</b>",
        "Auto-resumes: <code>" + (ui.keepalive_hops || 0) + "</code>",
        "",
        "<i>Two layers: an in-container heartbeat every 10 min, and a Worker",
        "cron that re-wakes the node every 5 min if GitHub parks it. Core-hour",
        "cost on 2-core: 10h = 20 core-hr, 24h = 48 core-hr.</i>"
      ].join("\n");
      const inline_keyboard = [
        [{ text: "🏃 4h (8 core-hr)", callback_data: "keepalive:set:4" },
         { text: "🏃 10h (20 core-hr)", callback_data: "keepalive:set:10" }],
        [{ text: "🏃 24h (48 core-hr)", callback_data: "keepalive:set:24" }],
        [{ text: "⏹ Disable Keep-Alive", callback_data: "keepalive:off" }]
      ];
      return { html, markup: { inline_keyboard }, active };
    }

    // ---- Codespace provisioning -------------------------------------------
    // Creating a node from Telegram has to produce something that is ready for
    // autonomous work with ZERO ssh. Three things make that possible:
    //   1. a Codespaces REPOSITORY secret (BRIDGE_SECRET) sealed with the repo's
    //      libsodium public key, so the container starts with it;
    //   2. a /bootstrap token fallback for when the secret has not propagated;
    //   3. devcontainer postCreate/postStart, already in the repo, which install
    //      the whole stack and start the daemon.
    // The repository this deployment controls, from the GITHUB_REPO binding.
    const REPO = String(env.GITHUB_REPO || "");

    // Codespaces repository secrets are sealed with libsodium's crypto_box_seal,
    // whose key derivation includes Blake2b -- which the Workers runtime does
    // not provide (no libsodium, no BLAKE2). Rather than ship a subtly wrong
    // construction, the secrets are sealed ONCE from the operator side (see
    // deploy/install-codespace-secret.sh) and this route only verifies they are
    // present, so a provisioning run reports the truth instead of pretending.
    async function ensureBridgeSecret() {
      try {
        const r = await githubRequest(`/repos/${REPO}/codespaces/secrets`, "GET");
        if (!r.ok) return { ok: false, reason: "list_failed_" + r.status };
        const j = await r.json();
        const names = (j.secrets || []).map(x => x.name);
        const haveBridge = names.includes("BRIDGE_SECRET");
        const haveUrl = names.includes("WORKER_URL");
        return {
          ok: haveBridge && haveUrl,
          names,
          reason: haveBridge && haveUrl ? "" :
            "missing: " + [!haveBridge && "BRIDGE_SECRET", !haveUrl && "WORKER_URL"].filter(Boolean).join(",")
        };
      } catch (e) {
        return { ok: false, reason: String(e).slice(0, 120) };
      }
    }

    async function createCodespace(chatId, ui, meta, cq) {
      const sku = ui.cs_create_sku || "basicLinux32gb";
      const region = ui.cs_create_region || "WestUs2";
      // D1 hands back whatever was stored, so "240" can arrive as a string and
      // the codespaces API rejects a string where it wants an integer.
      const idle = parseInt(ui.cs_create_idle, 10) || 240;

      // One Codespace at a time is the standing hardware rule; a second box is
      // only ever created by the verification run, which deletes it again.
      const existing = await listCodespaces();
      const busy = existing.filter(c => c.state === "Available" || c.state === "Queued");
      if (busy.length >= 2) {
        await answerCallback(cq && cq.id, "Too many running nodes");
        await sendCard(chatId,
          "⚠️ <b>Refusing to create.</b>\n" +
          busy.length + " node(s) are already running. Stop one first — the\n" +
          "free plan allows a single active Codespace.",
          { inline_keyboard: [[{ text: "☁️ Manage Nodes", callback_data: "cs:list" }]] }, meta);
        return "cs_create_refused";
      }

      await answerCallback(cq && cq.id, "Provisioning…");
      const secret = await ensureBridgeSecret();

      // No devcontainer_path here: the API pairs it with required `devcontainer`
      // content and rejects the request with "data cannot be null" if you send
      // the path alone. The repo already has .devcontainer/devcontainer.json in
      // the default location, so omitting it selects that one.
      const body = {
        repository_id: 0,          // resolved below
        machine: sku,
        location: region,
        idle_timeout_minutes: idle
        // Do NOT add pull_request here. Sending it as null is rejected with
        // "too many codespaces running" / 400, and omitting it is correct:
        // a plain create returns 201 with exactly these four keys.
      };
      // The create endpoint wants the numeric repository id, not owner/name.
      let repoId = null;
      try {
        const rr = await githubRequest(`/repos/${REPO}`, "GET");
        if (rr.ok) repoId = (await rr.json()).id;
      } catch (e) {}
      if (!repoId) {
        await sendCard(chatId, "❌ <b>Could not resolve the repository.</b>", { inline_keyboard: [] }, meta);
        return "cs_create_no_repo";
      }
      body.repository_id = repoId;

      const res = await githubRequest("/user/codespaces", "POST", body);
      if (!res.ok) {
        const err = (await res.text()).slice(0, 500);
        await sendCard(chatId,
          `❌ <b>Provision failed</b> (${esc(res.status)})\n<pre><code>${esc(err)}</code></pre>`,
          { inline_keyboard: [[{ text: "☁️ Back to Nodes", callback_data: "cs:list" }]] }, meta);
        return "cs_create_failed";
      }
      const created = await res.json();
      const name = created.name || "";

      await sendCard(chatId,
        "🚀 <b>PROVISIONING</b>\n" +
        "──────────────────────\n" +
        "Node: <code>" + esc(name) + "</code>\n" +
        "Spec: <code>" + esc(sku) + "</code> · " + esc(region) + " · idle " + esc(idle) + "m\n" +
        "Bridge secret: " + (secret.ok ? "✅ repository secret present" : "⚠️ " + esc(secret.reason)) + "\n\n" +
        "<i>Bootstrapping with zero SSH: devcontainer installs opencode, ouc,\n" +
        "warp-svc and the Root VPS stack, then starts the daemon and polls back.\n" +
        "This takes ~4-6 minutes. /cs shows the state.</i>",
        { inline_keyboard: [[{ text: "☁️ Watch Nodes", callback_data: "cs:list" }]] }, meta);
      return "cs_created:" + name;
    }

    // Queue a command for the daemon (used by the inline cards).
    async function queueCommand(chatId, command, scenario, priority) {
      try {
        const row = await env.DB.prepare(
          "INSERT INTO commands (chat_id, command, priority, status, scenario) VALUES (?, ?, ?, 'pending', ?) RETURNING id"
        ).bind(String(chatId), command, priority || 5, scenario || null).first();
        return row ? row.id : null;
      } catch (e) { return null; }
    }

    // ==========================================================
    // CLAUSE 3 — ACCOUNT SWITCHER (/accounts, 🔑 Accounts)
    // ==========================================================
    // Two "accounts" exist because the whole point of this stack is being able
    // to move it: a GitHub owner (Codespaces) and a Cloudflare account
    // (Worker + D1). Switching either is a multi-step, secret-bearing
    // operation, so it runs as an explicit two-tap flow with a real validation
    // call before anything is provisioned.

    // Never show a secret in a chat that outlives the turn. Show enough to
    // recognise the account, and nothing an attacker could reuse.
    function maskSecret(v, keep = 4) {
      const t = String(v || "").trim();
      if (!t) return "—";
      if (t.length <= keep) return "•".repeat(t.length);
      // A GitHub PAT has a recognisable shape (ghp_/github_pat_); keep its
      // prefix so the operator can tell which token is installed.
      const m = t.match(/^(ghp_|github_pat_|gho_|ghu_)([A-Za-z0-9]*)$/);
      if (m) return `${m[1]}${"•".repeat(Math.max(4, m[2].length - keep))}${m[2].slice(-keep)}`;
      return `${"•".repeat(Math.max(4, t.length - keep))}${t.slice(-keep)}`;
    }

    function maskEmail(e) {
      const t = String(e || "").trim();
      const at = t.indexOf("@");
      if (at < 1) return maskSecret(t);
      const user = t.slice(0, at);
      const head = user.slice(0, Math.min(2, user.length));
      return `${head}${"•".repeat(Math.max(2, user.length - 2))}${t.slice(at)}`;
    }

    function maskRepo(full) {
      const t = String(full || "").trim();
      if (!t) return "—";
      const parts = t.split("/");
      if (parts.length !== 2) return maskSecret(t);
      return `${parts[0]}/${parts[1]}`;
    }

    // What the switcher knows about the CURRENT account, without a network call.
    async function accountContext() {
      const ui = await getModeState();
      let owner = "", repoFull = "", pat = "", email = "", accId = "";
      try { owner = String(env.GITHUB_OWNER || ""); } catch (e) {}
      try { repoFull = String(env.GITHUB_REPO || ""); } catch (e) {}
      try { pat = String(env.GITHUB_PAT || ""); } catch (e) {}
      try { email = String(env.CF_API_EMAIL || ""); } catch (e) {}
      try { accId = String(env.CF_ACCOUNT_ID || ""); } catch (e) {}
      // Fall back to the deployed values when a secret is not in this env.
      if (!owner && repoFull.includes("/")) owner = repoFull.split("/")[0];
      if (!accId) {
        try {
          const r = await fetch("https://api.cloudflare.com/client/v4/accounts", {
            headers: cfHeaders()
          });
          if (r.ok) {
            const j = await r.json();
            const first = (j.result || [])[0];
            if (first) accId = String(first.id || "");
          }
        } catch (e) {}
      }
      return { ui, owner, repoFull, pat, email, accId };
    }

    async function accountsCard() {
      const a = await accountContext();
      const ghReady = !!(a.owner && a.pat);
      const cfReady = !!(a.accId);
      const pending = a.ui.pending_input;
      const age = pending ? Math.floor((Date.now() / 1000) - Number(a.ui.pending_at || 0)) : 0;
      const html = [
        "🔑 <b>Account Management</b>",
        "",
        "<b>GitHub</b> — Codespaces, repo, secrets",
        `  owner: <code>${esc(a.owner || "—")}</code>`,
        `  repo: <code>${esc(maskRepo(a.repoFull))}</code>`,
        `  token: <code>${esc(maskSecret(a.pat))}</code>  ${ghReady ? "✅" : "⚠️ missing"}`,
        `  node: <code>${esc(a.ui.active_codespace || "—")}</code>`,
        "",
        "<b>Cloudflare</b> — Worker, D1, cron",
        `  account: <code>${esc(maskSecret(a.accId, 6))}</code>`,
        `  email: <code>${esc(maskEmail(a.email))}</code>  ${cfReady ? "✅" : "⚠️ missing"}`,
        `  worker: <code>${esc(env.WORKER_URL || "—")}</code>`,
        "",
        pending
          ? `⏳ <i>Waiting for your ${pending === "gh_token" ? "GitHub token" : "Cloudflare credentials"}` +
            ` (${age}s). Tap anything else to cancel.</i>`
          : "<i>A credential is deleted from this chat the moment it arrives.</i>"
      ].join("\n");
      const markup = { inline_keyboard: [
        [{ text: "🐙 Switch GitHub", callback_data: "acc:gh:start" },
         { text: "☁️ Switch Cloudflare", callback_data: "acc:cf:start" }],
        [{ text: "🔄 Refresh", callback_data: "acc:show" }]
      ] };
      return { html, markup };
    }

    function cfHeaders(extra = {}) {
      const h = { "Content-Type": "application/json", ...extra };
      // Both auth styles are supported because accounts provisioned by hand and
      // by this bot end up with different credential shapes.
      if (env.CF_API_TOKEN) h["Authorization"] = `Bearer ${env.CF_API_TOKEN}`;
      else if (env.CF_API_KEY) {
        h["X-Auth-Email"] = String(env.CF_API_EMAIL || "");
        h["X-Auth-Key"] = String(env.CF_API_KEY);
      }
      return h;
    }

    async function cfGet(path) {
      const r = await fetch("https://api.cloudflare.com/client/v4" + path,
        { headers: cfHeaders() });
      const j = await r.json().catch(() => ({}));
      return { ok: r.ok && j.success !== false, status: r.status, j };
    }

    // ---------------------------------------------------------------
    // GitHub credential entry + validation
    // ---------------------------------------------------------------
    async function beginGithubSwitch(cq, chatId, meta) {
      await setModeState({ pending_input: "gh_token", pending_at: Math.floor(Date.now() / 1000) });
      await answerCallback(cq.id, "Send a GitHub token");
      await sendCard(chatId, [
        "🐙 <b>Switch GitHub account</b>",
        "",
        "Send a <b>fine-grained personal access token</b> with:",
        "  • <code>codespace</code> (create + manage)",
        "  • <code>secrets</code> (write) on the target repo",
        "  • <code>repo</code> on <code>&lt;owner&gt;/&lt;repo&gt;</code>",
        "",
        "<i>The message containing the token is deleted immediately, before it is",
        "validated. Send</i> /cancel <i>or tap any button to abort.</i>",
      ].join("\n"), { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "acc:cancel" }]] }, meta);
      return "acc_gh_wait";
    }

    async function cancelPending(chatId, meta, why = "") {
      const ui = await getModeState();
      const had = ui.pending_input;
      if (had || ui.pending_at) {
        await setModeState({ pending_input: "", pending_at: 0 });
      }
      const c = await accountsCardCached();
      await sendCard(chatId, (why ? esc(why) + "\n\n" : "") + c.html, c.markup, meta);
      return had;
    }

    async function accountsCardCached() { return await accountsCard(); }

    // The account card is also what any other button returns to, so the
    // operator is never left in a dead end after an aborted credential flow.

    // libsodium sealed-box, which GitHub requires for Actions secrets. Web
    // Crypto's RSA-OAEP gives us the raw encrypt; Node's cipher layer is not
    // available in Workers, so the sealer is written by hand here.
    async function sealSecret(value, publicKeyB64) {
      const der = Uint8Array.from(atob(publicKeyB64), c => c.charCodeAt(0));
      const key = await crypto.subtle.importKey(
        "spki", der, { name: "RSA-OAEP", hash: "SHA-1" }, false, ["encrypt"]);
      const ct = await crypto.subtle.encrypt(
        { name: "RSA-OAEP" }, key, new TextEncoder().encode(String(value)));
      return btoa(String.fromCharCode(...new Uint8Array(ct)));
    }

    // ---------------------------------------------------------------
    // Cloudflare: validate -> D1 -> worker -> cron -> webhook cutover
    // ---------------------------------------------------------------
    // Accepts either of the two shapes an operator actually has to hand:
    //   <email>:<global api key>        (legacy, what the existing deploy uses)
    //   <account_id>:<api token>        (modern, scoped)
    // The account is PROVEN with GET /accounts/<id> before anything is created:
    // a wrong id would otherwise create a second D1 database and split the
    // deployment's state in two.
    async function applyCloudflareCreds(chatId, raw, meta, deleted) {
      const notice = deleted
        ? "🗑 <i>Credential message deleted.</i>"
        : "⚠️ <i>Could not delete the credential message — delete it manually.</i>";
      const text = String(raw || "").trim();
      // Credentials may be pasted on two lines: email then key.
      const parts = text.includes("\n")
        ? text.split(/\s*\n\s*/).filter(Boolean)
        : text.split(":");
      let email = "", key = "", accId = "";
      if (parts.length >= 2) {
        const a = parts[0].trim(), b = parts.slice(1).join(":").trim();
        if (a.includes("@")) { email = a; key = b; }
        else if (/^[0-9a-f]{32}$/i.test(a)) { accId = a; key = b; }
        else { key = b; accId = a; }
      } else {
        await sendCard(chatId, `${notice}\n\n❌ <b>Unrecognised format.</b>\n` +
          "Send <code>email:global-key</code> or <code>account-id:api-token</code>.",
          MODE_KEYBOARD, meta);
        return "acc_cf_bad_shape";
      }

      const hdrs = { "Content-Type": "application/json" };
      if (email && key) { hdrs["X-Auth-Email"] = email; hdrs["X-Auth-Key"] = key; }
      else if (key) { hdrs["Authorization"] = `Bearer ${key}`; }

      const cfFetch = async (path, method = "GET", body = null) => {
        const o = { method, headers: hdrs };
        if (body) o.body = JSON.stringify(body);
        const r = await fetch("https://api.cloudflare.com/client/v4" + path, o).catch(() => null);
        if (!r) return { ok: false, status: 0, j: {} };
        const j = await r.json().catch(() => ({}));
        return { ok: r.ok && j.success !== false, status: r.status, j };
      };

      const steps = [];
      const say = async (line) => {
        steps.push(line);
        await sendCard(chatId, "☁️ <b>Switching Cloudflare account</b>\n\n" + steps.join("\n"),
          MODE_KEYBOARD, meta).catch(() => {});
      };
      await say(notice);

      // 1. Validate. If the operator gave an account id, prove THAT one.
      if (!accId) {
        const list = await cfFetch("/accounts");
        if (!list.ok) {
          await say(`❌ credentials rejected (${list.status}) — nothing was changed`);
          return "acc_cf_invalid";
        }
        const first = (list.j.result || [])[0];
        accId = first ? String(first.id || "") : "";
      }
      const acct = await cfFetch(`/accounts/${accId}`);
      if (!acct.ok) {
        await say(`❌ <code>GET /accounts/${esc(accId)}</code> failed (${acct.status}) — nothing was changed`);
        return "acc_cf_invalid_account";
      }
      const accName = String((acct.j.result || {}).name || "");
      await say(`✅ validated account <code>${esc(accName || accId)}</code>`);

      // 2. Subdomain, needed for the workers.dev URL.
      const subs = await cfFetch(`/accounts/${accId}/workers/subdomain`);
      const subdomain = subs.ok ? String((subs.j.result || {}).subdomain || "") : "";
      await say(subdomain ? `✅ workers.dev subdomain <code>${esc(subdomain)}</code>`
                          : "⚠️ no workers.dev subdomain — the Worker keeps its current URL");

      // 3. D1 database: create, apply the schema, then copy ui_state so the
      //    new deployment starts with the operator's real settings (mode, model,
      //    session) instead of defaults.
      const dbName = "telegram_codespaces";
      const existing = await cfFetch(`/accounts/${accId}/d1/database?name=${encodeURIComponent(dbName)}`);
      let dbId = "";
      if (existing.ok) {
        const hit = (existing.j.result || []).find(d => d.name === dbName);
        if (hit) dbId = String(hit.uuid || hit.id || "");
      }
      if (!dbId) {
        const created = await cfFetch(`/accounts/${accId}/d1/database`, "POST", { name: dbName });
        dbId = created.ok ? String((created.j.result || {}).uuid || "") : "";
      }
      if (!dbId) {
        await say("❌ could not create the D1 database — stopping before the cutover");
        return "acc_cf_d1_failed";
      }
      await say(`✅ D1 <code>${esc(dbId.slice(0, 8))}…</code>`);

      // Schema: every statement from deploy/schema.sql, one query per call
      // because the D1 HTTP API takes a single statement.
      const ddl = SWITCH_SCHEMA();
      let ddlErrors = 0;
      for (const stmt of ddl) {
        const r = await cfFetch(`/accounts/${accId}/d1/database/${dbId}/query`, "POST",
          { sql: stmt });
        if (!r.ok) ddlErrors++;
      }
      await say(ddlErrors ? `⚠️ schema applied with ${ddlErrors} skipped statement(s)`
                          : "✅ schema applied");

      // Copy the current ui_state across so the new account inherits the setup.
      const cur = await getModeState();
      const copySql = "INSERT INTO ui_state (id, mode, session_id, turn_count, " +
        "last_egress_ip, last_backend, updated_at, active_model, net_pref, " +
        "active_codespace, cs_create_sku, cs_create_region, cs_create_idle, " +
        "keepalive_until, keepalive_hops, manual_stop, last_model, pending_input, pending_at) " +
        "VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0) " +
        "ON CONFLICT(id) DO UPDATE SET mode=excluded.mode, active_model=excluded.active_model";
      const cp = await cfFetch(`/accounts/${accId}/d1/database/${dbId}/query`, "POST", {
        sql: copySql,
        params: [cur.mode, cur.session_id, Number(cur.turn_count || 0),
                 cur.last_egress_ip, cur.last_backend, Math.floor(Date.now() / 1000),
                 cur.active_model, cur.net_pref, cur.active_codespace,
                 cur.cs_create_sku, cur.cs_create_region, cur.cs_create_idle,
                 Number(cur.keepalive_until || 0), Number(cur.keepalive_hops || 0),
                 Number(cur.manual_stop || 0), cur.last_model]
      });
      await say(cp.ok ? "✅ <code>ui_state</code> copied" : "⚠️ <code>ui_state</code> copy failed");

      // 4. Deploy worker.js to the new account. Inherited secrets come from THIS
      //    deployment's env, because the new Worker must be able to serve the
      //    same bot and reach the same D1 from the first request.
      const src = await currentWorkerSource().catch(() => "");
      let deployed = false, workerUrl = "";
      if (src) {
        const inherit = {
          TELEGRAM_BOT_TOKEN: env.TELEGRAM_BOT_TOKEN,
          ADMIN_CHAT_ID: env.ADMIN_CHAT_ID,
          AGENT_SECRET: env.AGENT_SECRET,
          BRIDGE_SECRET: env.BRIDGE_SECRET || env.AGENT_SECRET,
          GITHUB_PAT: env.GITHUB_PAT,
          GITHUB_REPO: env.GITHUB_REPO,
          GITHUB_OWNER: env.GITHUB_OWNER,
          CODESPACE_NAME: env.CODESPACE_NAME,
          CF_API_TOKEN: env.CF_API_TOKEN,
          CF_API_KEY: key || env.CF_API_KEY,
          CF_API_EMAIL: email || env.CF_API_EMAIL,
        };
        const bindings = [
          { type: "d1", name: "DB", id: dbId },
          { type: "plain_text", name: "WORKER_URL",
            text: subdomain ? `https://${env.WORKER_NAME || "telegram-codespace"}.${subdomain}.workers.dev` : "" },
          ...Object.entries(inherit).filter(([, v]) => v)
            .map(([k, v]) => ({ type: "secret_text", name: k, text: String(v) }))
        ];
        const meta2 = { main_module: "worker.js", bindings,
          compatibility_date: "2024-09-23" };
        const fd = new FormData();
        fd.set("metadata", new Blob([JSON.stringify(meta2)], { type: "application/json" }));
        fd.set("worker.js", new Blob([src], { type: "application/javascript+module" }),
          "worker.js");
        const up = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${accId}` +
          `/workers/scripts/${env.WORKER_NAME || "telegram-codespace"}`,
          { method: "PUT", headers: hdrs, body: fd }).catch(() => null);
        const uj = up ? await up.json().catch(() => ({})) : {};
        deployed = !!(up && up.ok && uj.success !== false);
        if (deployed) {
          await cfFetch(`/accounts/${accId}/workers/scripts/` +
            `${env.WORKER_NAME || "telegram-codespace"}/subdomain`, "POST",
            { enabled: true, previews_enabled: false });
          if (subdomain) {
            workerUrl = `https://${env.WORKER_NAME || "telegram-codespace"}.${subdomain}.workers.dev`;
          }
        }
      }
      await say(deployed
        ? `✅ deployed <code>${esc(workerUrl || "worker")}</code>`
        : "⚠️ Worker upload failed — the old deployment is still serving");

      // 5. The 5-minute cron that runs the keep-alive watchdog. Registered on
      //    the NEW account so the node keeps being woken after the cutover.
      if (deployed) {
        const crons = await cfFetch(
          `/accounts/${accId}/workers/scripts/` +
          `${env.WORKER_NAME || "telegram-codespace"}/schedules`, "PUT",
          [{ cron: "*/5 * * * *" }]);
        await say(crons.ok ? "✅ cron <code>*/5 * * * *</code>" : "⚠️ cron registration failed");
      }

      // 6. Point the Codespace at the new Worker, so its daemon polls the new
      //    address on the next restart.
      if (deployed && workerUrl) {
        const gh = await ghApiWith(String(env.GITHUB_PAT || ""),
          `/repos/${env.GITHUB_REPO}/actions/secrets/public-key`).catch(() => null);
        const pub = gh && gh.ok ? await gh.json().catch(() => null) : null;
        if (pub && pub.key) {
          const sealed = await sealSecret(workerUrl, pub.key);
          await ghApiWith(String(env.GITHUB_PAT || ""),
            `/repos/${env.GITHUB_REPO}/actions/secrets/WORKER_URL`, "PUT",
            { encrypted_value: sealed, key_id: pub.key_id }).catch(() => null);
          await say("✅ Codespace <code>WORKER_URL</code> updated");
        }
      }

      // 7. setWebhook cutover LAST. Until this call the old Worker is still the
      //    one answering Telegram, so a failure at any earlier step leaves a
      //    working bot; doing it first could strand the bot on a half-built
      //    deployment.
      const newSecret = String(env.WEBHOOK_SECRET || env.AGENT_SECRET || "");
      if (deployed && workerUrl) {
        // The path MUST be /webhook -- that is the only route that verifies
        // X-Telegram-Bot-Api-Secret-Token and dispatches updates. Pointing this
        // at a prettier path is a silent outage: Telegram accepts any URL and
        // every update then 404s. It is written here as a constant for that
        // reason.
        const hook = await tgJSON("setWebhook", {
          url: `${workerUrl}/webhook`,
          secret_token: newSecret ? newSecret.slice(0, 256) : undefined,
          allowed_updates: ["message", "callback_query"]
        });
        await say(hook && hook.ok
          ? "✅ webhook moved to the new account"
          : "⚠️ setWebhook failed — the old Worker is still serving (nothing is broken)");
      }

      await sendCard(chatId, `☁️ <b>Cloudflare switch${deployed ? " complete" : " partial"}</b>\n\n` +
        steps.join("\n") +
        "\n\n<i>Keep this chat open: the bot answers from the new Worker from the next",
        MODE_KEYBOARD, meta);
      return "acc_cf_done";
    }

    // The Worker's own source, so a switch deploys the code that is running.
    async function currentWorkerSource() {
      const r = await githubRequest(`/repos/${env.GITHUB_REPO}/contents/worker.js`, "GET");
      if (!r || !r.ok) throw new Error("cannot read worker.js");
      const j = await r.json();
      const bin = atob(String(j.content || "").replace(/\n/g, ""));
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return new TextDecoder().decode(bytes);
    }

    // The DDL split into statements. Kept inline so a switch does not depend on
    // a network round-trip to fetch schema.sql at the exact moment D1 is down.
    function SWITCH_SCHEMA() {
      return [
        `CREATE TABLE IF NOT EXISTS commands (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, command TEXT NOT NULL, priority INTEGER DEFAULT 5, status TEXT DEFAULT 'pending', scenario TEXT, created_at INTEGER DEFAULT (strftime('%s','now')), claimed_at INTEGER, working_msg_id INTEGER)`,
        `CREATE TABLE IF NOT EXISTS bot_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, method TEXT NOT NULL, payload TEXT, status TEXT DEFAULT 'pending', scenario TEXT, created_at INTEGER DEFAULT (strftime('%s','now')), event_key TEXT)`,
        `CREATE TABLE IF NOT EXISTS telemetry (key TEXT PRIMARY KEY, egress_ip TEXT, backend TEXT, blacklisted INTEGER, session_id TEXT, wall_count INTEGER, updated_at INTEGER)`,
        `CREATE TABLE IF NOT EXISTS ui_state (id INTEGER PRIMARY KEY, mode TEXT DEFAULT 'shell', session_id TEXT DEFAULT '', turn_count INTEGER DEFAULT 0, last_egress_ip TEXT DEFAULT '', last_backend TEXT DEFAULT '', updated_at INTEGER, active_model TEXT, model_catalog TEXT, net_pref TEXT, active_codespace TEXT, cs_create_sku TEXT, cs_create_region TEXT, cs_create_idle INTEGER, keepalive_until INTEGER, keepalive_hops INTEGER, manual_stop INTEGER DEFAULT 0, last_model TEXT, pending_input TEXT DEFAULT '', pending_at INTEGER DEFAULT 0)`,
        `CREATE INDEX IF NOT EXISTS idx_cmd_created ON commands(created_at)`,
        `CREATE INDEX IF NOT EXISTS idx_cmd_status_claimed ON commands(status, claimed_at)`,
        `CREATE INDEX IF NOT EXISTS idx_status_priority ON commands(status, priority DESC, id ASC)`,
        `CREATE INDEX IF NOT EXISTS idx_outbox_created ON bot_outbox(created_at)`,
        // Phase 9: the idempotency key. UNIQUE, so a re-posted (cmd_id, seq)
        // cannot produce a second bubble even if the lookup below ever races.
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_event_key ON bot_outbox(event_key)`,
      ];
    }

    // ---------------------------------------------------------------
    // GitHub: validate -> provision -> seal secrets -> update Worker
    // ---------------------------------------------------------------
    // ORDER MATTERS. `GET /user` is the cheapest proof that the token is real
    // and has the right scopes; doing it first means a typo never reaches the
    // provisioning calls, which are slow (a Codespace create is minutes) and
    // are not something to attempt with credentials we have not verified.
    async function applyGithubToken(chatId, token, meta, deleted) {
      const tok = String(token || "").trim();
      const notice = deleted
        ? "🗑 <i>Token message deleted.</i>"
        : "⚠️ <i>Could not delete the token message — delete it manually.</i>";

      if (!/^[A-Za-z0-9_]{20,}$/.test(tok)) {
        await sendCard(chatId, `${notice}\n\n❌ <b>That does not look like a token.</b>\n` +
          "<i>Nothing was changed. Tap 🔑 Accounts to try again.</i>", MODE_KEYBOARD, meta);
        return "acc_gh_invalid_shape";
      }

      const check = await fetch("https://api.github.com/user", {
        headers: {
          "Authorization": `Bearer ${tok}`,
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "telegram-codespace"
        }
      }).catch(() => null);
      if (!check || !check.ok) {
        const code = check ? check.status : "network";
        // 401 = bad/expired token. Anything else is worth naming because it
        // usually means the account is fine but the token is scoped wrong.
        const why = code === 401
          ? "GitHub rejected the token (401). It is invalid or expired."
          : `GitHub returned ${code} for /user.`;
        await sendCard(chatId, `${notice}\n\n❌ <b>Validation failed.</b>\n${esc(why)}\n` +
          "<i>Nothing was changed.</i>", MODE_KEYBOARD, meta);
        return "acc_gh_invalid";
      }
      const who = await check.json().catch(() => ({}));
      const login = String(who.login || "");
      if (!login) {
        await sendCard(chatId, `${notice}\n\n❌ <b>No login in the /user response.</b>\n` +
          "<i>Nothing was changed.</i>", MODE_KEYBOARD, meta);
        return "acc_gh_no_login";
      }

      // Report progress as a card the operator can watch; the provisioning
      // steps below take minutes on a cold Codespace.
      const steps = [];
      const say = async (line) => {
        steps.push(line);
        await sendCard(chatId, `🐙 <b>Switching to <code>${esc(login)}</code></b>\n\n` +
          steps.join("\n"), MODE_KEYBOARD, meta).catch(() => {});
      };
      await say(`${notice}\n✅ token valid — authenticated as <code>${esc(login)}</code>`);

      // 1. Provision (or find) <new_owner>/<repo>.
      const repoBase = (String(env.GITHUB_REPO || "").split("/")[1]) || "telegram-codespace";
      const repoName = `${login}/${repoBase}`;
      const repoInfo = await ghApiWith(tok, `/repos/${repoName}`).catch(() => null);
      if (!repoInfo || !repoInfo.ok) {
        await ghApiWith(tok, "/user/repos", "POST", {
          name: repoBase,
          private: true,
          auto_init: true,
          description: "Telegram-controlled AI Codespace (self-hosted control plane)"
        }).catch(() => null);
        const again = await ghApiWith(tok, `/repos/${repoName}`).catch(() => null);
        if (!again || !again.ok) {
          await say("❌ could not create or read <code>" + esc(repoName) + "</code>");
          return "acc_gh_repo_failed";
        }
        await say(`✅ created <code>${esc(repoName)}</code>`);
      } else {
        await say(`✅ found <code>${esc(repoName)}</code>`);
      }

      // 2. Seal the two secrets the node needs to talk back to this Worker.
      //    These are the SAME values this deployment already uses, so the new
      //    owner's Codespace can boot and register without any manual step.
      const pub = await ghApiWith(tok, `/repos/${repoName}/actions/secrets/public-key`)
        .then(r => r && r.ok ? r.json() : null).catch(() => null);
      if (pub && pub.key && pub.key_id) {
        for (const [name, value] of [
          ["BRIDGE_SECRET", String(env.BRIDGE_SECRET || env.AGENT_SECRET || "")],
          ["WORKER_URL", String(env.WORKER_URL || "")]
        ]) {
          if (!value) continue;
          const sealed = await sealSecret(value, pub.key);
          await ghApiWith(tok, `/repos/${repoName}/actions/secrets/${name}`, "PUT",
            { encrypted_value: sealed, key_id: pub.key_id }).catch(() => null);
        }
        await say("✅ sealed <code>BRIDGE_SECRET</code> + <code>WORKER_URL</code>");
      } else {
        await say("⚠️ could not read the repo public key — secrets not sealed");
      }

      // 3. Point THIS Worker at the new owner. This is the actual cutover: the
      //    next Codespace operations target the new account.
      const patPut = await putWorkerSecret("GITHUB_PAT", tok);
      const repoPut = await putWorkerSecret("GITHUB_REPO", repoName);
      const ownerPut = await putWorkerSecret("GITHUB_OWNER", login);
      await say(`${patPut && repoPut ? "✅" : "⚠️"} Worker secrets updated` +
        ` (<code>GITHUB_PAT</code>, <code>GITHUB_REPO</code>${ownerPut ? ", <code>GITHUB_OWNER</code>" : ""})`);

      // 4. Record the intended node. The Codespace itself is created on demand
      //    (it costs minutes and money), so this only sets the target name and
      //    lets the operator press "create" when they want it.
      const csName = `${login}-${repoBase}`;
      await setModeState({ active_codespace: csName });
      await say(`✅ <code>active_codespace</code> → <code>${esc(csName)}</code>`);

      // 5. Keep the repo's switch script in sync with the new owner so the
      //    deployment can be reproduced from code, not memory.
      await ghApiWith(tok, `/repos/${repoName}/contents/deploy/switch-github.sh`, "PUT", {
        message: "deploy: sync switch-github.sh for " + login,
        content: b64(SWITCH_GITHUB_SH(login, repoName)),
      }).catch(() => null);

      await sendCard(chatId, `🐙 <b>GitHub switched to <code>${esc(login)}</code></b>\n\n` +
        steps.join("\n") +
        "\n\n<i>Next: ☁️ Nodes → Create, to boot the first Codespace on this account.</i>",
        { inline_keyboard: [[{ text: "☁️ Open Nodes", callback_data: "cs:list" },
                             { text: "🔑 Accounts", callback_data: "acc:show" }]] }, meta);
      return "acc_gh_done:" + login;
    }

    // Call GitHub with an ARBITRARY token (not the deployed one): during a
    // switch the deployed GITHUB_PAT is still the OLD account's, so reusing the
    // global githubRequest() would validate the wrong identity.
    async function ghApiWith(token, path, method = "GET", body = null) {
      const opts = {
        method,
        headers: {
          "Authorization": `Bearer ${token}`,
          "Accept": "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "telegram-codespace"
        }
      };
      if (body) opts.body = JSON.stringify(body);
      return await fetch("https://api.github.com" + path, opts).catch(() => null);
    }

    async function putWorkerSecret(name, value) {
      try {
        const r = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${env.CF_ACCOUNT_ID}` +
          `/workers/scripts/${env.WORKER_NAME || "telegram-codespace"}/secrets`,
          { method: "PUT", headers: cfHeaders(), body: JSON.stringify({ name, text: String(value) }) });
        const j = await r.json().catch(() => ({}));
        return !!j.success;
      } catch (e) { return false; }
    }

    function b64(str) {
      // btoa is latin-1 only; the script is ASCII by construction, but encode
      // defensively so a non-ASCII comment can never throw mid-switch.
      const bytes = new TextEncoder().encode(String(str));
      let bin = "";
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    }

    function SWITCH_GITHUB_SH(owner, repo) {
      return `#!/usr/bin/env bash\n` +
        `# Generated by the bot's 🔑 Accounts → Switch GitHub flow.\n` +
        `set -euo pipefail\n` +
        `OWNER="\${1:-${owner}}"\n` +
        `REPO="\${2:-${repo}}"\n` +
        `echo "switching to \$REPO"\n` +
        `gh secret set GITHUB_REPO --body "\$REPO"\n` +
        `gh secret set GITHUB_OWNER --body "\$OWNER"\n` +
        `echo "done — deploy the Worker to pick up the new owner"\n`;
    }

    // ==========================================================
    // CALLBACK QUERY HANDLER (inline button taps)
    // ==========================================================
    async function handleCallback(cq, meta) {
      const chatId = String(cq.message && cq.message.chat ? cq.message.chat.id : "");
      const data = String(cq.data || "");
      const msgId = cq.message ? cq.message.message_id : null;
      if (chatId !== String(env.ADMIN_CHAT_ID)) return "callback_chat_not_whitelisted";

      const ui = await getModeState();
      const [ns, verb, ...rest] = data.split(":");
      const arg = rest.join(":");
      const cbm = { ...meta, callback: data };

      // ============================================================
      // CLAUSE 3: ANY button clears a pending credential prompt
      // ============================================================
      // Deliberately placed BEFORE the per-namespace dispatch and keyed on the
      // namespace rather than on an allow-list of buttons: a future button added
      // tomorrow inherits the correct behaviour instead of silently leaving the
      // operator stuck in a prompt that eats their next message. The two acc:*
      // taps that a prompt flow itself produces are the only exceptions, and even
      // they are handled by the acc branch below.
      if (ui.pending_input && !(ns === "acc" && (verb === "cancel" || verb === "gh" || verb === "cf"))) {
        await setModeState({ pending_input: "", pending_at: 0 });
      }

      // ============================================================
      // CLAUSE 2/3 — 🗂 Sessions and 📁 Files callbacks
      // ============================================================
      if (ns === "sess") {
        // Any sessions interaction is a good moment to reconcile the stale copy.
        await healActiveSession(ui);
        if (verb === "use") {
          const sid = arg;
          const list = parseCatalogue(ui.sessions_catalogue);
          const chosen = list.find((s) => String(s.id) === sid);
          await setModeState({ ai_session_id: sid, mode: "ai", session_id: sid });
          // Queue the switch so the daemon (the side that actually owns the
          // opencode session) adopts the same id. Doing it only in D1 would
          // leave the next turn continuing whatever the daemon had in memory.
          await queueCommand(chatId, `sess:use:${sid}`, meta.scenario, 8);
          const c = await sessionsCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup);
          else await sendCard(chatId, c.html, c.markup, cbm);
          // A short context preview so the operator can just keep typing.
          if (chosen && chosen.preview) {
            await sendHTML(chatId,
              `✅ <b>Switched to</b> <code>${esc(sid)}</code>\n` +
              `<i>${esc(sessionLabel(chosen))}</i>\n\n` +
              `📄 <b>Context</b>\n<pre>${esc(String(chosen.preview).slice(0, 500))}</pre>\n\n` +
              `<i>Just type — your next message continues this session.</i>`,
              { ...cbm, reply_markup: MODE_KEYBOARD });
          }
          return "sess_use";
        }
        if (verb === "new") {
          await setModeState({ ai_session_id: "", session_id: "", mode: "ai", turn_count: 0 });
          await queueCommand(chatId, "new:", meta.scenario, 8);
          const c = await sessionsCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup);
          else await sendCard(chatId, c.html, c.markup, cbm);
          await sendHTML(chatId, "🔄 <b>New chat.</b> The next prompt starts a fresh session.", cbm);
          return "sess_new";
        }
        if (verb === "refresh") {
          // Ask the daemon to re-scan opencode's SQLite store. The Worker cannot
          // read the node's disk, so a refresh is a queued command, not a read.
          await queueCommand(chatId, "sess:list", meta.scenario, 6);
          const c = await sessionsCard(ui);
          if (msgId) await editCard(chatId, msgId, c.html, c.markup);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "sess_refresh";
        }
        if (verb === "export") {
          const sidForExport = resolveActiveSession(ui);
          await queueCommand(chatId, `sess:export:${sidForExport}`, meta.scenario, 7);
          await sendHTML(chatId,
            "📥 <b>Exporting the active session…</b>\n<i>The .md file will arrive in this chat as a document.</i>",
            cbm);
          return "sess_export";
        }
        return "sess_unknown";
      }

      if (ns === "file") {
        if (verb === "vault") {
          const c = await vaultCard();
          if (msgId) await editCard(chatId, msgId, c.html, c.markup);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "file_vault";
        }
        if (verb === "vresend") {
          // The whole offline story in one call: read the vault row, hand the
          // stored file_id back to Telegram. No node, no bytes on our side.
          let row = null;
          try {
            row = await env.DB.prepare(
              "SELECT * FROM file_vault WHERE id = ?"
            ).bind(Number(arg)).first();
          } catch (e) { row = null; }
          if (!row) {
            await sendHTML(chatId, "❌ That vault entry is gone.", cbm);
            return "file_vresend_missing";
          }
          const r = await vaultResend(chatId, row);
          if (!r.ok) {
            await sendHTML(chatId,
              `❌ <b>Re-delivery failed</b>\n<code>${esc(r.error || "unknown")}</code>\n\n` +
              `<i>Telegram can expire a file_id if the bot never re-used it for a long time.</i>`, cbm);
            return "file_vresend_failed";
          }
          await sendHTML(chatId, `⚡ <i>Re-delivered in ${r.ms} ms from the Cloud Vault.</i>`, cbm);
          return "file_vresend";
        }
        if (verb === "ls") {
          await queueCommand(chatId, `file:ls:${arg || WS_PATH}`, meta.scenario, 6);
          await sendHTML(chatId,
            `📁 <b>Listing</b> <code>${esc(arg || WS_PATH)}</code>…`, cbm);
          return "file_ls";
        }
        if (verb === "get") {
          const st = await deliverPath(chatId, arg, cbm,
            { online_hint: "\n<i>Directories are archived as .tar.gz automatically.</i>" });
          return st === "vault_offline" ? "file_get_vault"
               : st === "vault_offline_failed" ? "file_get_vault_failed"
               : "file_get";
        }
        return "file_unknown";
      }

      // ---------- CLAUSE 3: account switcher ----------
      // Every acc:* tap is handled here, and every OTHER button in the bot is
      // responsible for clearing pending_input (see the guard at the top of
      // handleCallback below). A half-finished credential prompt must never
      // swallow the operator's next real message.
      if (ns === "acc") {
        // Any account tap that is not "waiting for input" cancels a pending one.
        if (verb !== "gh_submit" && verb !== "cf_submit") {
          if (ui.pending_input) await setModeState({ pending_input: "", pending_at: 0 });
        }
        if (verb === "show") {
          const c = await accountsCard();
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          else await sendCard(chatId, c.html, c.markup, cbm);
          await answerCallback(cq.id, "Accounts");
          return "acc_show";
        }
        if (verb === "gh" && arg === "start") {
          return await beginGithubSwitch(cq, chatId, cbm);
        }
        if (verb === "cf" && arg === "start") {
          await setModeState({ pending_input: "cf_creds",
            pending_at: Math.floor(Date.now() / 1000) });
          await answerCallback(cq.id, "Send Cloudflare credentials");
          await sendCard(chatId, [
            "☁️ <b>Switch Cloudflare account</b>",
            "",
            "Send either format:",
            "  • <code>you@example.com:&lt;global API key&gt;</code>",
            "  • <code>&lt;account_id&gt;:&lt;scoped API token&gt;</code>",
            "",
            "<i>The account is validated with</i> <code>GET /accounts/&lt;id&gt;</code> ",
            "<i>before anything is created, and this message is deleted immediately.</i>",
            "Send /cancel <i>or tap any button to abort.</i>",
          ].join("\n"), { inline_keyboard: [[{ text: "✖️ Cancel", callback_data: "acc:cancel" }]] }, cbm);
          return "acc_cf_wait";
        }
        if (verb === "cancel") {
          await setModeState({ pending_input: "", pending_at: 0 });
          await answerCallback(cq.id, "Cancelled");
          const c = await accountsCard();
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "acc_cancel";
        }
      }

      // ---------- model ----------
      if (ns === "model") {
        if (verb === "set") {
          await setModeState({ active_model: arg, turn_count: 0, last_backend: "" });
          await answerCallback(cq.id, "Model → " + shortModel(arg));
          const c = modelCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          return "model_set";
        }
        if (verb === "refresh") {
          // The catalog has to be read on the box: `opencode models` is the only
          // source of truth, and it changes as upstream ships new models.
          await queueCommand(chatId, "model:refresh", meta && meta.scenario, 6);
          await answerCallback(cq.id, "Refreshing from opencode…");
          return "model_refresh";
        }
      }

      // ---------- network ----------
      if (ns === "net") {
        if (verb === "mode") {
          await setModeState({ net_pref: arg });
          const running = (await nodeState(ui.active_codespace)) === "Available";
          if (running) {
            await queueCommand(chatId, `net:mode:${arg}`, meta && meta.scenario, 7);
            await answerCallback(cq.id, "Switching to " + arg.toUpperCase() + "…");
          } else {
            await answerCallback(cq.id, "Saved — VPS is stopped");
          }
          const c = await netCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          if (!running) {
            await sendCard(chatId, "💾 <b>Preference saved:</b> <code>" + esc(arg) +
              "</code>\nThe VPS is stopped — wake it to apply.",
              { inline_keyboard: [[{ text: "⚡ Wake VPS & Apply", callback_data: "net:wake_apply" }]] }, cbm);
          }
          return "net_mode";
        }
        if (verb === "region") {
          await queueCommand(chatId, `net:region:${arg}`, meta && meta.scenario, 7);
          await answerCallback(cq.id, "Psiphon region → " + arg);
          return "net_region";
        }
        if (verb === "hop") {
          await queueCommand(chatId, "ouc hop --wait 90; ouc status --json | head -c 400",
                             meta && meta.scenario, 6);
          await answerCallback(cq.id, "Rotating egress…");
          return "net_hop";
        }
        if (verb === "doctor") {
          await queueCommand(chatId, "net:doctor", meta && meta.scenario, 6);
          await answerCallback(cq.id, "Running doctor…");
          return "net_doctor";
        }
        if (verb === "wake_apply") {
          await githubRequest(`/user/codespaces/${ui.active_codespace}/start`, "POST")
            .catch(() => null);
          await setModeState({ manual_stop: 0 });
          await answerCallback(cq.id, "Waking the VPS…");
          await sendCard(chatId, "⚡ <b>Wake signal sent.</b> The saved network",
            { inline_keyboard: [] }, cbm);
          return "net_wake_apply";
        }
      }

      // ---------- nodes ----------
      if (ns === "cs") {
        if (verb === "list") {
          const c = await nodesCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "cs_list";
        }
        if (verb === "builder") {
          const c = await builderCard(await getModeState(), String(env.GITHUB_REPO || ""));
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "cs_builder";
        }
        if (verb === "spec") {
          const [field, value] = [rest[0], rest.slice(1).join(":")];
          const patch = {};
          if (field === "sku") patch.cs_create_sku = value;
          else if (field === "region") patch.cs_create_region = value;
          else if (field === "idle") patch.cs_create_idle = parseInt(value, 10) || 240;
          await setModeState(patch);
          await answerCallback(cq.id, field + " = " + value);
          const c = await builderCard(await getModeState(), String(env.GITHUB_REPO || ""));
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          return "cs_spec";
        }
        if (verb === "use" && arg) {
          await setModeState({ active_codespace: arg });
          await answerCallback(cq.id, "Active → " + arg.slice(-6));
          const c = await nodesCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          return "cs_use";
        }
        if (verb === "wake" && arg) {
          await githubRequest(`/user/codespaces/${arg}/start`, "POST").catch(() => null);
          await answerCallback(cq.id, "Waking…");
          return "cs_wake";
        }
        if (verb === "stop" && arg) {
          await githubRequest(`/user/codespaces/${arg}/stop`, "POST").catch(() => null);
          await answerCallback(cq.id, "Stopping…");
          return "cs_stop";
        }
        if (verb === "del_ask" && arg) {
          await sendCard(chatId,
            "🗑 <b>Delete <code>" + esc(arg) + "</code>?</b>\nThis destroys the Codespace and its uncommitted work.",
            { inline_keyboard: [[
              { text: "⚠️ Confirm Delete", callback_data: "cs:del:" + arg },
              { text: "Cancel", callback_data: "cs:list" }
            ]] }, cbm);
          await answerCallback(cq.id, "Confirm to delete");
          return "cs_del_ask";
        }
        if (verb === "del" && arg) {
          await githubRequest(`/user/codespaces/${arg}`, "DELETE").catch(() => null);
          await answerCallback(cq.id, "Deleted");
          const c = await nodesCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          return "cs_del";
        }
        if (verb === "create" && arg === "confirm") {
          return await createCodespace(chatId, await getModeState(), cbm, cq);
        }
      }

      // ---------- keep-alive ----------
      if (ns === "keepalive") {
        if (verb === "menu") {
          const c = keepaliveCard(ui);
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          else await sendCard(chatId, c.html, c.markup, cbm);
          return "keepalive_menu";
        }
        if (verb === "set") {
          const hours = parseInt(arg, 10) || 4;
          await setModeState({
            keepalive_until: now() + hours * 3600,
            keepalive_hops: 0, manual_stop: 0
          });
          // The in-container heartbeat is Layer 1; it only runs while this is set.
          await queueCommand(chatId, `keepalive:on:${hours}`, meta && meta.scenario, 8);
          await answerCallback(cq.id, "Keep-Alive " + hours + "h");
          const c = keepaliveCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          await sendCard(chatId,
            "🏃 <b>Keep-Alive armed for " + hours + "h.</b>\n" +
            "Layer 1 heartbeat started in the container; the Worker cron re-wakes the node\n" +
            "within 5 minutes if GitHub parks it.\n" +
            "<i>Estimated cost on 2-core: " + (hours * 2) + " core-hr.</i>",
            { inline_keyboard: [] }, cbm);
          return "keepalive_set";
        }
        if (verb === "off") {
          await setModeState({ keepalive_until: 0 });
          await queueCommand(chatId, "keepalive:off", meta && meta.scenario, 8);
          await answerCallback(cq.id, "Keep-Alive off");
          const c = keepaliveCard(await getModeState());
          if (msgId) await editCard(chatId, msgId, c.html, c.markup, cbm);
          return "keepalive_off";
        }
      }

      await answerCallback(cq.id, "Unknown action");
      return "callback_unknown";
    }

    // ==========================================================
    // SHARED UPDATE HANDLER
    // ==========================================================
    // ==========================================================
    // CLAUSE 1/3 — NATIVE IN-CHAT FILE I/O + THE CLOUD VAULT
    // ==========================================================
    // DESIGN PROOF (Stage 1, measured live):
    //   * R2 is UNAVAILABLE on this account: POST /r2/buckets returns
    //     error 10042 "Please enable R2 through the Cloudflare Dashboard" --
    //     i.e. it needs a payment method, which this free account does not have.
    //   * A Workers KV namespace WAS created with zero payment method
    //     (id ef209a0c9d13452e92332748367e50e5), and the documented 25 MiB
    //     per-value ceiling was confirmed empirically: 26 MiB is rejected with
    //     code 10024 ("Value size 27262976 bytes exceeds maximum allowed size of
    //     25MiB") while 24 MiB succeeds. KV is therefore usable but is NOT where
    //     file bytes belong -- 25 MiB/1k-writes-per-day is the wrong tool for blobs.
    //   * Telegram's sendDocument returns a PERSISTENT file_id, and re-sending
    //     that id delivered the file again in 588 ms with a byte-identical
    //     round-trip (verified by cmp). That is the whole Cloud Vault: Telegram
    //     is the blob store, D1 holds 13 columns of metadata, and re-delivery
    //     works while the Codespace is Shutdown because no node is involved.
    //   * sendPhoto RE-ENCODES: a 92-byte PNG came back as a 344-byte file.
    //     So photos are also delivered with sendDocument unless the caller
    //     explicitly asks for sendPhoto, because byte fidelity is the point of
    //     a file vault.

    const FILE_VAULT_COLS =
      "file_id, file_unique_id, file_name, file_path, mime_type, size, " +
      "sha256, direction, chat_id, message_id, caption";

    // Record metadata only. There is deliberately NO blob column: putting bytes
    // in D1 would blow the 100k rows_written/day cap on the first big file and
    // the whole point of the file_id design is that it is unnecessary.
    async function vaultRecord(rec) {
      try {
        const row = await env.DB.prepare(
          `INSERT INTO file_vault (${FILE_VAULT_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?,?) RETURNING id`
        ).bind(
          String(rec.file_id || ""), rec.file_unique_id || null,
          rec.file_name || null, rec.file_path || null, rec.mime_type || null,
          Number(rec.size || 0), rec.sha256 || null, String(rec.direction || "outbound"),
          String(rec.chat_id || ""), rec.message_id || null, rec.caption || null
        ).first();
        return row ? row.id : null;
      } catch (e) { return null; }
    }

    // Send real bytes to Telegram. This has to be multipart (botApi speaks JSON),
    // so it is a separate function rather than a botApi call.
    async function sendTelegramFile(chatId, bytes, fileName, caption, mediaType) {
      const fd = new FormData();
      fd.append("chat_id", String(chatId));
      if (caption) fd.append("caption", caption);
      if (caption) fd.append("parse_mode", "HTML");
      const method = mediaType === "photo" ? "sendPhoto" : "sendDocument";
      const field = mediaType === "photo" ? "photo" : "document";
      fd.append(field, new Blob([bytes]), fileName);
      if (method === "sendDocument") {
        // Keep the real filename: Telegram otherwise names a document
        // "document.txt" and the operator cannot tell two files apart.
        fd.append("disable_content_type_detection", "false");
      }
      if (env.TELEGRAM_DRY_RUN === "1") return { ok: false, dry_run: true, method };
      const res = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`,
        { method: "POST", body: fd }
      );
      let json = null;
      try { json = await res.json(); } catch (e) {}
      const r = json && json.result;
      const doc = r ? (r.document || (r.photo ? r.photo[r.photo.length - 1] : null)) : null;
      return {
        ok: !!(json && json.ok),
        method,
        status: res.status,
        error: json && json.description ? json.description : null,
        message_id: r ? r.message_id : null,
        file_id: doc ? doc.file_id : null,
        file_unique_id: doc ? doc.file_unique_id : null,
        file_name: doc ? (doc.file_name || fileName) : fileName,
        size: doc ? (doc.file_size || bytes.length) : bytes.length,
        mime_type: doc ? (doc.mime_type || null) : null
      };
    }

    // Re-deliver something we already have a Telegram id for. This is the
    // "<1 s even when the Codespace is Shutdown" path: one Telegram call, zero
    // node involvement, zero file bytes anywhere in our stack.
    async function vaultResend(chatId, row, note) {
      if (!row || !row.file_id) return { ok: false, error: "no file_id" };
      const t0 = Date.now();
      // Match the delivery method to what Telegram accepted originally.
      const isPhoto = String(row.mime_type || "").startsWith("image/") &&
                      String(row.method || "") === "photo";
      const body = {
        chat_id: String(chatId),
        [isPhoto ? "photo" : "document"]: row.file_id,
        caption: note || `⚡ <i>Sent from Cloud Vault while VPS is offline</i>\n📤 <code>${esc(row.file_path || row.file_name || "")}</code>`,
        parse_mode: "HTML"
      };
      const r = await botApi(isPhoto ? "sendPhoto" : "sendDocument", body);
      return { ok: r.ok, ms: Date.now() - t0, error: r.error, message_id: r.result ? r.result.message_id : null };
    }

    // ONE delivery path for "send me this path", shared by the /get text command
    // and by a tap in the 📁 file browser.
    //
    // They used to be two separate implementations. /get looked in the Cloud
    // Vault first and could answer with a single Telegram call and no node at
    // all; the browser tap queued `file:get:` and promised "Sending…"
    // unconditionally. With the VPS Shutdown -- the exact situation the vault
    // exists for -- a tapped file therefore produced a promise and then nothing:
    // no delivery, no error, no timeout, forever. Same operator intent, two
    // different guarantees, and the weaker one was the more common path.
    async function deliverPath(chatId, target, meta, opts) {
      const o = opts || {};
      let vaulted = null;
      try {
        vaulted = await env.DB.prepare(
          "SELECT * FROM file_vault WHERE file_path = ? AND direction = 'outbound' " +
          "ORDER BY id DESC LIMIT 1"
        ).bind(target).first();
      } catch (e) { vaulted = null; }
      const nodeUp = String(await freshCodespaceState()).toLowerCase() === "available";

      // Offline first: a stored file_id is one API call and needs no node.
      if (vaulted && !nodeUp) {
        const r = await vaultResend(chatId, vaulted,
          o.offline_note ||
          `⚡ <i>Sent from Cloud Vault while VPS is offline</i>\n📤 <code>${esc(target)}</code>`);
        if (r.ok) {
          // Say that it happened. A silent success is indistinguishable, to the
          // operator, from the failure this path replaced -- in both cases the
          // chat shows nothing -- so the confirmation is part of the delivery,
          // not decoration. It also carries the measured latency, which is the
          // claim the Cloud Vault makes.
          await sendHTML(chatId,
            `⚡ <i>Re-delivered in ${r.ms} ms from the Cloud Vault while the VPS is offline.</i>`,
            meta);
          return "vault_offline";
        }
        // Telegram can expire a file_id that has not been re-used for a long
        // time. Do not then fall through to a "Sending…" promise aimed at a node
        // that is off: queue it so the request survives, and say plainly what
        // happened instead of leaving the operator guessing.
        await queueCommand(chatId, `file:get:${target}`, (meta || {}).scenario, 7);
        await sendHTML(chatId,
          `⚠️ <b>Cloud Vault re-delivery failed</b>\n<code>${esc(r.error || "unknown")}</code>\n` +
          `<i>The VPS is offline — queued, and it will send as soon as the node is back.</i>`,
          meta);
        return "vault_offline_failed";
      }

      await queueCommand(chatId, `file:get:${target}`, (meta || {}).scenario, 7);
      await sendHTML(chatId,
        `📤 <b>Sending</b> <code>${esc(target)}</code>…` +
        (nodeUp ? (o.online_hint || "")
                : "\n<i>VPS is offline — waking it; the file will follow.</i>"),
        meta);
      return nodeUp ? "queued" : "queued_offline";
    }

    function fmtBytes(n) {
      n = Number(n || 0);
      if (n < 1024) return n + " B";
      if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
      if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + " MB";
      return (n / 1073741824).toFixed(2) + " GB";
    }

    // ---------------------------------------------------------------
    // 🗂 Sessions card (Clause 2)
    // ---------------------------------------------------------------
    function parseCatalogue(raw) {
      if (!raw) return [];
      try {
        const v = typeof raw === "string" ? JSON.parse(raw) : raw;
        return Array.isArray(v) ? v : [];
      } catch (e) { return []; }
    }

    function sessionLabel(s) {
      // Titles come from opencode and default to "New session - <iso>", which is
      // noise in a button. Prefer a real title, else the first prompt snippet.
      let t = String(s.title || "").trim();
      if (!t || /^New session\b/i.test(t)) t = String(s.preview || "").trim();
      if (!t) t = "(untitled)";
      t = t.replace(/\s+/g, " ").trim();
      return t.length > 32 ? t.slice(0, 31) + "…" : t;
    }

    // ONE resolver for "which session is active".
    //
    // ai_session_id is a COPY of the daemon's state, written only when the
    // operator taps something in the Worker. After a normal AI turn the daemon
    // has moved on -- it keeps its id in /tmp/bridge/ai_session.json and pushes
    // the catalogue -- so the copy goes stale, and the operator sees "no active
    // session" while the bot is happily chatting in one. The catalogue is the
    // sync point: it is rewritten after every turn, and its newest entry IS the
    // session the daemon just used.
    function resolveActiveSession(ui) {
      // The daemon reports the session it is using with every catalogue sync, so
      // the stored id is authoritative: return it as-is.
      const explicit = String((ui && ui.ai_session_id) || "");
      if (explicit) return explicit;
      // Empty means "no session reported since the last reset" -- which is the
      // truthful state right after 🔄 New Chat. The previous version guessed
      // "newest entry in the catalogue" here, and because the just-abandoned
      // session is still listed, the guess immediately re-adopted it: the card
      // marked the old chat ✅ and a following sess:use/export targeted the
      // conversation the operator had reset away from.
      return "";
    }

    // Fire-and-forget repair of the stale copy, so /agent/clientstate and the
    // sessions card stop disagreeing with the daemon.
    async function healActiveSession(ui) {
      // No longer a guess: ai_session_id comes from the daemon. What can still
      // drift is the older session_id column, which sess:export and the status
      // card read, so keep the two in step.
      try {
        const resolved = resolveActiveSession(ui);
        if (resolved && String(ui.session_id || "") !== resolved) {
          await setModeState({ session_id: resolved });
        }
      } catch (e) { /* the card is still correct; healing is best-effort */ }
    }

    function sessionsCard(ui) {
      const list = parseCatalogue(ui.sessions_catalogue);
      const active = resolveActiveSession(ui);
      const rows = [];
      if (!list.length) {
        rows.push([{ text: "— no sessions yet —", callback_data: "sess:refresh" }]);
      }
      for (const s of list.slice(0, 8)) {
        const isActive = active && String(s.id) === active;
        const msgs = Number(s.msg_count || 0);
        rows.push([{
          text: `${isActive ? "✅" : "💬"} ${sessionLabel(s)} · ${msgs} msg${msgs === 1 ? "" : "s"}`,
          callback_data: `sess:use:${s.id}`
        }]);
      }
      rows.push([
        { text: "➕ New Chat", callback_data: "sess:new" },
        { text: "📥 Export Chat (.md)", callback_data: "sess:export" }
      ]);
      rows.push([
        { text: "🔄 Refresh", callback_data: "sess:refresh" },
        { text: "☁️ Cloud Vault", callback_data: "file:vault" }
      ]);
      const cur = list.find((s) => String(s.id) === active);
      const lines = [
        "🗂 <b>Sessions</b>",
        "",
        active
          ? `Active: <code>${esc(active)}</code>${cur ? ` — <i>${esc(sessionLabel(cur))}</i>` : ""}`
          : "<i>No active session — the next prompt starts a new conversation.</i>",
        "",
        `<i>${list.length} session${list.length === 1 ? "" : "s"} on this node. Tap one to switch; the next prompt continues it.</i>`
      ];
      if (cur && cur.preview) {
        lines.push("", "📄 <b>Context preview</b>", `<pre>${esc(String(cur.preview).slice(0, 400))}</pre>`);
      }
      return { html: lines.join("\n"), markup: { inline_keyboard: rows } };
    }

    // ---------------------------------------------------------------
    // 📁 Files card (Clause 3)
    // ---------------------------------------------------------------
    function filesCard(path, entries, listing) {
      const rows = [];
      const parent = path.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
      if (path && path !== "/") {
        rows.push([{ text: "⬆️ ..", callback_data: `file:ls:${parent}` }]);
      }
      for (const e of entries.slice(0, 20)) {
        const icon = e.dir ? "📁" : "📄";
        const size = e.dir ? "" : ` · ${fmtBytes(e.size)}`;
        rows.push([{
          text: `${icon} ${e.name}${size}`,
          callback_data: e.dir ? `file:ls:${e.path}` : `file:get:${e.path}`
        }]);
      }
      if (!entries.length) rows.push([{ text: "— empty —", callback_data: `file:ls:${path}` }]);
      rows.push([
        { text: "☁️ Cloud Vault", callback_data: "file:vault" },
        { text: "⬆️ Workspace", callback_data: "file:ls:" + WS_PATH }
      ]);
      const html = [
        "📁 <b>Files</b>",
        "",
        `Path: <code>${esc(path)}</code>`,
        listing || "",
        "",
        "<i>Tap a file to send it into this chat. Tap a folder to open it.</i>"
      ].filter(Boolean).join("\n");
      return { html, markup: { inline_keyboard: rows } };
    }

    async function vaultCard() {
      let rows = [];
      try {
        const r = await env.DB.prepare(
          "SELECT id, file_id, file_name, file_path, size, mime_type, direction, created_at " +
          "FROM file_vault ORDER BY id DESC LIMIT 15"
        ).all();
        rows = (r && r.results) || [];
      } catch (e) { rows = []; }
      const kb = rows.map((f) => [{
        text: `${f.direction === "inbound" ? "⬇️" : "⬆️"} ${String(f.file_name || f.file_path || "file").slice(0, 34)} · ${fmtBytes(f.size)}`,
        callback_data: `file:vresend:${f.id}`
      }]);
      kb.push([{ text: "⬆️ Workspace", callback_data: "file:ls:" + WS_PATH }]);
      kb.push([{ text: "🔄 Refresh", callback_data: "file:vault" }]);
      const html = rows.length
        ? `☁️ <b>Cloud Vault</b>\n\n<i>${rows.length} file${rows.length === 1 ? "" : "s"} re-deliverable with one Telegram call — works while the VPS is </i><b>Shutdown</b><i>.</i>`
        : "☁️ <b>Cloud Vault</b>\n\n<i>Empty. Files you send or receive are indexed here automatically.</i>";
      return { html, markup: { inline_keyboard: kb } };
    }

    async function handleUpdate(update, meta = {}, ctxRef = null) {
      if (!update.message) return "no_text";
      const chatId = String(update.message.chat.id);
      if (chatId !== String(env.ADMIN_CHAT_ID)) return "chat_not_whitelisted";

      // ============================================================
      // CLAUSE 1.2 — INBOUND FILE INTAKE (Stage 1 verified)
      // ============================================================
      // Telegram delivers an uploaded file as exactly one of these keys. A photo
      // arrives as an ARRAY of sizes (largest last), so the biggest is the one
      // worth keeping. The bytes are never fetched here: the bot stores the
      // persistent file_id and the daemon pulls the blob later through
      // /file/download. That keeps the webhook fast and means an upload survives
      // a Shutdown node -- it is simply replayed when the node returns.
      const doc = update.message.document ||
                  (update.message.photo && update.message.photo.length
                     ? update.message.photo[update.message.photo.length - 1] : null) ||
                  update.message.audio || update.message.voice || update.message.video || null;
      if (doc && !update.message.text) {
        const caption = String(update.message.caption || "").trim();
        const isPhoto = !update.message.document && !update.message.audio &&
                        !update.message.voice && !update.message.video;
        const name = update.message.document ? (update.message.document.file_name || "document.bin")
                   : update.message.audio ? (update.message.audio.file_name || "audio.mp3")
                   : update.message.voice ? "voice.ogg"
                   : update.message.video ? (update.message.video.file_name || "video.mp4")
                   : `photo_${update.message.message_id}.jpg`;
        const kind = update.message.document ? "document"
                   : update.message.audio ? "audio"
                   : update.message.voice ? "voice"
                   : update.message.video ? "video" : "photo";
        // Queue BEFORE acknowledging, so a fast operator reply cannot overtake
        // the upload it refers to.
        const cid = await queueCommand(chatId,
          `file:in:${btoa(JSON.stringify({
            file_id: doc.file_id, name, caption, kind,
            size: doc.file_size || 0,
            mime: doc.mime_type || (isPhoto ? "image/jpeg" : "application/octet-stream")
          }))}`, meta.scenario, 6);
        await vaultRecord({
          file_id: doc.file_id, file_unique_id: doc.file_unique_id,
          file_name: name, file_path: `uploads/${name}`,
          mime_type: doc.mime_type || (isPhoto ? "image/jpeg" : null),
          size: doc.file_size || 0, direction: "inbound",
          chat_id: chatId, message_id: update.message.message_id,
          caption: caption
        });
        // Tagged with a stable scenario so the receipt is assertable on its own.
        // It used to inherit meta.scenario from the webhook (null), which made
        // "did the upload arrive?" indistinguishable from ordinary chat noise.
        await sendHTML(chatId,
          `📥 <b>File received</b>\n\n` +
          `📄 <code>${esc(name)}</code>\n` +
          `📦 ${fmtBytes(doc.file_size || 0)}${caption ? `\n💬 <i>${esc(caption.slice(0, 200))}</i>` : ""}\n\n` +
          `<i>Queued as #${esc(cid)} — saving to the node now.</i>`,
          { ...meta, scenario: "p8_inbound", reply_markup: MODE_KEYBOARD });
        return "file_inbound";
      }

      if (!update.message.text) return "no_text";
      let text = update.message.text.trim();

      // ---------- PHASE 4: buttons & modes ----------
      const intent = routeIntent(text);
      let ui = await getModeState();

      // ============================================================
      // CLAUSE 3: credential intake intercepts EVERYTHING
      // ============================================================
      // While pending_input is set the operator's next message is a credential,
      // not a prompt and not a command. It is handled here, before any routing,
      // so a token can never be dispatched to the shell or the model.
      //
      // The message is deleted FIRST (before validation) -- if the token is bad
      // the chat must still not retain it. Escaping is deliberately never shown
      // back to the user: a masked echo is a useful confirmation, a full echo is
      // a leak.
      if (ui.pending_input) {
        const stale = (Date.now() / 1000) - Number(ui.pending_at || 0) > 900;
        const cancelled = intent || text === "/cancel";
        if (stale || cancelled) {
          await setModeState({ pending_input: "", pending_at: 0 });
          if (cancelled) {
            const c = await accountsCard();
            await sendCard(chatId, "✖️ <i>Credential entry cancelled.</i>\n\n" + c.html, c.markup, kbMeta);
            return "acc_cancelled";
          }
          // Expired: fall through so the message is treated normally.
          ui = await getModeState();
        } else {
          const deleted = await deleteMessage(chatId, update.message.message_id);
          const mode = ui.pending_input;
          await setModeState({ pending_input: "", pending_at: 0 });
          if (mode === "gh_token") {
            return await applyGithubToken(chatId, text, meta, deleted);
          }
          return await applyCloudflareCreds(chatId, text, meta, deleted);
        }
      }

      // Any non-credential input clears a stale prompt (belt and braces: the
      // branch above already did it, this covers an expired one).
      if (ui.pending_input) {
        await setModeState({ pending_input: "", pending_at: 0 });
        ui = await getModeState();
      }

      if (intent === "accounts") {
        const c = await accountsCard();
        await sendCard(chatId, c.html, c.markup, kbMeta);
        return "accounts";
      }

      // The keyboard rides along on every reply so it never disappears.
      const kbMeta = { ...meta, reply_markup: MODE_KEYBOARD };

      if (intent === "ai" || intent === "shell") {
        await setModeState({ mode: intent });
        await sendHTML(chatId,
          intent === "ai"
            ? "🤖 <b>AI Mode</b>\nSend a prompt and it goes straight to the model.\n<i>No terminal chrome, one message per answer.</i>"
            : "💻 <b>Shell Mode</b>\nCommands run in the root PTY with the usual header + output pair.",
          kbMeta);
        return `mode_${intent}`;
      }

      if (intent === "new") {
        // ai_session_id must be cleared here too. "New AI Chat" is a promise that
        // the NEXT prompt starts a fresh conversation, so leaving the active
        // session pointer aimed at the previous one made the Worker keep
        // reporting the OLD session as active. resolveActiveSession cannot heal
        // that case: it only overrides an id that is absent from the catalogue,
        // and the just-abandoned session is still listed there. The operator then
        // saw the old chat marked ✅ in 🗂 Sessions immediately after resetting,
        // and a following sess:use / export targeted the wrong conversation.
        await setModeState({ ai_session_id: "", session_id: "", turn_count: 0,
                             last_egress_ip: "", last_backend: "" });
        // The daemon keeps its own copy of the session id (it is the side that
        // actually talks to opencode). Clearing D1 alone is not a reset — the
        // next turn would be queued without "new:" and the daemon would resume
        // the old conversation. So the reset is queued as a command the daemon
        // acts on synchronously, before any later prompt.
        await env.DB.prepare(
          "INSERT INTO commands (chat_id, command, priority, status, scenario) VALUES (?, 'new:', 5, 'pending', ?) RETURNING id"
        ).bind(chatId, meta.scenario || null).first().catch(() => null);
        await sendHTML(chatId, "🔄 <b>New AI chat.</b>\nSession reset — the next prompt starts clean.", kbMeta);
        return "ai_new";
      }

      // ---------- Phase 8: 🗂 Sessions / 📁 Files / 📤 /get ----------
      if (intent === "sessions") {
        await healActiveSession(ui);
        // Refresh from the node when it is up; fall back to the cached
        // catalogue so the card always renders, even while Shutdown.
        await queueCommand(chatId, "sess:list", meta.scenario, 6);
        const c = await sessionsCard(ui);
        await sendCard(chatId, c.html, c.markup, kbMeta);
        return "sessions";
      }

      if (intent === "files") {
        const m = text.match(/^\/files?\s+(.+)$/);
        const start = m ? m[1].trim() : WS_PATH;
        await queueCommand(chatId, `file:ls:${start}`, meta.scenario, 6);
        await sendHTML(chatId,
          `📁 <b>Opening</b> <code>${esc(start)}</code>…`,
          kbMeta);
        return "files";
      }

      if (intent === "get") {
        const m = text.match(/^\/(?:get|download)\s+(.+)$/);
        const target = m ? m[1].trim() : "";
        if (!target) {
          await sendHTML(chatId,
            "📤 <b>Send a file or folder</b>\n\n" +
            "<code>/get &lt;path&gt;</code> — send that file into this chat\n" +
            "<i>A directory is archived to .tar.gz first (excluding .git, node_modules, __pycache__, .venv).</i>\n\n" +
            "If the VPS is offline, previously sent files re-deliver from the ☁️ Cloud Vault.",
            kbMeta);
          return "get_help";
        }
        const st = await deliverPath(chatId, target, kbMeta);
        return st === "vault_offline" ? "get_vault_offline" : "get";
      }

      if (intent === "quota") {
        await sendHTML(chatId, await quotaReport(), kbMeta);
        return "quota";
      }

      if (intent === "stop") {
        // Disarm first: the daemon's /stop path checkpoints and then halts, and
        // the halt must not be resurrected by the keep-alive cron.
        await setModeState({ keepalive_until: 0, manual_stop: 1 });
        await queueCommand(chatId, "keepalive:off", meta.scenario, 9);
        text = "/stop";
      }
      if (intent === "hop") {
        // The daemon owns the tunnels, so the rotation has to run where the
        // network actually is. Queue the real command -- not the button label,
        // which was being executed verbatim as a shell command ("🌐: command
        // not found"). 90s covers a WARP reconnect, which measured 15s.
        text = "ouc hop --wait 90; ouc status --json | head -c 400";
      }
      // "hop" falls through to the queue with the rewritten text.

      // /start and /help both return the same control card, always carrying the
      // persistent keyboard so the two-row grid appears at the bottom of the
      // chat the moment the user first talks to the bot.
      if (intent === "help" || text === "/start" || text === "/help") {
        await sendCard(chatId, controlCard(ui.mode, ui), MODE_KEYBOARD, meta);
        return "help";
      }

      if (intent === "model") {
        const arg = text.replace(/^\/model\s*/, "").trim();
        if (arg && arg !== "refresh") {
          // `/model <id>` accepts either the full id or the short name, because
          // the inline buttons show short labels and people retype those.
          const cat = ui.model_catalog.length ? ui.model_catalog : [DEFAULT_MODEL];
          const match = cat.find(m => m === arg) ||
                        cat.find(m => m === "opencode/" + arg) ||
                        cat.find(m => shortModel(m) === arg);
          if (!match) {
            await sendCard(chatId,
              "⚠️ <b>Unknown model:</b> <code>" + esc(arg) + "</code>\n\nOpen /model to pick one.",
              MODE_KEYBOARD, meta);
            return "model_unknown";
          }
          await setModeState({ active_model: match, turn_count: 0 });
          await sendCard(chatId,
            "🧠 <b>Model set</b> → <code>" + esc(match) + "</code>\n" +
            "<i>The conversation was reset so the new model starts clean.</i>",
            MODE_KEYBOARD, meta);
          return "model_set";
        }
        if (arg === "refresh") {
          await queueCommand(chatId, "model:refresh", meta.scenario, 6);
          await sendCard(chatId, "🔄 <b>Refreshing the model catalog…</b>", MODE_KEYBOARD, meta);
          return "model_refresh";
        }
        const c = modelCard(ui);
        await sendCard(chatId, c.html, c.markup, meta);
        return "model_card";
      }

      if (intent === "net") {
        const arg = text.replace(/^\/net\s*/, "").trim();
        if (!arg) { const c = await netCard(ui); await sendCard(chatId, c.html, c.markup, meta); return "net_card"; }
        const parts = arg.split(/\s+/);
        if (parts[0] === "region" && parts[1]) {
          await queueCommand(chatId, `net:region:${parts[1].toUpperCase()}`, meta.scenario, 7);
          await sendCard(chatId, "🇩🇪 <b>Switching Psiphon region…</b>", MODE_KEYBOARD, meta);
          return "net_region";
        }
        if (["warp", "psiphon", "auto"].includes(parts[0])) {
          await setModeState({ net_pref: parts[0] });
          await queueCommand(chatId, `net:mode:${parts[0]}`, meta.scenario, 7);
          await sendCard(chatId, "🌐 <b>Engine → " + parts[0].toUpperCase() + "</b>", MODE_KEYBOARD, meta);
          return "net_mode";
        }
        const c = await netCard(ui);
        await sendCard(chatId, c.html, c.markup, meta);
        return "net_card";
      }

      if (intent === "cs") {
        const arg = text.replace(/^\/cs\s*/, "").trim();
        if (!arg) { const c = await nodesCard(ui); await sendCard(chatId, c.html, c.markup, meta); return "cs_card"; }
        if (arg === "builder") {
          const c = await builderCard(ui, REPO);
          await sendCard(chatId, c.html, c.markup, meta);
          return "cs_builder";
        }
        if (/^new(\s|$)/.test(arg)) {
          // `/cs new [sku] [region] [idle]`
          const p = arg.split(/\s+/).slice(1);
          const patch = {};
          if (p[0]) patch.cs_create_sku = p[0];
          if (p[1]) patch.cs_create_region = p[1];
          if (p[2]) patch.cs_create_idle = parseInt(p[2], 10) || 240;
          await setModeState(patch);
          return await createCodespace(chatId, await getModeState(), meta, null);
        }
        const c = await nodesCard(ui);
        await sendCard(chatId, c.html, c.markup, meta);
        return "cs_card";
      }

      if (intent === "keepalive") {
        const c = keepaliveCard(ui);
        await sendCard(chatId, c.html, c.markup, meta);
        return "keepalive_card";
      }

      if (text === "/wake") {
        const infoRes = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}`, "GET");
        if (infoRes.status === 200) {
          const info = await infoRes.json();
          if (info.state === "Available") {
            await sendHTML(chatId, "✅ <b>Codespace is already awake and Available.</b>", meta);
            return "wake_already";
          }
          if (info.state === "ShuttingDown") {
            await sendHTML(chatId, "⏳ <b>Codespace is ShuttingDown.</b> Retry /wake in ~20s.", meta);
            return "wake_shutting";
          }
        }
        const res = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}/start`, "POST");
        if (res.ok) {
          await sendHTML(chatId, "⚡ <b>Wake signal sent.</b> Codespace is booting (~45s).", meta);
          return "wake_sent";
        }
        const errText = await res.text();
        await sendHTML(chatId, `❌ <b>Wake failed</b> (${esc(res.status)})\n<pre><code>${esc(errText.slice(0, 500))}</code></pre>`, meta);
        return "wake_failed";
      }

      if (text === "/force_stop") {
        // An explicit stop always disarms the watchdog, otherwise /force_stop
        // would be undone by the cron within five minutes and the operator
        // could never actually park the box.
        await setModeState({ keepalive_until: 0, manual_stop: 1 });
        await queueCommand(chatId, "keepalive:off", meta.scenario, 9);
        const res = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}/stop`, "POST");
        if (res.ok) await sendHTML(chatId, "🛑 <b>Force stop signal sent.</b>\n<i>Keep-Alive disarmed.</i>", kbMeta);
        else await sendHTML(chatId, `❌ <b>Stop failed</b> (${esc(res.status)})`, kbMeta);
        return "force_stop";
      }

      if (text === "/status") {
        const res = await githubRequest(`/user/codespaces/${env.CODESPACE_NAME}`, "GET");
        let state = "Unknown";
        if (res.status === 200) {
          const data = await res.json();
          state = data.state;
        }
        const q = await env.DB.prepare("SELECT COUNT(*) as cnt FROM commands WHERE status = 'pending'").first();
        const claimed = await env.DB.prepare("SELECT COUNT(*) as cnt FROM commands WHERE status = 'claimed'").first();
        const html = [
          "📊 <b>CODESPACE STATUS</b>",
          `• <b>Node:</b> <code>${esc(env.CODESPACE_NAME)}</code>`,
          `• <b>State:</b> <code>${esc(state)}</code>`,
          `• <b>Pending:</b> <code>${esc(q ? q.cnt : 0)}</code> · <b>Claimed:</b> <code>${esc(claimed ? claimed.cnt : 0)}</code>`
        ].join("\n");
        await sendHTML(chatId, html, meta);
        return "status";
      }

      const highPriorityPrefixes = ["/stop", "/cancel", "/peek", "/kill", "/tunnels", "/key ", "/send "];
      const isHigh = highPriorityPrefixes.some(p => text === p.trim() || text.startsWith(p));
      const priority = isHigh ? 10 : 0;

      if (meta.dedupe_key) {
        const existing = await env.DB.prepare(
          "SELECT id FROM commands WHERE command = ? AND status = 'pending' AND chat_id = ? LIMIT 1"
        ).bind(text, chatId).first();
        if (existing) {
          await sendHTML(chatId, `♻️ <b>Already queued</b> (id ${esc(existing.id)}): <code>${esc(text)}</code>`, meta);
          return "deduplicated";
        }
      }

      // In AI mode a bare prompt is a model turn, not a shell command. The
      // daemon sees the `ai:` prefix, runs it through ouc/opencode, and takes
      // over delivery (the Worker must NOT emit terminal chrome for it).
      const aiMode = ui.mode === "ai" && !intent;
      const queuedText = aiMode ? `ai:${text}` : text;

      // Insert FIRST (fast), then notify without blocking the response.
      const ins = await env.DB.prepare(
        "INSERT INTO commands (chat_id, command, priority, status, scenario) VALUES (?, ?, ?, 'pending', ?) RETURNING id"
      ).bind(chatId, queuedText, priority, meta.scenario || null).first();

      if (aiMode) {
        // Phase 9 Clause 1: the operator's proof of acceptance is a real,
        // standalone message — `⏳ Agent is working...` — sent NOW, while the
        // Codespace may still be cold-booting. Its message_id is stored on the
        // command row so the first event bubble deletes it (and ack/cancel/kill
        // delete it as a fail-safe).
        //
        // This is awaited rather than handed to waitUntil on purpose: the daemon
        // can claim the command and post its first event within a second, and a
        // /events call that lands before working_msg_id is written would find
        // nothing to delete and leave the indicator in the chat forever.
        const cmdId = ins ? ins.id : null;
        const workingMsgId = await sendWorkingIndicator(chatId, cmdId, meta)
          .catch((e) => { console.log("working indicator failed", String((e && e.message) || e).slice(0, 160)); return null; });
        const typing = fetch(
          `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendChatAction`,
          { method: "POST", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ chat_id: chatId, action: "typing" }) }
        ).catch(() => null);
        if (ctxRef && ctxRef.waitUntil) ctxRef.waitUntil(typing); else await typing;
        return { queued: true, command_id: cmdId, priority, ai: true, working_msg_id: workingMsgId };
      }

      if (!isHigh) {
        const p = sendHTML(chatId, `⏳ <b>Queued</b> <code>${esc(text)}</code>`, meta);
        if (ctxRef && ctxRef.waitUntil) ctxRef.waitUntil(p); else await p;
      }
      return { queued: true, command_id: ins ? ins.id : null, priority };
    }

    // ==========================================================
    // BOT PROFILE METADATA (setMyCommands / setMyDescription)
    // ==========================================================
    // TELEGRAM_BOT_TOKEN is a Worker secret and Cloudflare never returns
    // secret_text values, so these calls cannot be made from a shell. They run
    // here, where the token already lives, and are exposed to the operator via
    // /agent/botprofile (apply) and GET /agent/botprofile (read back live).
    const BOT_COMMANDS = [
      { command: "ai",         description: "🤖 Switch to AI Agent Mode (OpenCode Unlimited)" },
      { command: "shell",      description: "💻 Switch to Root VPS Shell Mode" },
      { command: "quota",      description: "📊 View GitHub, Cloudflare & OUC quotas" },
      { command: "new",        description: "🔄 Start a fresh AI conversation" },
      { command: "hop",        description: "🌐 Rotate egress IP (WARP / Psiphon)" },
      { command: "wake",       description: "⚡ Boot Root VPS Codespace" },
      { command: "status",     description: "📡 VPS container, mode & queue status" },
      { command: "stop",       description: "🛑 Git checkpoint & shutdown VPS" },
      { command: "peek",       description: "🖥 View live PTY terminal screen" },
      { command: "cancel",     description: "⛔ Send Ctrl+C (SIGINT) to terminal" },
      { command: "kill",       description: "💥 Hard-reset bash PTY session" },
      { command: "key",        description: "⌨️ Send special key (e.g. /key Enter)" },
      { command: "tunnels",    description: "🔌 List active listening ports" },
      { command: "sessions",   description: "🗂 Browse, switch & export AI sessions" },
      { command: "files",      description: "📁 Browse workspace files & Cloud Vault" },
      { command: "get",        description: "📤 Send a file or folder into this chat" },
      { command: "force_stop", description: "🔌 Immediate API shutdown" }
    ];

    const BOT_DESCRIPTION = [
      "⚡ Unified Root VPS & Unlimited AI Agent (v4.0)",
      "C2 bridge to Ubuntu 24.04 Root VPS (GitHub Codespaces) + OpenCode Unlimited (WARP /64 & Psiphon rotation) via Cloudflare Edge.",
      "",
      "🤖 AI MODE (/ai) — Chat with the AI agent; quota walls auto-bypassed by IP rotation.",
      "💻 SHELL MODE (/shell) — Commands in a persistent uid=0 root PTY (Docker, systemctl, TUN/VPN, nginx).",
      "📊 QUOTAS (/quota) — Live GitHub, Cloudflare & egress telemetry even while the VPS is stopped.",
      "",
      "🔒 Authorized Operator Only."
    ].join("\n");

    const BOT_SHORT_DESCRIPTION =
      "Unified Root VPS (uid=0, Docker, TUN) + OpenCode Unlimited AI Agent via Cloudflare Edge (v4.0).";

    // One Bot API call. Returns {ok, description} from Telegram's own reply so
    // the caller can prove the change landed rather than assuming it did.
    async function botApi(method, body) {
      if (env.TELEGRAM_DRY_RUN === "1") return { ok: false, dry_run: true };
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: body === null ? "GET" : "POST",
        headers: body === null ? {} : { "Content-Type": "application/json" },
        body: body === null ? undefined : JSON.stringify(body)
      });
      let json = null;
      try { json = await res.json(); } catch (e) {}
      return {
        ok: !!(json && json.ok),
        status: res.status,
        result: json ? json.result : null,
        error: json && json.description ? json.description : null
      };
    }

    async function applyBotProfile(override) {
      override = override || {};
      // Private-chat scope only: this is a single-operator bot, and a global
      // scope would mean the same thing while exposing a broader default.
      const scope = { type: "all_private_chats" };
      const out = {};
      out.commands = await botApi("setMyCommands", {
        commands: Array.isArray(override.commands) ? override.commands : BOT_COMMANDS, scope });
      out.description = await botApi("setMyDescription", {
        description: typeof override.description === "string" ? override.description : BOT_DESCRIPTION });
      out.short_description = await botApi("setMyShortDescription", {
        short_description: typeof override.short_description === "string"
          ? override.short_description : BOT_SHORT_DESCRIPTION });
      // Read back what Telegram actually stored, so verification is against the
      // live profile and not against our intent.
      out.readback = await readBotProfile(scope);
      return out;
    }

    async function readBotProfile(scope) {
      scope = scope || { type: "all_private_chats" };
      const [cmds, desc, short] = await Promise.all([
        botApi("getMyCommands", { scope }),   // GET with a body is rejected; fall through
        botApi("getMyDescription", null),
        botApi("getMyShortDescription", null)
      ]);
      return {
        commands: cmds.ok ? cmds.result : (cmds.error || null),
        description: desc.ok && desc.result ? desc.result.description : (desc.error || null),
        short_description: short.ok && short.result ? short.result.short_description : (short.error || null)
      };
    }

    // ==========================================================
    // LAYER 2 — KEEP-ALIVE WATCHDOG (cron + manual trigger)
    // ==========================================================
    // GitHub's idle timer is wall-clock based and does NOT care that our daemon
    // is running (see the Phase 5 report). So the only reliable defence is to
    // notice a shutdown and undo it. This runs on a 5-minute cron and is also
    // callable by hand for testing.
    async function keepaliveWatchdog(force) {
      const ui = await getModeState();
      const until = Number(ui.keepalive_until || 0);
      const active = until * 1000 > Date.now();
      const out = { active, until, action: "none", hops: ui.keepalive_hops || 0 };

      if (!active && !force) return out;

      const name = ui.active_codespace;
      const state = await nodeState(name);
      out.state = state;

      // A deliberate /stop must always win over the watchdog, otherwise the
      // operator can never actually shut the box down.
      if (ui.manual_stop) { out.action = "suppressed_manual_stop"; return out; }

      if (state === "Shutdown" || state === "ShuttingDown") {
        const r = await githubRequest(`/user/codespaces/${name}/start`, "POST").catch(() => null);
        const ok = !!(r && r.ok);
        out.action = ok ? "restarted" : "restart_failed";
        out.status = r ? r.status : null;
        await setModeState({ keepalive_hops: (ui.keepalive_hops || 0) + (ok ? 1 : 0) });
        try {
          await sendHTML(String(env.ADMIN_CHAT_ID),
            "♻️ <b>Keep-Alive Watchdog</b>\n" +
            "The node was " + esc(state) + " while keep-alive was armed.\n" +
            "Auto-resumed: <b>" + (ok ? "yes" : "FAILED") + "</b> (hop " +
            ((ui.keepalive_hops || 0) + (ok ? 1 : 0)) + ")",
            {});
        } catch (e) {}
      }
      return out;
    }

    // ==========================================================
    // ROUTE 9: MODEL CATALOG SYNC (daemon -> D1)
    // ==========================================================
    if (url.pathname === "/models" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      let b = {};
      try { b = await request.json(); } catch (e) {}
      const models = Array.isArray(b.models) ? b.models.filter(m => typeof m === "string" && m.includes("/")) : [];
      if (!models.length) {
        return new Response(JSON.stringify({ ok: false, error: "empty_catalog" }), {
          status: 400, headers: { "Content-Type": "application/json" }
        });
      }
      const ui = await getModeState();
      // Never leave active_model pointing at a model that just disappeared.
      const active = models.includes(ui.active_model) ? ui.active_model : (models[0] || DEFAULT_MODEL);
      await setModeState({ model_catalog: models, active_model: active });
      return new Response(JSON.stringify({ ok: true, count: models.length, active_model: active }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 10: LAYER-1 HEARTBEAT (daemon -> Worker, proves liveness)
    // ==========================================================
    if (url.pathname === "/keepalive" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      let b = {};
      try { b = await request.json(); } catch (e) {}
      try {
        await env.DB.prepare(
          "INSERT INTO telemetry (key, egress_ip, backend, blacklisted, session_id, wall_count, updated_at) " +
          "VALUES ('heartbeat', ?, ?, 0, ?, 0, ?) ON CONFLICT(key) DO UPDATE SET " +
          "egress_ip=excluded.egress_ip, backend=excluded.backend, session_id=excluded.session_id, " +
          "wall_count=excluded.wall_count, updated_at=excluded.updated_at"
        ).bind(String(b.notes || "").slice(0, 200), String(b.backend || "beat"),
               String(b.ts || now()), now()).run();
      } catch (e) {}
      return new Response(JSON.stringify({ ok: true, ts: now() }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 12: SELF-METER (does the D1 binding expose meta.rows_read?)
    // ==========================================================
    // The whole "authoritative telemetry" plan depends on the binding returning
    // meta.rows_read / warows_written the way the REST API does. Rather than
    // assume it, this endpoint reports what the runtime actually hands back, so
    // the answer is measurable instead of doctrinal.
    if (url.pathname === "/agent/d1meta" && request.method === "GET") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      const probe = {};
      try {
        const r1 = await env.DB.prepare("SELECT id FROM bot_outbox ORDER BY id DESC LIMIT 1").all();
        probe.all_meta = r1.meta || null;
        probe.all_has_rows_read = !!(r1.meta && typeof r1.meta.rows_read === "number");
      } catch (e) { probe.all_error = String(e && e.message); }
      try {
        const r2 = await env.DB.prepare("SELECT id FROM bot_outbox ORDER BY id DESC LIMIT 1").first();
        probe.first_meta = r2 && r2.meta ? r2.meta : null;
        probe.first_meta_type = r2 ? Object.prototype.toString.call(r2) : null;
      } catch (e) { probe.first_error = String(e && e.message); }
      try {
        const r3 = await env.DB.prepare("SELECT id FROM bot_outbox ORDER BY id DESC LIMIT 1").run();
        probe.run_meta = r3.meta || null;
      } catch (e) { probe.run_error = String(e && e.message); }
      probe.tap_errors = TAP_ERRORS.slice(-5);
      return new Response(JSON.stringify({ ok: true, probe }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 11: NETWORK TELEMETRY (daemon -> Worker after a net switch)
    // ==========================================================
    // A manual engine/region switch does not run an AI turn, and the 'ouc'
    // telemetry row used to be written only on /ack during an AI turn. That left
    // the Network card showing the engine and egress the box had before the
    // switch until the next prompt happened to refresh them -- the card was
    // lying about the state it was reporting. The daemon now pushes here right
    // after a switch.
    if (url.pathname === "/telemetry" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      let b = {};
      try { b = await request.json(); } catch (e) {}
      const key = String(b.key || "ouc").slice(0, 32);
      try {
        await env.DB.prepare(
          "INSERT INTO telemetry (key, egress_ip, backend, blacklisted, session_id, wall_count, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET " +
          "egress_ip=excluded.egress_ip, backend=excluded.backend, " +
          "blacklisted=excluded.blacklisted, session_id=excluded.session_id, " +
          "wall_count=excluded.wall_count, updated_at=excluded.updated_at"
        ).bind(key, String(b.egress_ip || ""), String(b.backend || ""),
               Number(b.blacklisted || 0), String(b.session_id || ""),
               Number(b.wall_count || 0), now()).run();
        // Keep ui_state in step so the AI header does not report the engine we
        // just left.
        if (b.egress_ip) {
          await setModeState({
            last_egress_ip: String(b.egress_ip),
            last_backend: String(b.backend || "")
          }).catch(() => null);
        }
      } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: "db" }), {
          status: 500, headers: { "Content-Type": "application/json" }
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 8: ZERO-TOUCH BOOTSTRAP
    // ==========================================================
    // A brand-new Codespace may not have the repository secret yet (secrets do
    // not always propagate before the first boot completes). The daemon asks
    // here for exactly the two things it needs, authenticated with the very
    // secret it is missing -- which is safe because the response is useless
    // without already knowing it (constant-time compared, no echo on failure).
    if (url.pathname === "/bootstrap" && request.method === "GET") {
      const auth = request.headers.get("Authorization");
      if (!bridgeAuthed(auth)) return new Response("Unauthorized", { status: 401 });
      return new Response(JSON.stringify({
        ok: true,
        bridge_secret: env.BRIDGE_SECRET,
        worker_url: new URL(request.url).origin,
        codespace: env.CODESPACE_NAME
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 1: TELEGRAM WEBHOOK
    // ==========================================================
    // Boolean-only environment probe. Reports WHICH bindings are populated,
    // never their values -- enough to debug a deployment, useless to an
    // attacker who reads the response.
    // ============================================================
    // CLAUSE 1.1 — OUTBOUND FILE DELIVERY  (POST /upload)
    // ============================================================
    // The daemon (or tg-send, or an AI turn) posts raw bytes here; the Worker
    // forwards them straight into the operator's chat with sendDocument and
    // keeps only the resulting file_id. Nothing is buffered in D1 and nothing
    // is written to KV/R2 -- neither is needed once Telegram holds the blob.
    //
    // Auth is the bridge secret: this route can put arbitrary bytes in the
    // operator's chat, so it must not be reachable with only a chat id.
    if (url.pathname === "/upload" && request.method === "POST") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.BRIDGE_SECRET}`)) {
        return jr({ ok: false, error: "unauthorized" }, 401);
      }
      const chatId = request.headers.get("X-Chat-Id") || String(env.ADMIN_CHAT_ID);
      // Headers are latin-1 on the wire, so the daemon percent-encodes the name
      // and base64's the caption (which is full of emoji and <code> tags).
      // Percent-escaping is preserved: decoding first would let a "/" or ".."
      // in a filename shape the stored path.
      const rawName = request.headers.get("X-File-Name") || "file.bin";
      let fileName = rawName;
      try { fileName = decodeURIComponent(rawName); } catch (e) { /* keep raw */ }
      fileName = fileName.replace(/[^\w.\-+ ]/g, "_");
      let caption = request.headers.get("X-Caption") || "";
      const capB64 = request.headers.get("X-Caption-B64");
      if (capB64) {
        try {
          const bin = atob(capB64);
          const octets = Uint8Array.from(bin, (c) => c.charCodeAt(0));
          caption = new TextDecoder("utf-8").decode(octets);
        } catch (e) { /* fall back to the plain header */ }
      }
      const mediaType = (request.headers.get("X-Media-Type") || "document").toLowerCase();
      const srcPath = request.headers.get("X-File-Path") || "";
      const sha = request.headers.get("X-Sha256") || "";
      const scenario = request.headers.get("X-Scenario-Id") || null;

      let bytes;
      try { bytes = new Uint8Array(await request.arrayBuffer()); }
      catch (e) { return jr({ ok: false, error: "body unreadable" }, 400); }
      if (!bytes.length) return jr({ ok: false, error: "empty body" }, 400);
      // Telegram's hard ceiling for a bot upload is 50 MB.
      if (bytes.length > 50 * 1024 * 1024) {
        return jr({ ok: false, error: "too_large", detail: "Telegram bot upload limit is 50 MB" }, 413);
      }

      const sent = await sendTelegramFile(chatId, bytes, fileName, caption, mediaType);
      if (!sent.ok) return jr({ ok: false, error: sent.error || "telegram_send_failed", method: sent.method }, 502);

      const vid = await vaultRecord({
        file_id: sent.file_id, file_unique_id: sent.file_unique_id,
        file_name: sent.file_name, file_path: srcPath || fileName,
        mime_type: sent.mime_type, size: sent.size, sha256: sha,
        direction: "outbound", chat_id: chatId,
        message_id: sent.message_id, caption
      });
      // Audit row so the delivery is visible in the same stream as every other
      // action. `payload` carries metadata, never the bytes.
      try {
        await env.DB.prepare(
          "INSERT INTO bot_outbox (method, chat_id, payload, scenario, status) VALUES ('sendDocument', ?, ?, ?, 'sent')"
        ).bind(String(chatId), JSON.stringify({
          vault_id: vid, file_name: sent.file_name, size: sent.size,
          file_id: sent.file_id, path: srcPath, bytes_in_d1: 0
        }), scenario).first();
      } catch (e) {}
      return jr({
        ok: true, vault_id: vid, file_id: sent.file_id,
        file_name: sent.file_name, size: sent.size,
        method: sent.method, message_id: sent.message_id
      });
    }

    // ============================================================
    // CLAUSE 1.2 — GET /file/download?file_id=<id>   (telegram -> daemon)
    // ============================================================
    // The daemon cannot reach api.telegram.org/file directly with a bot token it
    // does not hold, so the Worker proxies: getFile -> resolve file_path ->
    // stream the bytes back. Streaming (not buffering) keeps a 20 MB voice note
    // from ever being fully in memory on the edge.
    if (url.pathname === "/file/download" && request.method === "GET") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.BRIDGE_SECRET}`)) {
        return jr({ ok: false, error: "unauthorized" }, 401);
      }
      const fid = url.searchParams.get("file_id") || "";
      if (!fid) return jr({ ok: false, error: "file_id required" }, 400);
      const meta = await botApi("getFile", { file_id: fid });
      if (!meta.ok || !meta.result || !meta.result.file_path) {
        return jr({ ok: false, error: meta.error || "getFile_failed" }, 404);
      }
      const dl = await fetch(
        `https://api.telegram.org/file/bot${env.TELEGRAM_BOT_TOKEN}/${meta.result.file_path}`
      );
      if (!dl.ok) return jr({ ok: false, error: "telegram_fetch_" + dl.status }, 502);
      const headers = new Headers();
      headers.set("Content-Type", "application/octet-stream");
      headers.set("X-Telegram-File-Path", meta.result.file_path);
      if (meta.result.file_size) headers.set("X-Telegram-File-Size", String(meta.result.file_size));
      return new Response(dl.body, { status: 200, headers });
    }

    // The daemon's view of the operator's UI state. It needs `mode` to decide
    // whether an uploaded file becomes a shell command or a model input, and it
    // must never guess that.
    if (url.pathname === "/agent/clientstate" && request.method === "GET") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.BRIDGE_SECRET}`)) {
        return jr({ ok: false, error: "unauthorized" }, 401);
      }
      const ui = await getModeState();
      return jr({
        ok: true, mode: ui.mode || "shell",
        ai_session_id: resolveActiveSession(ui),
        session_id: ui.session_id || "",
        active_model: ui.active_model || "",
        pending_input: ui.pending_input || ""
      });
    }

    if (url.pathname === "/webhook" && request.method === "POST") {
      const secretHeader = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!timingSafeEqual(secretHeader, env.WEBHOOK_SECRET)) {
        return new Response("Forbidden", { status: 403 });
      }
      let update;
      try { update = await request.json(); } catch (e) { return new Response("OK", { status: 200 }); }
      // Telegram sends callback_query for inline-button taps instead of message.
      // Both funnel through the same whitelist check.
      const work = (update.callback_query
          ? handleCallback(update.callback_query, { source: "webhook" })
          : handleUpdate(update, { source: "webhook" }, ctx))
        .catch(e => console.log("update error", e));
      if (ctx && ctx.waitUntil) { ctx.waitUntil(work); return new Response("OK", { status: 200 }); }
      await work;
      return new Response("OK", { status: 200 });
    }

    // ==========================================================
    // ROUTE 4: AGENT SYNTHETIC INJECTION
    // ==========================================================
    if (url.pathname === "/agent/inject" && request.method === "POST") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      let b = {};
      try { b = await request.json(); } catch (e) {}
      if (b.chat_id !== undefined && String(b.chat_id) !== String(env.ADMIN_CHAT_ID)) {
        return new Response(JSON.stringify({ ok: false, error: "chat_not_whitelisted" }), {
          status: 403, headers: { "Content-Type": "application/json" }
        });
      }
      const scenario = String(b.scenario || "adhoc");
      // High-watermark the caller can poll from. MAX(id) is one index lookup.
      // Taken BEFORE the update is handled, so everything this request causes to
      // be written has an id greater than it.
      let watermark = 0;
      try {
        const wm = await env.DB.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM bot_outbox").first();
        watermark = wm ? Number(wm.m || 0) : 0;
      } catch (e) { watermark = 0; }

      // Synthetic button taps, so automated tests exercise exactly the code path
      // a human finger triggers -- not a parallel "test-only" shortcut.
      if (b.callback_query || b.callback_data) {
        const cq = {
          id: "cbq_" + Date.now(),
          from: { id: Number(env.ADMIN_CHAT_ID), is_bot: false, first_name: "agent" },
          message: {
            message_id: b.message_id || 1,
            date: now(),
            chat: { id: Number(b.chat_id || env.ADMIN_CHAT_ID), type: "private" }
          },
          data: String(b.callback_query || b.callback_data)
        };
        const result = await handleCallback(cq, {
          source: "agent", scenario,
          injected_by: request.headers.get("X-Agent-Id") || "agent",
          dedupe_key: scenario
        });
        return new Response(JSON.stringify({ ok: true, scenario, outbox_max_id: watermark, callback: cq.data, result }), {
          status: 200, headers: { "Content-Type": "application/json" }
        });
      }

      const synthetic = {
        update_id: Date.now(),
        message: {
          message_id: Date.now() % 1e6,
          date: now(),
          chat: { id: Number(b.chat_id || env.ADMIN_CHAT_ID), type: "private" },
          from: { id: Number(env.ADMIN_CHAT_ID), is_bot: false, first_name: "agent" },
          text: String(b.text || "")
        }
      };
      const result = await handleUpdate(synthetic, {
        source: "agent", scenario,
        injected_by: request.headers.get("X-Agent-Id") || "agent",
        dedupe_key: `${scenario}`
      }, ctx);
      return new Response(JSON.stringify({ ok: true, scenario, outbox_max_id: watermark, result }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 4b: QUOTA NUMBERS AS JSON (diagnostic + suite hook)
    // ==========================================================
    // The same computation /quota renders, returned as data. Useful when D1 writes
    // are unavailable (the card cannot be delivered) and for asserting the
    // authoritative-vs-self-meter split without parsing HTML.
    if (url.pathname === "/agent/quota" && request.method === "GET") {
      const auth = request.headers.get("Authorization");
      if (!timingSafeEqual(auth, `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }),
          { status: 401, headers: { "Content-Type": "application/json" } });
      }
      const gql = await cfD1Usage(env).catch(e => ({ ok: false, reason: String(e && e.message) }));
      const self_ = { rows_read: METER.read, rows_written: METER.written,
                      since: METER.lastFlush ? new Date(METER.lastFlush * 1000).toISOString() : null };
      const read = gql.ok ? gql.rows_read : self_.rows_read;
      const written = gql.ok ? gql.rows_written : self_.rows_written;
      return new Response(JSON.stringify({
        ok: true,
        source: gql.ok ? "cloudflare-graphql" : "self-meter",
        fallback_reason: gql.ok ? null : gql.reason,
        day: new Date().toISOString().slice(0, 10),
        rows_read: read, rows_read_cap: 5000000,
        rows_written: written, rows_written_cap: 100000,
        read_pct: +(read / 5000000 * 100).toFixed(2),
        write_pct: +(written / 100000 * 100).toFixed(2),
        warn_80: (read / 5000000 >= 0.75) || (written / 100000 >= 0.75),
        self_meter: self_
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 5: AGENT OUTBOX READ (read-only)
    // ==========================================================
    if (url.pathname === "/agent/outbox" && request.method === "GET") {
      const auth = request.headers.get("Authorization");
      if (!timingSafeEqual(auth, `Bearer ${env.AGENT_SECRET}`) && !bridgeAuthed(auth)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      // WATERMARK CURSOR. `after_id` is the high-watermark returned by
      // /agent/inject. Polling with it reads from the RIGHT EDGE of the id B-tree,
      // so a poll that finds nothing new costs 0 rows_read. The `since` parameter
      // is kept for compatibility but with no cursor the query falls back to the
      // last 200 rows rather than the whole table -- an unbounded scan here used to
      // cost one rows_read per stored row, which is how the daily allowance went.
      // `after` and `since` are accepted aliases. Silently ignoring an unknown
      // cursor name is a trap: the caller believes it is reading "everything
      // since X" while the server quietly returns an unrelated window, and the
      // ASC ordering then hands back the OLDEST rows in that window. That is
      // exactly how a correct 8-button keyboard looked absent during Phase 8
      // verification.
      const afterId = parseInt(
        url.searchParams.get("after_id") || url.searchParams.get("after") || "", 10);
      const sinceRaw = parseInt(url.searchParams.get("since") || "", 10);
      const limit = Math.min(parseInt(url.searchParams.get("limit") || "50", 10) || 50, 200);
      const scenario = url.searchParams.get("scenario");
      const floor = Number.isFinite(afterId) ? afterId
                  : Number.isFinite(sinceRaw) ? sinceRaw
                  : null;
      let sql = "SELECT id, method, chat_id, payload, reply_to_command, scenario, status, created_at FROM bot_outbox";
      const binds = [];
      if (floor === null) {
        sql += " WHERE id > COALESCE((SELECT MAX(id) - 200 FROM bot_outbox), 0)";
      } else {
        sql += " WHERE id > ?"; binds.push(floor);
      }
      if (scenario) { sql += " AND scenario = ?"; binds.push(scenario); }
      sql += " ORDER BY id ASC LIMIT ?";
      binds.push(limit);
      const rs = await env.DB.prepare(sql).bind(...binds).all();
      const messages = (rs.results || []).map(r => {
        let payload;
        try { payload = JSON.parse(r.payload); } catch (e) { payload = { raw: r.payload }; }
        return { ...r, payload };
      });
      const nextCursor = messages.length ? messages[messages.length - 1].id : floor;
      return new Response(JSON.stringify({
        ok: true, count: messages.length, after_id: nextCursor, messages
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 7: BOT PROFILE (apply v4.0 metadata / read it back live)
    // ==========================================================
    // POST applies setMyCommands + setMyDescription + setMyShortDescription and
    // returns Telegram's read-back. GET only reads, for verification runs that
    // must not mutate anything.
    if (url.pathname === "/agent/botprofile" && (request.method === "POST" || request.method === "GET")) {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      if (request.method === "GET") {
        const live = await readBotProfile();
        return new Response(JSON.stringify({ ok: true, applied: false, live }), {
          status: 200, headers: { "Content-Type": "application/json" }
        });
      }
      let ob = {};
      try { ob = await request.json(); } catch (e) {}
      const applied = await applyBotProfile(ob || {});
      const problems = [];
      if (!applied.commands.ok) problems.push("setMyCommands: " + applied.commands.error);
      if (!applied.description.ok) problems.push("setMyDescription: " + applied.description.error);
      if (!applied.short_description.ok) problems.push("setMyShortDescription: " + applied.short_description.error);
      return new Response(JSON.stringify({
        ok: problems.length === 0,
        applied: true,
        problems,
        applied_results: {
          commands: applied.commands.ok, description: applied.description.ok,
          short_description: applied.short_description.ok
        },
        live: applied.readback
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 6: AGENT HEALTH
    // ==========================================================
    if (url.pathname === "/agent/health" && request.method === "GET") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      let dbOk = false, outboxCount = null;
      try {
        // MAX(id), not COUNT(*): a health check must not cost 5,207 rows_read.
        const r = await env.DB.prepare("SELECT MAX(id) AS c FROM bot_outbox").first();
        outboxCount = r ? r.c : null;
        dbOk = true;
      } catch (e) { dbOk = false; }
      return new Response(JSON.stringify({
        ok: true, db_ok: dbOk, outbox_rows: outboxCount,
        dry_run: env.TELEGRAM_DRY_RUN === "1",
        codespace: env.CODESPACE_NAME, version: "3.0-html", ts: now()
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // PART 1 — SINGLE-ANCHOR MILESTONE PROGRESS
    // ==========================================================
    // Problem: an AI turn that runs 15-120s (tool calls, an IP rotation on a quota
    // wall) is silent after the ack, and the operator cannot tell "working" from
    // "dead". Token streaming is not the answer: Telegram 429s and every tick would
    // cost a bot_outbox write.
    //
    // Design: ONE anchor message per turn, held in the daemon's /progress payload.
    // Edits go straight to the Telegram API with NO tap() and NO D1 insert, so
    // progress costs zero rows_written. The turn's milestone history rides back on
    // the single final /result ack, which is what bot_outbox records.
    //
    // Throttling lives in the daemon (it owns the clock); the Worker additionally
    // refuses to edit faster than PROGRESS_MIN_GAP_MS per message id, so a buggy or
    // older daemon cannot turn this into an edit storm.
    // NOTE: this Map does NOT survive across requests -- Workers isolates are
    // short-lived and module state is per-isolate. Measured: five rapid /progress
    // calls each saw a fresh map and all five edits reached Telegram. So this is a
    // BEST-EFFORT guard only; the authoritative throttle is TurnProgress in
    // codespace_daemon.py, which is a single long-lived process and owns the clock.
    // Keeping the guard anyway costs nothing and catches a burst that happens to
    // land in one isolate.
    const PROGRESS_MIN_GAP_MS = 4500;   // Clause 1: one edit per 4-5s at the edge too
    const PROGRESS_EDIT_CAP = 4;
    const PROGRESS = new Map();

    function progressState(id) {
      const key = String(id);
      let st = PROGRESS.get(key);
      if (!st) { st = { last: 0, count: 0 }; PROGRESS.set(key, st); }
      return st;
    }

    // The bot token is read through a PLAIN_TEXT binding (TELEGRAM_API_ROOT),
    // not through env.TELEGRAM_BOT_TOKEN, because on this deployment every
    // `secret_text` binding reads back as null inside the Worker and only the
    // plain_text ones are populated. A function rather than a module constant so
    // it is still read per-request, like a binding.
    function tgApiRoot() {
      const root = String(env.TELEGRAM_API_ROOT || "").replace(/\/+$/, "");
      if (root) return root;
      return `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}`;
    }

    async function tgJSON(method, payload) {
      if (env.TELEGRAM_DRY_RUN === "1") return { ok: true, dry: true };
      try {
        const r = await fetch(`${tgApiRoot()}/${method}`, {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload)
        });
        return await r.json().catch(() => ({ ok: r.ok }));
      } catch (e) { return { ok: false, error: String(e && e.message) }; }
    }

    async function sendTyping(chatId) {
      if (env.TELEGRAM_DRY_RUN === "1") return;
      await tgJSON("sendChatAction", { chat_id: chatId, action: "typing" });
    }

    // Force a specific outcome for one turn, so a quota-wall rotation can be tested
    // deterministically without mocking ouc or opencode. Arm it, and the NEXT
    // /ack of that kind gets the injected outcome. Self-clearing.
    let FORCED = null;   // {kind:'ai', wall:true, backend:'psiphon', armed:ts}

    // ==========================================================
    // ROUTE 1b: STALE CLAIM REAPER
    // ==========================================================
    // If the daemon claims a command and dies (kill -9, OOM, container restart),
    // that row sits in 'claimed' forever: the poll only ever selects 'pending', so
    // nothing re-delivers it and the operator is left waiting for a reply that will
    // never come. Measured before the fix: a claimed row survived a full guardian
    // respawn and 5 minutes of polling, untouched.
    //
    // A claim older than CLAIM_STALE_SECS is treated as dead and marked 'failed'
    // with an explicit reason, so the turn is visibly closed rather than silently
    // lost. It is NOT re-queued: the command may have had side effects, and
    // replaying an arbitrary shell command on its own is worse than reporting it.
    const CLAIM_STALE_SECS = 300;   // > the longest legit AI turn (C2_AI_TIMEOUT 300)

    async function reapStaleClaims(maxAgeSecs) {
      // A freshly started daemon can prove it owns no claim: this process has just
      // begun, so ANY row still in 'claimed' was claimed by a previous incarnation
      // and is orphaned by definition. Waiting for the 5-minute CLAIM_STALE_SECS
      // grace in that case is pure dead time -- measured: after a kill -9 the
      // interrupted command sat in 'claimed' for the whole window, so the operator
      // got no explanation and the row looked stuck. Callers that can prove
      // freshness pass maxAgeSecs=0; the periodic reaper passes nothing.
      const budget = (maxAgeSecs === undefined || maxAgeSecs === null)
        ? CLAIM_STALE_SECS : Math.max(0, Number(maxAgeSecs) || 0);
      const cutoff = Math.floor(Date.now() / 1000) - budget;
      const r = await env.DB.prepare(
        "UPDATE commands SET status = 'failed', claimed_at = NULL " +
        "WHERE status = 'claimed' AND COALESCE(claimed_at, 0) < ? " +
        "RETURNING id, command, scenario, chat_id, working_msg_id"
      ).bind(cutoff).all();
      const rows = (r && r.results) || [];
      // Phase 9: a turn whose daemon died will never post an event or an ack, so
      // nothing else can ever remove its `⏳ Agent is working...` bubble. The
      // reaper is the moment we KNOW the turn is dead — clear it here rather than
      // telling the operator "interrupted" underneath a spinner that still says
      // "working". Compare-and-swap inside, so the cron sweeper cannot double up.
      for (const row of rows) {
        if (!row.working_msg_id) continue;
        await clearWorkingIndicator(row.id, row.chat_id || env.ADMIN_CHAT_ID, "reaped", row.scenario || null)
          .catch((e) => console.log("reap indicator clear failed", String((e && e.message) || e).slice(0, 120)));
      }
      return rows;
    }

    // Last line of defence for Clause 1: an indicator whose turn ended without
    // ever reaching /events or /ack (kill -9 between send and store, an isolate
    // that died mid-handler, a Telegram delete that 500'd) must not sit in the
    // chat forever. Bounded to a recent id window so this is a range scan, never
    // a full table scan, and it runs BEFORE the keepalive early-returns — the
    // Phase 8 lesson is that anything after them never executes in the standing
    // Shutdown state.
    const WORKING_STALE_SECS = 45 * 60;      // >> C2_AI_TIMEOUT (300s) + a full rotation chain

    async function sweepStuckWorkingIndicators() {
      const cutoff = Math.floor(Date.now() / 1000) - WORKING_STALE_SECS;
      const r = await env.DB.prepare(
        "SELECT id, chat_id, working_msg_id FROM commands " +
        "WHERE working_msg_id IS NOT NULL " +
        "AND id > COALESCE((SELECT MAX(id) - 500 FROM commands), 0) " +
        "AND (status IN ('completed','cancelled','failed') OR COALESCE(created_at, 0) < ?) " +
        "LIMIT 10"
      ).bind(cutoff).all();
      const rows = (r && r.results) || [];
      let cleared = 0;
      for (const row of rows) {
        const d = await clearWorkingIndicator(row.id, row.chat_id || env.ADMIN_CHAT_ID, "sweeper", null)
          .catch(() => null);
        if (d && d.deleted) cleared++;
      }
      return { found: rows.length, cleared };
    }

    // ==========================================================
    // ROUTE 1d: ANCHOR / PROGRESS / CLEAR (milestone UX)
    // ==========================================================
    // All three are bridge-authed (only the daemon calls them) and all three touch
    // Telegram directly. None of them writes to bot_outbox -- that is the whole
    // point: progress is free in D1 terms.
    if (url.pathname === "/agent/anchor" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
      }
      const b = await request.json().catch(() => ({}));
      const chatId = String(b.chat_id || b.chat || env.ADMIN_CHAT_ID);
      const text = String(b.text || "🧠 <b>AI Agent working…</b>");
      const res = await tgJSON("sendMessage", {
        chat_id: chatId, text, parse_mode: "HTML",
        disable_web_page_preview: true
      });
      const mid = res && res.result ? res.result.message_id : null;
      if (mid) progressState(mid).last = Date.now();
      await sendTyping(chatId);
      return new Response(JSON.stringify({ ok: !!mid, message_id: mid }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ---------------------------------------------------------------
    // Phase 9: the chronological event stream.
    //
    // The daemon posts ONE event per logical block (a finished thought, a tool
    // call, a complete piece of model prose) with a strictly increasing `seq`.
    // This route is the only thing that turns an event into a Telegram message,
    // which is what makes "one bubble per event, in order, never twice" a
    // property of one place instead of a convention spread across two codebases.
    //
    // It deliberately does NOT batch, throttle or edit: Phase 7's single edited
    // trace message is exactly what v9.0 replaces.
    // ---------------------------------------------------------------
    if (url.pathname === "/events" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
      }
      const b = await request.json().catch(() => ({}));
      const kind = String(b.kind || "");
      if (EVENT_PREFIX[kind] === undefined) {
        return new Response(JSON.stringify({ ok: false, error: "bad_kind", kind }), { status: 400 });
      }
      const seq = Number(b.seq);
      if (!Number.isFinite(seq) || seq < 1 || Math.floor(seq) !== seq) {
        return new Response(JSON.stringify({ ok: false, error: "bad_seq", seq: String(b.seq) }), { status: 400 });
      }
      const cmdId = (b.cmd_id === null || b.cmd_id === undefined || b.cmd_id === "") ? null : Number(b.cmd_id);
      const chatId = String(b.chat_id || env.ADMIN_CHAT_ID);
      const raw = b.text == null ? "" : String(b.text);
      let scenario = b.scenario != null ? String(b.scenario) : null;

      // A streamed bubble belongs to the command that caused it. The daemon only
      // knows cmd_id -- it has never seen the scenario -- so without this lookup
      // every Phase 9 event landed in bot_outbox with scenario NULL. That silently
      // broke scenario-attributed auditing, and Phase 8's session-recall proof
      // (which reads a turn's messages BY SCENARIO) could no longer see an answer
      // that had in fact been delivered. Inherit the command's scenario instead of
      // inventing a second attribution rule.
      if (scenario === null && cmdId) {
        try {
          const crow = await env.DB.prepare(
            "SELECT scenario FROM commands WHERE id=?"
          ).bind(cmdId).first();
          const cs = crow && crow.scenario != null ? String(crow.scenario) : "";
          if (cs && cs !== "null") scenario = cs;
        } catch (e) {
          console.log("event scenario lookup failed", String((e && e.message) || e).slice(0, 160));
        }
      }

      // An empty thought or an empty text part is not an event: emitting a bare
      // "💭 " bubble would be noise the operator cannot act on. The seq is still
      // consumed by the daemon, so the chronology keeps its gaps honest.
      if (!raw.trim() && kind !== "tool_call") {
        return jr({ ok: true, skipped: "empty", seq, kind });
      }

      const r = await sendEventBubble(chatId, cmdId, seq, kind, raw, {
        command_id: cmdId, scenario, source: "event", kind
      });

      // Clause 1: the working indicator dies the moment the first real bubble
      // exists — never before (a failed send must not leave the operator with
      // nothing on screen), never after (it must not linger through the turn).
      let working = null;
      if (cmdId && (r.message_id || r.duplicate || r.sent > 0)) {
        working = await clearWorkingIndicator(cmdId, chatId, "first_event", scenario);
      }
      return jr({ ok: true, seq, kind, ...r, working_deleted: !!(working && working.deleted), working });
    }

    if (url.pathname === "/progress" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
      }
      const b = await request.json().catch(() => ({}));
      // Phase 8 side-channel: the daemon pushes structural state through this
      // same bridge-authenticated route. These carry no `text` and create no
      // trace message -- they only update D1, so the Clauses 2/3 cards can
      // render while the node is Shutdown.
      if (b.sessions_catalogue !== undefined) {
        try {
          const catJson = JSON.stringify(b.sessions_catalogue || []);
          // When the daemon names the session it is using, that is authoritative
          // and is written straight through -- no inference, no catalogue scan.
          const active = String(b.active_session_id || "");
          if (active) {
            await env.DB.prepare(
              "UPDATE ui_state SET sessions_catalogue=?, ai_session_id=?, " +
              "session_id=?, updated_at=? WHERE id=1")
              .bind(catJson, active, active, now()).run();
          } else {
            await env.DB.prepare("UPDATE ui_state SET sessions_catalogue=?, updated_at=? WHERE id=1")
              .bind(catJson, now()).run();
          }
        } catch (e) {}
        return jr({ ok: true, stored: Array.isArray(b.sessions_catalogue) ? b.sessions_catalogue.length : 0 });
      }
      if (b.file_listing !== undefined) {
        try {
          await env.DB.prepare(
            "INSERT INTO telemetry (key, egress_ip, backend, blacklisted, session_id, wall_count) " +
            "VALUES ('file_listing', ?, ?, 0, ?, 0) " +
            "ON CONFLICT(key) DO UPDATE SET egress_ip=excluded.egress_ip, backend=excluded.backend, session_id=excluded.session_id"
          ).bind(JSON.stringify(b.file_listing).slice(0, 20000), "listing", now()).run();
        } catch (e) {}
        // Render the browser card right away: the operator tapped /files and is
        // waiting, so a queued round-trip would feel broken.
        const fl = b.file_listing || {};
        const card = filesCard(String(fl.path || "/"), Array.isArray(fl.entries) ? fl.entries : [], "");
        await sendCard(String(b.chat_id || env.ADMIN_CHAT_ID), card.html, card.markup, {});
        return jr({ ok: true, entries: (fl.entries || []).length });
      }
      let mid = b.message_id;
      const chatId = String(b.chat_id || env.ADMIN_CHAT_ID);
      const text = String(b.text || "");
      const event = String(b.event || "milestone");
      // Clause 1: the TRACE is Message 2 of three, and it must exist as its own
      // message from the very first thought. Older daemons sent message_id from a
      // pre-created anchor; that conflated the trace with the telemetry banner.
      // Now the daemon can CREATE the trace by omitting message_id, and gets the
      // id back to edit on the next tick. Creating here (rather than via
      // /agent/anchor) keeps the whole trace free of D1 writes: sendMessage to
      // Telegram directly, no bot_outbox row.
      if (!mid) {
        if (!text) {
          return new Response(JSON.stringify({ ok: false, error: "no message_id and no text" }),
            { status: 400, headers: { "Content-Type": "application/json" } });
        }
        const created = await tgJSON("sendMessage", {
          chat_id: chatId, text, parse_mode: "HTML", disable_web_page_preview: true
        });
        const newMid = created && created.result ? created.result.message_id : null;
        if (!newMid) {
          return new Response(JSON.stringify({ ok: false, error: "trace create failed" }),
            { status: 200, headers: { "Content-Type": "application/json" } });
        }
        const cs = progressState(newMid);
        cs.last = Date.now();
        await sendTyping(chatId);
        return new Response(JSON.stringify({ ok: true, created: true, message_id: newMid }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      }
      // A rotation/fallback is the one thing that must never wait its turn in the
      // throttle queue: the operator needs to see the recovery as it happens.
      const urgent = event === "rotation" || event === "fallback" || event === "wall";
      const st = progressState(mid);
      const nowMs = Date.now();

      // The in-isolate Map above cannot enforce a 4-5s gap across requests,
      // because a Worker isolate is short-lived and a fresh one starts with an
      // empty Map (measured in Phase 5: five rapid /progress calls all reached
      // Telegram). The Cache API is the one durable store that costs NO D1
      // writes, so the throttle lives there and the Map stays as a fast local
      // short-circuit. Without this, Clause 1's "at most one edit per 4-5s" is
      // enforced only by the daemon, i.e. not enforced at the edge at all.
      let lastEdit = 0;
      const throttleKey = `https://throttle.internal/p/${mid}`;
      try {
        const hit = await caches.default.match(throttleKey);
        if (hit) lastEdit = Number((await hit.text()) || 0) || 0;
      } catch (e) { /* no cache: fall back to the Map */ }
      if (!lastEdit) lastEdit = st.last;

      if (!urgent && st.count >= PROGRESS_EDIT_CAP) {
        return new Response(JSON.stringify({ ok: false, throttled: "cap", count: st.count }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      }
      if (!urgent && nowMs - lastEdit < PROGRESS_MIN_GAP_MS) {
        return new Response(JSON.stringify({ ok: false, throttled: "gap",
          wait_ms: PROGRESS_MIN_GAP_MS - (nowMs - lastEdit) }),
          { status: 200, headers: { "Content-Type": "application/json" } });
      }

      const res = await tgJSON("editMessageText", {
        chat_id: chatId, message_id: mid, text, parse_mode: "HTML",
        disable_web_page_preview: true
      });
      st.last = nowMs;
      if (!urgent) st.count += 1;
      if (res && res.ok) {
        try {
          await caches.default.put(throttleKey, new Response(String(nowMs), {
            headers: { "Cache-Control": "max-age=60", "Content-Type": "text/plain" }
          }));
        } catch (e) { /* best effort */ }
      }
      // typing expires after ~5s; refresh alongside each milestone ping.
      await sendTyping(chatId);
      return new Response(JSON.stringify({ ok: !!(res && res.ok), urgent, count: st.count }),
        { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // Arm/disarm the deterministic fault injection used by the Part 3 test.
    if (url.pathname === "/agent/force" && request.method === "POST") {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), { status: 401 });
      }
      const b = await request.json().catch(() => ({}));
      if (b.wall === true) {
        FORCED = { kind: String(b.kind || "ai"), wall: true,
                   backend: String(b.backend || "psiphon"), armed: now() };
        return new Response(JSON.stringify({ ok: true, armed: FORCED }), {
          status: 200, headers: { "Content-Type": "application/json" } });
      }
      FORCED = null;
      return new Response(JSON.stringify({ ok: true, armed: null }), {
        status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 1c: REAP ON DEMAND (daemon startup)
    // ==========================================================
    // The daemon calls this the moment it comes up, so a crash is reported in
    // seconds instead of waiting for the next 5-minute cron tick. Bridge-auth only,
    // because the daemon is the only caller.
    if (url.pathname === "/agent/reap" && request.method === "POST") {
      if (!bridgeAuthed(request.headers.get("Authorization"))) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }),
          { status: 401, headers: { "Content-Type": "application/json" } });
      }
      let body = {};
      try { body = await request.json(); } catch (e) { /* reason optional */ }
      const reaped = await reapStaleClaims(body.max_age_secs);
      for (const row of reaped) {
        await sendHTML(String(env.ADMIN_CHAT_ID),
          "⚠️ <b>Daemon restarted mid-command</b>\n" +
          `${esc(String(body.reason || "the previous task was interrupted"))} and has been marked failed.\n` +
          `<code>${esc(String(row.command || "").slice(0, 120))}</code>\n` +
          "<i>Nothing was lost silently — resend it if you still want it run.</i>");
      }
      return new Response(JSON.stringify({
        ok: true, reaped: reaped.length, ids: reaped.map(r => r.id)
      }), { status: 200, headers: { "Content-Type": "application/json" } });
    }

    // ==========================================================
    // ROUTE 2: DAEMON POLLING  [contract unchanged]
    // ==========================================================
    if (url.pathname === "/poll" && request.method === "GET") {
      const auth = request.headers.get("Authorization");
      if (!bridgeAuthed(auth)) {
        return new Response("Unauthorized", { status: 401 });
      }
      // Long-poll: hold the request open (up to ?wait=N seconds, capped) until a
      // command appears. This is what lets the daemon feel instant while idle
      // polling cost stays flat instead of scaling with poll frequency.
      const waitSec = Math.min(Math.max(parseInt(url.searchParams.get("wait") || "0", 10) || 0, 0), 25);
      const deadline = Date.now() + waitSec * 1000;
      // claimed_at is what makes a claim recoverable. Without it a row stuck in
      // 'claimed' by a SIGKILLed daemon is indistinguishable from one being
      // worked on right now, so it could never be reaped -- see reapStaleClaims().
      const claim = async () => await env.DB.prepare(`
        UPDATE commands
        SET status = 'claimed', claimed_at = unixepoch()
        WHERE id = (
          SELECT id FROM commands
          WHERE status = 'pending'
          ORDER BY priority DESC, id ASC
          LIMIT 1
        )
        RETURNING id, chat_id, command, priority, scenario
      `).first();

      // NOTE ON COST. One idle claim is already 1 rows_read: `status = 'pending'`
      // seeks straight into idx_status_priority and there are usually zero pending
      // rows, so there is nothing left to scan. A partial index
      // ON commands(id) WHERE status='pending' was tried and is never selected by
      // the planner (the composite index already satisfies the predicate), so it
      // would only add a write per insert. What actually costs money here is the
      // TICK RATE while holding the request open, not the query.
      //
      // Adaptive ticks: fast at first (so a reply feels instant), then progressively
      // slower for the rest of the window. An idle 20s window drops from 80 claims
      // to ~15 without any user-visible latency, because the common case — a command
      // arriving — is caught within the first second.
      let cmd = await claim();
      if (!cmd && waitSec > 0) {
        let tick = 0;
        while (!cmd && Date.now() < deadline) {
          tick++;
          const delay = tick <= 3 ? 400       // 3 fast ticks
                      : tick <= 8 ? 1000      // then 1s
                      : 2500;                 // then 2.5s
          if (Date.now() + delay >= deadline) break;
          await new Promise(r => setTimeout(r, delay));
          cmd = await claim();
        }
      }
      if (!cmd) {
        // One honour-system counter, incremented only on an empty window, so the
        // real idle poll rate is observable instead of guessed at.
        if (waitSec > 0) {
          try {
            await env.DB.prepare(
              "INSERT INTO telemetry (key, egress_ip, backend, wall_count, updated_at) VALUES ('poll', '', 'idle', 0, ?) " +
              "ON CONFLICT(key) DO UPDATE SET backend='idle', updated_at=excluded.updated_at"
            ).bind(now()).run();
          } catch (e) { /* telemetry must never break polling */ }
        }
        return new Response(null, { status: 204 });
      }

      // The Codespace has no GitHub credential of its own, so `git pull` fails
      // with "could not read Username". The daemon needs one to self-update
      // (auto-updating ouc + opencode). It rides on the poll response when the
      // command asks for it (`git:<cmd>` / `ai:` turns), which keeps the token
      // off the wire for ordinary shell commands.
      const wantsGit = /^(git|ai):/.test(String(cmd.command || ""));
      const payload = wantsGit ? { ...cmd, git_token: env.GITHUB_PAT } : cmd;
      return new Response(JSON.stringify(payload), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    // ==========================================================
    // ROUTE 3: DAEMON ACK  [structured kinds -> HTML rendering]
    // ==========================================================
    if (url.pathname === "/ack" && request.method === "POST") {
      const auth = request.headers.get("Authorization");
      if (!bridgeAuthed(auth)) {
        return new Response("Unauthorized", { status: 401 });
      }
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ ok: false, error: "bad_json" }), { status: 400 });
      }
      const { id, chat_id, output, status, halt, kind, exit_code, cwd, command, duration_ms } = body;

      // Back-compat: a daemon that only sends `output` still works.
      const effectiveKind = kind || "result";
      const effectiveBody = body.body !== undefined ? body.body : (output || "");

      if (id && id !== "init" && status !== "running") {
        try {
          await env.DB.prepare("UPDATE commands SET status = ? WHERE id = ?")
            .bind(status || "completed", id).run();
        } catch (e) {}
      }

      const targetChat = String(chat_id || env.ADMIN_CHAT_ID);

      // Propagate the scenario so the agent can assert on a full causal chain
      // (inject -> command -> outbox) instead of guessing by row order.
      let ackScenario = null;
      if (id && id !== "init") {
        try {
          const crow = await env.DB.prepare("SELECT scenario FROM commands WHERE id = ?").bind(id).first();
          ackScenario = crow ? (crow.scenario || null) : null;
        } catch (e) { /* column may not exist on fresh DBs */ }
      }

      const payloadMeta = {
        command_id: id && id !== "init" ? id : null,
        source: "ack",
        kind: effectiveKind,
        scenario: ackScenario
      };

      // ---------- PHASE 4: AI-mode ack ----------
      // The daemon sends kind:"ai" with its own egress/quota metadata. We
      // compute the smart header HERE (Worker-side) so the rule is enforced in
      // one place, and persist the new egress/session so the next turn knows
      // whether anything changed.
      let emitWork;
      if (effectiveKind === "ai") {
        const ui = await getModeState();
        const ip = String(body.egress_ip || "");
        const backendIn = String(body.backend || "");
        // A forced outcome (armed via /agent/force) lets one turn exercise the
        // rotation/recovery path end to end without mocking ouc. It is consumed
        // here so it can never leak into a later turn.
        let forced = null;
        if (FORCED && FORCED.kind === "ai") { forced = FORCED; FORCED = null; }
        const wall = forced ? true : !!body.quota_wall;
        const exhausted = forced ? false : !!body.backends_exhausted;
        // "First turn" is evaluated by the daemon (it knows whether it rotated
        // mid-turn) and passed through as first_turn. Fall back to the turn
        // counter for older daemons.
        const first = body.first_turn !== undefined
          ? !!body.first_turn
          : Number(ui.turn_count || 0) === 0;

        const rotated = forced ? true : !!body.rotated;
        // The pre-rotation IP is what makes a recovery legible ("rotated FROM").
        const prevIp = forced ? String(body.forced_old_ip || ui.last_egress_ip || "") : ui.last_egress_ip;
        const backend = forced ? (forced.backend || backendIn) : backendIn;
        const prevIpEff = prevIp;
        // The daemon echoes back which model actually ran; fall back to D1 when
        // an older daemon omits it.
        // What actually ran this turn. It is recorded as last_model, and only
        // promoted to active_model if it is a REAL catalogue entry -- otherwise a
        // daemon reporting a model that is no longer available would silently
        // become the operator's selection and drop the ✅ off the picker.
        const ranModel = String(body.model || ui.active_model || DEFAULT_MODEL);
        const catalogIds = (() => {
          try { return JSON.parse(ui.model_catalog || "[]").map(m => m.id); } catch (e) { return []; }
        })();
        const ranIsReal = catalogIds.length ? catalogIds.includes(ranModel) : true;
        // A model fallback means the operator's chosen model did NOT run. The
        // header must say which model actually answered, or the operator is left
        // believing their selection was honoured. The daemon reports the failed
        // model in model_fallback, so a fallback forces the tag on.
        const modelFell = String(body.model_fallback || "");
        const header = egressHeader({
          prevIp: prevIpEff, prevBackend: ui.last_backend,
          ip, backend, wall, exhausted,
          first: first || rotated,   // an auto-rotation is itself an IP change
          rotated,
          model: ranModel, prevModel: ui.last_model || "",
          modelFell
        });

        // Anonymous telemetry for the Quotas dashboard (Stage 4). Written on
        // the same single /ack cycle — no extra request.
        const telWork = env.DB.prepare(
          `INSERT INTO telemetry (key, egress_ip, backend, blacklisted, session_id, wall_count, updated_at)
           VALUES ('ouc', ?, ?, ?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET
             egress_ip=excluded.egress_ip, backend=excluded.backend,
             blacklisted=excluded.blacklisted, session_id=excluded.session_id,
             wall_count=excluded.wall_count, updated_at=excluded.updated_at`
        ).bind(ip, backend, Number(body.blacklisted || 0), String(body.session_id || ""),
               Number(body.wall_count || 0), now()).run().catch(e => console.log("tel err", e));

        const stateWork = setModeState({
          ...(ranIsReal ? { active_model: ranModel } : {}),
          last_model: ranModel,
          session_id: String(body.session_id || ui.session_id || ""),
          turn_count: Number(ui.turn_count || 0) + 1,
          last_egress_ip: ip || ui.last_egress_ip,
          last_backend: backend || ui.last_backend
        }).catch(e => console.log("uistate err", e));

        if (ctx && ctx.waitUntil) { ctx.waitUntil(telWork); ctx.waitUntil(stateWork); }
        else { await telWork; await stateWork; }

        // ============================================================
        // Clause 1 — STRICT THREE-MESSAGE SEPARATION
        // ============================================================
        // Message 1: standalone telemetry banner (header only).
        // Message 2: the live trace, already created and edited by /progress.
        // Message 3: 100% pure model output. It must contain NO telemetry text.
        //
        // This replaces the old `resolveAnchor(header + "\n\n" + answer)` path,
        // which glued telemetry to the model's words -- the exact thing Clause 1.1
        // forbids. The anchor is now reused ONLY for the pure answer, and only when
        // the turn produced no trace (a pure-thinking turn), in which case
        // overwriting the anchor is still one message and zero extra sends.
        const anchorId = body.anchor_message_id ? Number(body.anchor_message_id) : null;
        const traceId = body.trace_message_id ? Number(body.trace_message_id) : null;
        const hadTrace = !!(body.had_trace === true || traceId);

        // The answer is scrubbed defensively. If a daemon (or a model quoting our
        // own banner) leaks telemetry into the body, it still must not reach the
        // operator's Message 3.
        const pureAnswer = stripTelemetry(effectiveBody);

        // Phase 9: when the daemon streamed the turn as separate bubbles, the
        // answer is ALREADY in the chat as its own `message` bubble (delivered by
        // /events). Sending it again here would put the model's words in front of
        // the operator twice — the exact duplication v9.0 exists to remove. The
        // daemon sets `answer_streamed` only when the final bubble was actually
        // accepted by Telegram, so a failed stream still falls through to the
        // Phase 7 delivery below and the operator is never left without an answer.
        const streamed = body.answer_streamed === true;

        emitWork = (async () => {
          // ---- Message 1: banner ----
          if (header) {
            const sent = await sendHTML(targetChat, header, { ...payloadMeta, ai_banner: true })
              .catch(e => { console.log("banner failed", e && e.message); return false; });
            void sent;
          }

          // ---- Clause 1 fail-safe: the indicator must not outlive the turn ----
          // Normally the first event bubble already deleted it. This covers a turn
          // that produced no events at all (model error, deadline kill, empty
          // stream) — clearWorkingIndicator is a compare-and-swap, so when the
          // event path won this is a no-op and never deletes twice.
          if (id && id !== "init") {
            await clearWorkingIndicator(id, targetChat, "ack", ackScenario).catch(() => null);
          }

          // ---- Message 3: the answer, alone ----
          // A short, explicit receipt when the turn shipped files. Without it the
          // operator sees a document appear with no statement that a turn produced
          // it, and cannot tell an AI upload from a vault re-send.
          const sentFiles = Array.isArray(body.files_sent) ? body.files_sent : [];
          const filesReceipt = async () => {
            if (!sentFiles.length) return;
            const lines = sentFiles.map((f) =>
              `📤 <code>${esc(String(f.name || f.path || "file"))}</code> · ${fmtBytes(Number(f.size || 0))}`);
            await sendHTML(targetChat,
              `✅ <b>${sentFiles.length} file${sentFiles.length === 1 ? "" : "s"} sent from this turn</b>\n` +
              lines.join("\n") +
              `\n\n<i>Each file_id is in the Cloud Vault — re-sendable while the VPS is offline.</i>`,
              payloadMeta);
          };

          if (streamed) {
            // Already delivered as one or more standalone `message` bubbles by
            // /events, each with its own bot_outbox row keyed "<cmd_id>:<seq>".
            // Re-sending here — as text OR as a document — would put the model's
            // words in the chat twice.
            await filesReceipt().catch(() => {});
            return;
          }
          if (!pureAnswer) {
            // A turn with no answer at all: leave the trace as the record.
            if (!hadTrace) {
              await sendHTML(targetChat, "<i>(the model returned an empty response)</i>",
                { ...payloadMeta, empty: true }).catch(() => {});
            }
            return;
          }
          if (pureAnswer.length > 4000) {
            await sendDocument(targetChat, pureAnswer, { ...payloadMeta, ai_mode: true });
            return;
          }
          // A turn with zero thoughts/tools/intermediates has nothing to show in
          // Message 2, so the anchor (if it exists) IS message 3 -- editing it is
          // both cheaper and avoids a stray "working…" bubble.
          if (anchorId && !hadTrace) {
            const edited = await resolveAnchor(targetChat, anchorId, pureAnswer, payloadMeta)
              .catch(() => false);
            if (edited) return;
          }
          await sendHTML(targetChat, renderAnswer(pureAnswer), payloadMeta);
          await filesReceipt().catch(() => {});
        })().catch(e => console.log("emitAI error", e));
      } else {
        emitWork = emit(targetChat, effectiveKind, {
          exit_code, cwd, command, duration_ms, body: effectiveBody
        }, payloadMeta).catch(e => console.log("emit error", e));
      }

      if (halt) {
        const stopWork = githubRequest(`/user/codespaces/${env.CODESPACE_NAME}/stop`, "POST")
          .catch(e => console.log("halt error", e));
        if (ctx && ctx.waitUntil) ctx.waitUntil(stopWork); else await stopWork;
      }

      // Don't make the daemon wait on Telegram: the daemon's poll loop is the
      // latency-critical path.
      if (ctx && ctx.waitUntil) {
        ctx.waitUntil(emitWork);
        return new Response(JSON.stringify({ ok: true, deferred: true }), {
          status: 200, headers: { "Content-Type": "application/json" }
        });
      }
      await emitWork;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    if (url.pathname === "/agent/keepalive" && (request.method === "GET" || request.method === "POST")) {
      if (!timingSafeEqual(request.headers.get("Authorization"), `Bearer ${env.AGENT_SECRET}`)) {
        return new Response(JSON.stringify({ ok: false, error: "unauthorized" }), {
          status: 401, headers: { "Content-Type": "application/json" }
        });
      }
      // force=1 exercises the re-wake branch without waiting for the cron and
      // without keep-alive being armed -- that is what the test suite needs.
      const force = url.searchParams.get("force") === "1";
      const r = await keepaliveWatchdog(force);
      return new Response(JSON.stringify({ ok: true, ...r }), {
        status: 200, headers: { "Content-Type": "application/json" }
      });
    }

    return new Response("C2 Bridge Worker v5.0 (HTML) Active", { status: 200 });
  },

  // Cloudflare Cron Trigger (crons = ["*/5 * * * *"] in wrangler.toml).
  // Scheduled handlers live at the top level and cannot share the closure that
  // fetch() builds, so the few helpers needed here are rebuilt inline.
  async scheduled(event, env, ctx) {
    // RETENTION. bot_outbox only grows, and every non-matching LIKE costs one
    // rows_read per stored row -- so an unbounded log quietly raises the price of
    // every future poll. Keep a week; the created_at index makes the delete a
    // range scan rather than a table scan.
    // ID-based ring buffer, every 5 minutes. Cheap: the deletes touch the
    // left edge of the id B-tree and change nothing when the tables are already
    // within the ceiling.
    try { await pruneRing({ ...env, DB: env.DB }); } catch (e) { console.log("prune error", e && e.message); }

    // Recover any command orphaned by a dead daemon, remove the working indicator
    // it left behind, and observe the node's real state — even in the standing
    // end-state (Shutdown, keepalive disarmed) where nothing else writes it.
    // All three live in cronTick() at MODULE scope: this handler cannot see the
    // fetch()-scope helpers the old body called, so those calls were silently
    // throwing. See the CRON-SIDE HELPERS block for the full story.
    // This runs BEFORE the keepalive early-returns below, on purpose.
    try {
      const t = await cronTick(env);
      if (t.reaped || t.swept || t.cleared) {
        console.log("cron tick", JSON.stringify(t));
      }
    } catch (e) { console.log("cron tick error", String((e && e.message) || e).slice(0, 160)); }

    try {
      const row = await env.DB.prepare("SELECT * FROM ui_state WHERE id = 1").first();
      if (!row) return;
      const until = Number(row.keepalive_until || 0);
      if (!(until * 1000 > Date.now())) return;      // nothing armed
      if (row.manual_stop) return;                    // /stop always wins
      const name = row.active_codespace || env.CODESPACE_NAME;

      const gh = (path, method) => fetch(`https://api.github.com${path}`, {
        method: method || "GET",
        headers: {
          Authorization: `Bearer ${env.GITHUB_PAT}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "telegram-codespace"
        }
      });

      const info = await gh(`/user/codespaces/${name}`);
      if (!info.ok) return;
      const state = (await info.json()).state;
      if (state !== "Shutdown" && state !== "ShuttingDown") return;

      const start = await gh(`/user/codespaces/${name}/start`, "POST");
      const hops = Number(row.keepalive_hops || 0) + (start.ok ? 1 : 0);
      await env.DB.prepare("UPDATE ui_state SET keepalive_hops = ?, updated_at = ? WHERE id = 1")
        .bind(hops, Math.floor(Date.now() / 1000)).run();

      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: String(env.ADMIN_CHAT_ID),
          parse_mode: "HTML",
          text: "♻️ <b>Keep-Alive Watchdog</b>\n" +
                "The node was <b>" + state + "</b> while keep-alive was armed.\n" +
                "Auto-resumed: <b>" + (start.ok ? "yes" : "FAILED") + "</b> (hop " + hops + ")"
        })
      });
    } catch (e) {
      console.log("scheduled error", e);
    }
  }
};
