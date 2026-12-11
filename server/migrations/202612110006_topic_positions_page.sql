-- A short projection page can fetch the Member's matching Topic positions in one scope scan.
CREATE INDEX topic_read_positions_page_scope ON topic_read_positions (organization_id, member_id, channel_id);
