-- Per-subscription durable activity state backing the unopened-push cutoff
-- (ADR-0040). accepted_since_last_activity counts accepted deliveries (a push
-- service 2xx whose pending outbox row atomically became delivered) since the
-- last foreground activity acknowledgement for this subscription; at
-- pushSuppressionThreshold (3) future enqueues are filtered out and pre-send
-- revalidation skips pending work. last_activity_at records when the most
-- recent activity acknowledgement was applied. A new subscription starts at
-- zero; a reassociation (owner, session, or keys changed) restarts the counter
-- at zero and clears the activity timestamp.
ALTER TABLE web_push_subscriptions ADD COLUMN accepted_since_last_activity INTEGER NOT NULL DEFAULT 0 CHECK (accepted_since_last_activity BETWEEN 0 AND 3);
ALTER TABLE web_push_subscriptions ADD COLUMN last_activity_at TEXT;
