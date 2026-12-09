SELECT json_build_object(
  'rowCounts', json_build_object(
    'organizations', (SELECT count(*) FROM public.organizations),
    'members', (SELECT count(*) FROM public.users),
    'channels', (SELECT count(*) FROM public.channels),
    'messages', (SELECT count(*) FROM public.messages),
    'messageSearchTerms', (SELECT count(*) FROM public.message_search_terms)),
  'sizesBytes', json_build_object(
    'database', pg_database_size(current_database()),
    'messages', pg_total_relation_size('public.messages'),
    'messageSearchTerms', pg_total_relation_size('public.message_search_terms')));
