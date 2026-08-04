-- Index backing the stale pending outbox retention sweep. Retention removes
-- pending rows that outlived the payload TTL plus retry budget (created_at past
-- the age policy), so (state, created_at) keeps the bounded deletes cheap even
-- for subscriptions with no expiration that are never pruned by the expiry
-- sweep.
CREATE INDEX IF NOT EXISTS idx_push_outbox_pending_created
  ON push_outbox(state, created_at);
