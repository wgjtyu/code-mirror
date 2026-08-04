-- Indexes backing idle Web Push retention and session-scoped invalidation.
-- Retention sweeps remove expired subscriptions, expired watches, and terminal
-- outbox/delivery history; these indexes keep the bounded deletes cheap.
CREATE INDEX IF NOT EXISTS idx_prompt_watches_session
  ON prompt_watches(auth_session_token);

CREATE INDEX IF NOT EXISTS idx_prompt_watches_user
  ON prompt_watches(user_id);

-- Terminal outbox retention removes state != 'pending' rows whose updated_at is
-- past the retention window, so (state, updated_at) is the index that actually
-- backs the sweep.
CREATE INDEX IF NOT EXISTS idx_push_outbox_state_updated
  ON push_outbox(state, updated_at);

CREATE INDEX IF NOT EXISTS idx_push_outbox_deliveries_created
  ON push_outbox_deliveries(created_at);

CREATE INDEX IF NOT EXISTS idx_push_outbox_subscription_session
  ON push_outbox(subscription_id, auth_session_token);
