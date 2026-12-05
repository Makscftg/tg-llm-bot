-- Перенос состояния бота из KV в D1.
-- KV остаётся только для кэша моделей (models:*), антиспама (rl:*)
-- и эфемерных кэшей поиска/страниц (ws:*, wp:*).

PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  chat_id            INTEGER PRIMARY KEY,
  provider           TEXT    NOT NULL,
  models_json        TEXT    NOT NULL DEFAULT '{}',
  current_dialog     TEXT,
  thinking           TEXT    NOT NULL DEFAULT 'off',
  max_out            INTEGER,
  max_ctx            INTEGER,
  big                INTEGER NOT NULL DEFAULT 0,
  web                INTEGER NOT NULL DEFAULT 1,
  think_budgets_json TEXT,
  created_at         INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dialogs (
  id                  TEXT    PRIMARY KEY,
  chat_id             INTEGER NOT NULL,
  title               TEXT    NOT NULL,
  system              TEXT,
  archived            INTEGER NOT NULL DEFAULT 0,
  recent_updates_json TEXT    NOT NULL DEFAULT '[]',
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_dialogs_chat ON dialogs(chat_id, created_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  dialog_id   TEXT    NOT NULL REFERENCES dialogs(id) ON DELETE CASCADE,
  role        TEXT    NOT NULL CHECK (role IN ('user', 'assistant')),
  content     TEXT    NOT NULL,
  images_json TEXT,
  ts          INTEGER NOT NULL,
  UNIQUE (dialog_id, ts, role)
);

CREATE INDEX IF NOT EXISTS idx_messages_dialog_ts ON messages(dialog_id, ts, id);

CREATE TABLE IF NOT EXISTS usage (
  dialog_id       TEXT PRIMARY KEY REFERENCES dialogs(id) ON DELETE CASCADE,
  prompt          INTEGER NOT NULL DEFAULT 0,
  completion      INTEGER NOT NULL DEFAULT 0,
  requests        INTEGER NOT NULL DEFAULT 0,
  cached          INTEGER NOT NULL DEFAULT 0,
  last_prompt     INTEGER,
  last_completion INTEGER,
  last_cached     INTEGER,
  last_at         INTEGER
);

CREATE TABLE IF NOT EXISTS access (
  user_id    INTEGER PRIMARY KEY,
  status     TEXT NOT NULL,
  at         INTEGER NOT NULL,
  username   TEXT,
  first_name TEXT,
  chat_id    INTEGER
);

CREATE INDEX IF NOT EXISTS idx_access_status ON access(status, at);

-- Ключи провайдеров и ручные vision-переопределения тоже уезжают из KV.
CREATE TABLE IF NOT EXISTS api_keys (
  provider    TEXT PRIMARY KEY,
  sealed_json TEXT NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vision_overrides (
  provider TEXT NOT NULL,
  model    TEXT NOT NULL,
  value    INTEGER NOT NULL,
  PRIMARY KEY (provider, model)
);

-- Отметка «чат уже перенесён из KV». Нужна, чтобы после удаления
-- мигрированного диалога он не подтянулся из старого KV повторно.
CREATE TABLE IF NOT EXISTS kv_migrations (
  chat_id     INTEGER PRIMARY KEY,
  migrated_at INTEGER NOT NULL,
  dialogs     INTEGER NOT NULL DEFAULT 0,
  messages    INTEGER NOT NULL DEFAULT 0
);
