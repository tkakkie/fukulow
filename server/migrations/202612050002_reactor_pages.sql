CREATE INDEX message_reactions_reactor_page
    ON message_reactions (organization_id, message_id, emoji, member_id);
