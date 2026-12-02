CREATE VIRTUAL TABLE IF NOT EXISTS chat_message_search_fts USING fts5(
  search_text, content='', contentless_delete=1, tokenize='trigram case_sensitive 1', detail=none
);
CREATE VIRTUAL TABLE IF NOT EXISTS chat_message_search_chars USING fts5(
  tokens, content='', contentless_delete=1, tokenize='ascii', detail=none
);
CREATE TABLE IF NOT EXISTS chat_message_search_dirty(id INTEGER PRIMARY KEY);
CREATE TRIGGER IF NOT EXISTS chat_message_search_insert AFTER INSERT ON chat_message_records BEGIN
  INSERT OR IGNORE INTO chat_message_search_dirty VALUES(NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS chat_message_search_update AFTER UPDATE ON chat_message_records
-- An UPSERT's DO UPDATE can override the trigger's OR IGNORE with ABORT.
-- A legacy import and its first delta can touch the same row in one transaction.
WHEN (NEW.body IS NOT OLD.body OR NEW.id IS NOT OLD.id)
 AND NOT EXISTS(SELECT 1 FROM chat_message_search_dirty WHERE id=NEW.rowid) BEGIN
  INSERT OR IGNORE INTO chat_message_search_dirty VALUES(NEW.rowid);
END;
CREATE TRIGGER IF NOT EXISTS chat_message_search_delete AFTER DELETE ON chat_message_records BEGIN
  INSERT OR IGNORE INTO chat_message_search_dirty VALUES(OLD.rowid);
END;

CREATE TABLE IF NOT EXISTS chat_archive_group_index(
  group_id INTEGER PRIMARY KEY,
  character_id TEXT NOT NULL,
  group_index INTEGER NOT NULL,
  UNIQUE(character_id, group_index)
);
CREATE VIRTUAL TABLE IF NOT EXISTS chat_archive_search_fts USING fts5(
  search_text, content='', contentless_delete=1, tokenize='trigram case_sensitive 1', detail=none
);
CREATE VIRTUAL TABLE IF NOT EXISTS chat_archive_search_chars USING fts5(
  tokens, content='', contentless_delete=1, tokenize='ascii', detail=none
);
