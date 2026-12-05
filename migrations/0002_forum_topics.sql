-- Форум-темы: один топик = один диалог.
-- Отдельная таблица, а не колонка в dialogs: существующие личные диалоги
-- не трогаем, а миграция остаётся идемпотентной (CREATE IF NOT EXISTS).
CREATE TABLE IF NOT EXISTS dialog_threads (
  chat_id   INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  dialog_id TEXT    NOT NULL UNIQUE REFERENCES dialogs(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (chat_id, thread_id)
);

CREATE INDEX IF NOT EXISTS idx_dialog_threads_dialog ON dialog_threads(dialog_id);
