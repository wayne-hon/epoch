CREATE TABLE auction_subscriptions (
 owner TEXT PRIMARY KEY NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 enabled INTEGER NOT NULL, coverage INTEGER NOT NULL, notify INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE auction_flows (
 owner TEXT NOT NULL REFERENCES auction_subscriptions(owner) ON DELETE CASCADE,
 day TEXT NOT NULL, stage TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 due INTEGER NOT NULL, session TEXT, updated INTEGER NOT NULL, observed INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(owner,day)
);
