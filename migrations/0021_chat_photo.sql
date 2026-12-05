-- The photo a person sent with a chat message, so the chat can show it again. Its bytes stay in R2.
ALTER TABLE agent_short_term_memory ADD COLUMN image_id TEXT CHECK (image_id IS NULL OR (role = 'user' AND length(image_id) = 36));
