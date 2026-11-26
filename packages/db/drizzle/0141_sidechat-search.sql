-- SQC-2a: one canonical eligibility projection. Archived sidechat sessions
-- remain eligible; digest/tool/event/reasoning/attachment bodies never enter
-- this view. The later domain service still validates the actual owner pair.
CREATE VIEW sidechat_search_source AS
SELECT message.id AS message_id, message.thread_id, message.role,
  message.content, message.seq, message.created_at
FROM experience_copilot_messages AS message
JOIN experience_copilot_threads AS thread ON thread.id = message.thread_id
WHERE message.role IN ('user', 'assistant')
  AND thread.agent_kind = 'sidechat-ooc'
  AND thread.chat_id IS NOT NULL AND thread.branch_id IS NOT NULL;
--> statement-breakpoint
-- Own a content copy, not an external-content table: native DELETE can remove
-- old tokens after an implicit REPLACE/FK cascade has removed the source row.
-- Only content is indexed. Document identity lives in the ordinary integer-PK
-- map, never in a message's VACUUM-sensitive implicit rowid or an FTS rank.
CREATE VIRTUAL TABLE sidechat_message_search USING fts5(
  content, tokenize='trigram case_sensitive 0', detail=full
);
--> statement-breakpoint
CREATE TRIGGER sidechat_search_documents_insert AFTER INSERT ON sidechat_search_documents
BEGIN
  INSERT INTO sidechat_message_search(rowid, content)
  SELECT NEW.id, content FROM sidechat_search_source WHERE message_id = NEW.message_id;
END;
--> statement-breakpoint
CREATE TRIGGER sidechat_search_documents_delete AFTER DELETE ON sidechat_search_documents
BEGIN
  DELETE FROM sidechat_message_search WHERE rowid = OLD.id;
END;
--> statement-breakpoint
-- A source UPSERT deliberately touches message_id even when it is unchanged:
-- refresh this one document from the current source, preserving its map ID.
CREATE TRIGGER sidechat_search_documents_update AFTER UPDATE ON sidechat_search_documents
BEGIN
  DELETE FROM sidechat_message_search WHERE rowid = OLD.id;
  INSERT INTO sidechat_message_search(rowid, content)
  SELECT NEW.id, content FROM sidechat_search_source WHERE message_id = NEW.message_id;
END;
--> statement-breakpoint
-- AFTER INSERT, not a destructive BEFORE INSERT: ignored conflicts must keep
-- the prior document intact. FK actions clean a REPLACE's old map even with
-- recursive_triggers OFF; the UPSERT also repairs an existing map in place.
CREATE TRIGGER sidechat_search_messages_insert AFTER INSERT ON experience_copilot_messages
BEGIN
  DELETE FROM sidechat_search_documents
  WHERE message_id = NEW.id AND NOT EXISTS (
    SELECT 1 FROM sidechat_search_source WHERE message_id = NEW.id
  );
  INSERT INTO sidechat_search_documents(message_id)
  SELECT message_id FROM sidechat_search_source WHERE message_id = NEW.id
  ON CONFLICT(message_id) DO UPDATE SET message_id = excluded.message_id;
END;
--> statement-breakpoint
CREATE TRIGGER sidechat_search_messages_update
AFTER UPDATE OF id, thread_id, role, content ON experience_copilot_messages
WHEN OLD.id IS NOT NEW.id OR OLD.thread_id IS NOT NEW.thread_id
  OR OLD.role IS NOT NEW.role OR OLD.content IS NOT NEW.content
BEGIN
  DELETE FROM sidechat_search_documents
  WHERE message_id IN (OLD.id, NEW.id) AND NOT EXISTS (
    SELECT 1 FROM sidechat_search_source
    WHERE sidechat_search_source.message_id = sidechat_search_documents.message_id
  );
  INSERT INTO sidechat_search_documents(message_id)
  SELECT message_id FROM sidechat_search_source WHERE message_id = NEW.id
  ON CONFLICT(message_id) DO UPDATE SET message_id = excluded.message_id;
END;
--> statement-breakpoint
-- Explicit cleanup also keeps direct deletes coherent with FK enforcement
-- temporarily off; normal thread/branch/chat cascades use the same map trigger.
CREATE TRIGGER sidechat_search_messages_delete AFTER DELETE ON experience_copilot_messages
BEGIN
  DELETE FROM sidechat_search_documents WHERE message_id = OLD.id;
END;
--> statement-breakpoint
-- Owner/kind eligibility can change without a message write. Do not react to
-- title/archive/metrics/seq/frontier touches or scan history on ordinary sends.
CREATE TRIGGER sidechat_search_threads_update
AFTER UPDATE OF chat_id, branch_id, agent_kind ON experience_copilot_threads
WHEN OLD.chat_id IS NOT NEW.chat_id OR OLD.branch_id IS NOT NEW.branch_id
  OR OLD.agent_kind IS NOT NEW.agent_kind
BEGIN
  DELETE FROM sidechat_search_documents
  WHERE message_id IN (SELECT id FROM experience_copilot_messages WHERE thread_id = NEW.id)
    AND NOT EXISTS (
      SELECT 1 FROM sidechat_search_source
      WHERE sidechat_search_source.message_id = sidechat_search_documents.message_id
    );
  INSERT INTO sidechat_search_documents(message_id)
  SELECT message_id FROM sidechat_search_source WHERE thread_id = NEW.id
  ON CONFLICT(message_id) DO NOTHING;
END;
--> statement-breakpoint
-- Backfill and full canonical repair share this view and the map's triggers.
-- A full rebuild runs DELETE FROM FTS, DELETE FROM map, then this INSERT and
-- integrity-check in ONE transaction; it never changes source rows or epochs.
DELETE FROM sidechat_search_documents
WHERE NOT EXISTS (
  SELECT 1 FROM sidechat_search_source
  WHERE sidechat_search_source.message_id = sidechat_search_documents.message_id
);
--> statement-breakpoint
INSERT INTO sidechat_search_documents(message_id)
SELECT message_id FROM sidechat_search_source WHERE 1
ON CONFLICT(message_id) DO UPDATE SET message_id = excluded.message_id;
--> statement-breakpoint
INSERT INTO sidechat_message_search(sidechat_message_search) VALUES('integrity-check');
