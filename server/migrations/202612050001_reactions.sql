CREATE TABLE message_reactions (
    organization_id uuid NOT NULL,
    message_id uuid NOT NULL,
    member_id uuid NOT NULL,
    emoji text NOT NULL,
    PRIMARY KEY (organization_id, message_id, member_id, emoji),
    FOREIGN KEY (organization_id, message_id) REFERENCES messages (organization_id, id),
    FOREIGN KEY (organization_id, member_id) REFERENCES users (organization_id, id)
);

CREATE TABLE message_reaction_counts (
    organization_id uuid NOT NULL,
    message_id uuid NOT NULL,
    emoji text NOT NULL,
    count bigint NOT NULL CHECK (count > 0),
    PRIMARY KEY (organization_id, message_id, emoji),
    FOREIGN KEY (organization_id, message_id) REFERENCES messages (organization_id, id)
);

ALTER TABLE message_reactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON message_reactions
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());
ALTER TABLE message_reaction_counts ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON message_reaction_counts
    USING (organization_id = fukulow_current_org())
    WITH CHECK (organization_id = fukulow_current_org());

-- The constant default covers old tuples without rewriting the heap.
ALTER TABLE messages ADD COLUMN reactions_version bigint NOT NULL DEFAULT 0,
    ADD CHECK (reactions_version >= 0) NOT VALID;

-- The old checks and the new NULL defaults imply these checks for existing rows.
-- NOT VALID enforces them on future writes without a scan under ACCESS EXCLUSIVE.
ALTER TABLE operation_receipts
    ADD COLUMN outcome_present boolean,
    DROP CONSTRAINT operation_receipts_kind_check,
    DROP CONSTRAINT operation_receipts_outcome_version_check,
    ADD CONSTRAINT operation_receipts_kind_check
        CHECK (kind IN ('edit', 'move', 'delete', 'reaction')) NOT VALID,
    ADD CONSTRAINT operation_receipts_outcome_version_check
        CHECK (outcome_version > 0 OR (kind = 'reaction' AND outcome_version = 0 AND outcome_event_seq IS NULL)) NOT VALID,
    ADD CONSTRAINT operation_receipts_reaction_outcome
        CHECK ((outcome_present IS NOT NULL) = (kind = 'reaction')
            AND (kind <> 'reaction' OR NOT outcome_deleted)) NOT VALID;

ALTER TABLE channel_log
    ADD COLUMN emoji text,
    ADD COLUMN present boolean,
    ALTER COLUMN destination_topic_id DROP NOT NULL,
    DROP CONSTRAINT channel_log_event_shape,
    ADD CONSTRAINT channel_log_event_shape CHECK (
        (kind = 'move' AND destination_topic_id IS NOT NULL
            AND source_topic_id IS DISTINCT FROM destination_topic_id AND emoji IS NULL AND present IS NULL)
        OR (kind = 'reaction' AND source_topic_id IS NULL AND destination_topic_id IS NULL
            AND emoji IS NOT NULL AND present IS NOT NULL)
    ) NOT VALID;

DO $$
BEGIN
    IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'fukulow_app') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON message_reactions, message_reaction_counts TO fukulow_app;
        GRANT UPDATE (reactions_version) ON messages TO fukulow_app;
    END IF;
END $$;
