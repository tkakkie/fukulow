-- A nullable column without a default is a metadata-only change.
ALTER TABLE public.messages ADD COLUMN edited_at timestamptz;

-- The new shape also accepts every old row. Enforce it on future writes
-- without scanning the log under ACCESS EXCLUSIVE.
ALTER TABLE public.channel_log
    DROP CONSTRAINT channel_log_event_shape,
    ADD CONSTRAINT channel_log_event_shape CHECK (
        (kind = 'move' AND destination_topic_id IS NOT NULL
            AND source_topic_id IS DISTINCT FROM destination_topic_id AND emoji IS NULL AND present IS NULL)
        OR (kind = 'reaction' AND source_topic_id IS NULL AND destination_topic_id IS NULL
            AND emoji IS NOT NULL AND present IS NOT NULL)
        OR (kind IN ('edit', 'delete') AND source_topic_id IS NULL AND destination_topic_id IS NULL
            AND emoji IS NULL AND present IS NULL)
    ) NOT VALID;

CREATE FUNCTION public.fukulow_message_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.deleted THEN
        IF NOT NEW.deleted OR NEW.body <> '' OR NEW.edited_at IS NOT NULL THEN
            RAISE EXCEPTION 'Message tombstone is irreversible' USING ERRCODE = 'P0001';
        END IF;
    ELSIF NEW.deleted THEN
        NEW.body := '';
        NEW.edited_at := NULL;
    END IF;
    RETURN NEW;
END $$;

CREATE TRIGGER messages_tombstone BEFORE UPDATE OF body, deleted, edited_at ON public.messages
    FOR EACH ROW EXECUTE FUNCTION public.fukulow_message_tombstone();

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_app') THEN
        GRANT UPDATE (edited_at) ON public.messages TO fukulow_app;
    END IF;
END $$;
