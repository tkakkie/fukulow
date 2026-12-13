CREATE TABLE channel_mutes (
    organization_id uuid NOT NULL,
    member_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (organization_id, member_id, channel_id),
    FOREIGN KEY (organization_id, member_id) REFERENCES users (organization_id, id),
    FOREIGN KEY (organization_id, channel_id) REFERENCES channels (organization_id, id)
);
CREATE INDEX channel_mutes_by_channel
    ON channel_mutes (organization_id, channel_id, member_id);

CREATE FUNCTION reject_dm_channel_mute() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.channels
        WHERE organization_id = NEW.organization_id AND id = NEW.channel_id AND kind = 'channel'
    ) THEN
        RAISE EXCEPTION 'only ordinary Channels can be muted' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END $$;
CREATE TRIGGER channel_mutes_no_dm
    AFTER INSERT OR UPDATE OF organization_id, channel_id ON channel_mutes
    FOR EACH ROW EXECUTE FUNCTION reject_dm_channel_mute();

ALTER TABLE channel_mutes ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON channel_mutes FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());
