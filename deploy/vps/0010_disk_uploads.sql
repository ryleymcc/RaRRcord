CREATE TABLE IF NOT EXISTS disk_upload_publications (
  key TEXT PRIMARY KEY
);
CREATE INDEX IF NOT EXISTS messages_attachment_lookup ON messages(attachment) WHERE attachment IS NOT NULL;
