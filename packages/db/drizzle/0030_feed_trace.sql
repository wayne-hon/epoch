-- A minute bucket per provider/endpoint/outcome. Never persist URLs, tickers or payloads here.
CREATE TABLE feed_trace (
  bucket INTEGER NOT NULL, endpoint TEXT NOT NULL, provider TEXT NOT NULL,
  trigger TEXT NOT NULL, run_id TEXT NOT NULL, outcome TEXT NOT NULL, http INTEGER NOT NULL,
  calls INTEGER NOT NULL, duration INTEGER NOT NULL, last_at INTEGER NOT NULL, records INTEGER NOT NULL,
  PRIMARY KEY(bucket,endpoint,provider,trigger,run_id,outcome,http)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE TABLE feed_subscriptions (
  id TEXT PRIMARY KEY, doc INTEGER NOT NULL, params TEXT NOT NULL, enabled INTEGER NOT NULL,
  updated INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE feed_deliveries (
  subscription TEXT NOT NULL, due INTEGER NOT NULL, started INTEGER NOT NULL, finished INTEGER,
  status TEXT NOT NULL, records INTEGER NOT NULL DEFAULT 0, reason TEXT,
  PRIMARY KEY(subscription,due)
) WITHOUT ROWID;
--> statement-breakpoint
CREATE INDEX feed_deliveries_started ON feed_deliveries(started);
