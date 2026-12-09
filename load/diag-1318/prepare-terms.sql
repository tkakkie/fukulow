-- Zone assignment is captured before compacting the high-sequence tie rows.
CREATE TABLE stage_w_term_zones AS
SELECT organization_id, id, CASE
  WHEN seq > 100000 THEN 3
  WHEN id >= :'tail_first'::uuid AND id <= :'churn_last'::uuid THEN 3
  WHEN id >= :'middle_first'::uuid AND id < :'tail_first'::uuid THEN 2
  ELSE 1 END AS zone
FROM messages WHERE NOT deleted OR seq > 100000;
ALTER TABLE stage_w_term_zones ADD PRIMARY KEY (organization_id, id);
ANALYZE stage_w_term_zones;
