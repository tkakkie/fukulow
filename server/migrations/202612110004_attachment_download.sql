ALTER TABLE public.attachments
    ADD COLUMN message_id uuid,
    ADD CONSTRAINT attachment_bound_message FOREIGN KEY (organization_id, channel_id, message_id)
        REFERENCES public.messages (organization_id, channel_id, id),
    DROP CONSTRAINT attachment_upload_state,
    ADD CONSTRAINT attachment_upload_state CHECK (
        (message_id IS NULL AND (
            (state = 'pending' AND expires_at_ms IS NULL AND sha256 IS NULL AND cleanup_result IS NULL)
            OR (state = 'uploading' AND expires_at_ms IS NOT NULL AND sha256 IS NULL AND cleanup_result IS NULL)
            OR (state = 'ready' AND expires_at_ms IS NOT NULL AND sha256 IS NOT NULL AND cleanup_result IS NULL)
            OR (state = 'deleting' AND expires_at_ms IS NOT NULL AND cleanup_result IS NOT NULL)
            OR (state = 'abandoned' AND expires_at_ms IS NULL AND cleanup_result IS NOT NULL)
        ))
        OR (state = 'bound' AND message_id IS NOT NULL AND expires_at_ms IS NULL
            AND sha256 IS NOT NULL AND cleanup_result IS NULL)
    );
