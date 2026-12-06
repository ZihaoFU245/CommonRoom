CREATE TABLE IF NOT EXISTS retention_batch(conversation TEXT PRIMARY KEY) WITHOUT ROWID;
DROP TRIGGER IF EXISTS retention_delete;
CREATE TRIGGER retention_delete AFTER DELETE ON messages
WHEN NOT EXISTS(SELECT 1 FROM retention_batch WHERE conversation=OLD.conversation) BEGIN
 UPDATE retention SET count=count-1,
 oldest=CASE WHEN oldest=OLD.sequence THEN
   (SELECT min(sequence) FROM messages WHERE conversation=OLD.conversation) ELSE oldest END
 WHERE conversation=OLD.conversation;
 DELETE FROM retention WHERE conversation=OLD.conversation AND count=0;
END;
