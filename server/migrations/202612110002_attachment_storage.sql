CREATE TABLE public.attachments (
    organization_id uuid NOT NULL,
    id uuid NOT NULL,
    channel_id uuid NOT NULL,
    uploader uuid NOT NULL,
    client_upload_id uuid NOT NULL,
    content_length bigint NOT NULL CHECK (content_length >= 0),
    file_name text,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, id),
    UNIQUE (organization_id, uploader, client_upload_id),
    FOREIGN KEY (organization_id, channel_id) REFERENCES public.channels (organization_id, id),
    FOREIGN KEY (organization_id, uploader) REFERENCES public.users (organization_id, id)
);

CREATE TABLE public.attachment_quotas (
    organization_id uuid PRIMARY KEY REFERENCES public.organizations (organization_id),
    reserved_bytes bigint NOT NULL DEFAULT 0 CHECK (reserved_bytes >= 0)
);

ALTER TABLE public.attachments ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON public.attachments FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());
ALTER TABLE public.attachment_quotas ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON public.attachment_quotas FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());

-- Storage is cumulative. Operations retain the adjacent months for the overlap window.
CREATE TABLE public.attachment_usage (
    counter text PRIMARY KEY CHECK (counter IN ('storage', 'class_a', 'class_b')),
    usage_month bigint,
    previous_spent bigint NOT NULL DEFAULT 0 CHECK (previous_spent >= 0),
    spent bigint NOT NULL DEFAULT 0 CHECK (spent >= 0),
    next_spent bigint NOT NULL DEFAULT 0 CHECK (next_spent >= 0),
    bucket_microtokens bigint CHECK (bucket_microtokens >= 0),
    bucket_stamp_us bigint,
    resync_required boolean NOT NULL DEFAULT false,
    CHECK ((bucket_microtokens IS NULL) = (bucket_stamp_us IS NULL)),
    CHECK (usage_month IS NOT NULL OR (previous_spent = 0 AND next_spent = 0)),
    CHECK (counter <> 'storage' OR usage_month IS NULL),
    CHECK (counter = 'storage' OR usage_month IS NOT NULL OR spent = 0)
);
INSERT INTO public.attachment_usage (counter) VALUES ('storage'), ('class_a'), ('class_b');

-- Default grants can be present before migrate reapplies db-grants.sql.
DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_app') THEN
        REVOKE ALL ON public.attachment_usage FROM fukulow_app;
    END IF;
END $$;

-- A constant default uses PostgreSQL's metadata fast path for existing Messages.
ALTER TABLE public.messages ADD COLUMN has_attachments boolean NOT NULL DEFAULT false;
