CREATE TABLE saved_message_owners (
    organization_id uuid NOT NULL,
    member_id uuid NOT NULL,
    PRIMARY KEY (organization_id, member_id),
    FOREIGN KEY (organization_id, member_id) REFERENCES users (organization_id, id)
);

CREATE TABLE saved_messages (
    organization_id uuid NOT NULL,
    member_id uuid NOT NULL,
    channel_id uuid NOT NULL,
    message_id uuid NOT NULL,
    saved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (organization_id, member_id, message_id),
    FOREIGN KEY (organization_id, member_id) REFERENCES users (organization_id, id),
    FOREIGN KEY (organization_id, channel_id, message_id) REFERENCES messages (organization_id, channel_id, id)
);

CREATE INDEX saved_messages_page ON saved_messages (organization_id, member_id, saved_at DESC, message_id DESC);

ALTER TABLE saved_message_owners ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON saved_message_owners FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());

ALTER TABLE saved_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON saved_messages FOR ALL
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());
