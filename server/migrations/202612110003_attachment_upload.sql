ALTER TABLE public.attachments
    ADD COLUMN state text NOT NULL DEFAULT 'pending',
    ADD COLUMN expires_at_ms bigint,
    ADD COLUMN sha256 bytea,
    ADD COLUMN inline_type text,
    ADD COLUMN width integer,
    ADD COLUMN height integer,
    ADD CONSTRAINT attachment_inline_dimensions CHECK (
        (inline_type IS NULL AND width IS NULL AND height IS NULL)
        OR (inline_type IS NOT NULL AND width IS NOT NULL AND height IS NOT NULL)
    ),
    ADD COLUMN cleanup_result text,
    ADD CONSTRAINT attachment_upload_state CHECK (
        (state = 'pending' AND expires_at_ms IS NULL AND sha256 IS NULL AND cleanup_result IS NULL)
        OR (state = 'uploading' AND expires_at_ms IS NOT NULL AND sha256 IS NULL AND cleanup_result IS NULL)
        OR (state = 'ready' AND expires_at_ms IS NOT NULL AND sha256 IS NOT NULL AND cleanup_result IS NULL)
        OR (state = 'deleting' AND expires_at_ms IS NOT NULL AND cleanup_result IS NOT NULL)
        -- Keep sha256 on abandoned rows to record whether the upload reached ready.
        OR (state = 'abandoned' AND expires_at_ms IS NULL AND cleanup_result IS NOT NULL)
    );

ALTER TABLE public.attachment_quotas
    ADD COLUMN used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0);

CREATE INDEX attachments_expiry
    ON public.attachments (organization_id, expires_at_ms, id)
    WHERE expires_at_ms IS NOT NULL;
CREATE INDEX attachments_unbound_member
    ON public.attachments (organization_id, uploader)
    WHERE state IN ('uploading', 'ready', 'deleting');
