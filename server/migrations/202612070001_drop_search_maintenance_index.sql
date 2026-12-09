-- Messages cannot be hard-deleted, and term diffs use the full lookup key.
DROP INDEX public.message_search_terms_maintenance;
