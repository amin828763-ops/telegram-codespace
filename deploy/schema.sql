CREATE TABLE _cf_KV (
        key TEXT PRIMARY KEY,
        value BLOB
      ) WITHOUT ROWID;
CREATE TABLE bot_outbox (id INTEGER PRIMARY KEY AUTOINCREMENT, method TEXT NOT NULL, chat_id TEXT NOT NULL, payload TEXT NOT NULL, reply_to_command TEXT, scenario TEXT, status TEXT DEFAULT 'pending', created_at INTEGER DEFAULT (unixepoch()), entities TEXT);
CREATE TABLE commands (id INTEGER PRIMARY KEY AUTOINCREMENT, chat_id TEXT NOT NULL, command TEXT NOT NULL, priority INTEGER DEFAULT 0, status TEXT DEFAULT 'pending', created_at INTEGER DEFAULT (unixepoch()), scenario TEXT);
CREATE TABLE d1_meter (
  day TEXT PRIMARY KEY,
  rows_read INTEGER DEFAULT 0,
  rows_written INTEGER DEFAULT 0,
  source TEXT DEFAULT 'self',
  updated_at INTEGER
);
CREATE TABLE quota_ledger (id INTEGER PRIMARY KEY, codespace_state TEXT, last_seen_ts INTEGER, month TEXT, used_core_seconds INTEGER DEFAULT 0, updated_at INTEGER);
CREATE TABLE scenarios (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, status TEXT NOT NULL, detail TEXT, started_at INTEGER DEFAULT (unixepoch()), ended_at INTEGER);
CREATE TABLE sqlite_sequence(name,seq);
CREATE TABLE telemetry (key TEXT PRIMARY KEY, egress_ip TEXT, backend TEXT, blacklisted INTEGER, session_id TEXT, wall_count INTEGER, updated_at INTEGER);
CREATE TABLE ui_state (id INTEGER PRIMARY KEY, mode TEXT DEFAULT "shell", session_id TEXT DEFAULT "", turn_count INTEGER DEFAULT 0, last_egress_ip TEXT DEFAULT "", last_backend TEXT DEFAULT "", updated_at INTEGER, active_model TEXT, model_catalog TEXT, net_pref TEXT, active_codespace TEXT, cs_create_sku TEXT, cs_create_region TEXT, cs_create_idle INTEGER, keepalive_until INTEGER, keepalive_hops INTEGER, manual_stop INTEGER DEFAULT 0, last_model TEXT);
CREATE INDEX idx_cmd_created ON commands(created_at);
CREATE INDEX idx_cmd_scenario ON commands(scenario, id);
CREATE INDEX idx_outbox_created ON bot_outbox(created_at);
CREATE INDEX idx_outbox_scenario ON bot_outbox(scenario, id);
ALTER TABLE commands ADD COLUMN claimed_at INTEGER;
CREATE INDEX IF NOT EXISTS idx_cmd_status_claimed ON commands(status, claimed_at);
CREATE INDEX idx_status_priority ON commands(status, priority DESC, id ASC);-- ============================================================================
-- Clause 3 (Phase 7): account switcher credential-input state machine.
-- `pending_input` is 'gh_token' or 'cf_creds' while the bot is waiting for a
-- credential. It MUST be cleared by any other button, and the credential
-- message must be deleted from Telegram the moment it is received.
-- These are separate ALTERs so re-running the schema on an existing database
-- (which is how the switch-*.sh scripts bootstrap D1) stays idempotent.
-- ============================================================================
ALTER TABLE ui_state ADD COLUMN pending_input TEXT DEFAULT '';
ALTER TABLE ui_state ADD COLUMN pending_at INTEGER DEFAULT 0;

-- ============================================================================
-- Phase 8: native in-chat Telegram file I/O + session catalogue.
--
-- `file_vault` holds ONLY Telegram metadata. Zero binary bytes ever enter D1:
-- Telegram itself is the blob store, addressed by the persistent `file_id`
-- returned by sendDocument/sendPhoto. That is what lets the Cloud Vault
-- re-deliver a file in <1s while the Codespace is Shutdown.
-- ============================================================================
CREATE TABLE IF NOT EXISTS file_vault (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL,            -- Telegram persistent id (the blob address)
  file_unique_id TEXT,              -- stable across bot re-uploads of same bytes
  file_name TEXT,
  file_path TEXT,                   -- the VPS path it came from / went to
  mime_type TEXT,
  size INTEGER DEFAULT 0,
  sha256 TEXT,                      -- prefix is enough; we never store the blob
  direction TEXT NOT NULL,          -- 'outbound' (VPS->chat) | 'inbound' (chat->VPS)
  chat_id TEXT,
  message_id INTEGER,
  caption TEXT,
  created_at INTEGER DEFAULT (unixepoch())
);
CREATE INDEX IF NOT EXISTS idx_vault_created ON file_vault(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_vault_uid ON file_vault(file_unique_id);
CREATE INDEX IF NOT EXISTS idx_vault_dir ON file_vault(direction, id DESC);

ALTER TABLE ui_state ADD COLUMN sessions_catalogue TEXT DEFAULT '';
ALTER TABLE ui_state ADD COLUMN ai_session_id TEXT DEFAULT '';

-- ============================================================================
-- Phase 9 (v9.0): chronological separate-bubble event stream.
--   bot_outbox.event_key   the idempotency key "<cmd_id>:<seq>" (or
--                          "<cmd_id>:<seq>#<chunk>" for a split bubble). UNIQUE
--                          so a re-posted event is a provable no-op at the DB
--                          level. NULL on every pre-Phase-9 row, and SQLite
--                          treats NULLs as distinct, so the index is safe to
--                          create over an existing table.
--   commands.working_msg_id  the `⏳ Agent is working...` message the Worker
--                          sends the instant an AI-mode prompt is queued. The
--                          first event bubble deletes it; ack/cancel/kill delete
--                          it as a fail-safe so it can never linger.
-- ============================================================================
ALTER TABLE bot_outbox ADD COLUMN event_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_event_key ON bot_outbox(event_key);
ALTER TABLE commands ADD COLUMN working_msg_id INTEGER;
