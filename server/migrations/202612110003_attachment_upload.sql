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
    );

ALTER TABLE public.attachment_quotas
    ADD COLUMN used_bytes bigint NOT NULL DEFAULT 0 CHECK (used_bytes >= 0);

CREATE INDEX attachments_expiry
    ON public.attachments (organization_id, expires_at_ms, id)
    WHERE expires_at_ms IS NOT NULL;
CREATE INDEX attachments_unbound_member
    ON public.attachments (organization_id, uploader)
    WHERE state IN ('uploading', 'ready', 'deleting');

-- Retain terminal upload keys after removing the Attachment and its object.
CREATE TABLE public.attachment_upload_receipts (
    organization_id uuid NOT NULL,
    uploader uuid NOT NULL,
    client_upload_id uuid NOT NULL,
    intent_digest bytea,
    result text NOT NULL CHECK (result IN ('expired', 'invalid_body', 'timeout', 'storage_error')),
    PRIMARY KEY (organization_id, uploader, client_upload_id),
    FOREIGN KEY (organization_id, uploader) REFERENCES public.users (organization_id, id)
);
ALTER TABLE public.attachment_upload_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON public.attachment_upload_receipts FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());
