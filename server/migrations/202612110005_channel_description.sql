ALTER TABLE channels
    ADD COLUMN description text,
    ADD CONSTRAINT channels_description_length CHECK (char_length(description) BETWEEN 1 AND 250),
    ADD CONSTRAINT channels_description_kind CHECK (kind = 'channel' OR description IS NULL);
