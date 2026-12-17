ALTER TABLE auction_subscriptions ADD COLUMN focused INTEGER NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE auction_flows ADD COLUMN focus TEXT;
--> statement-breakpoint
CREATE TRIGGER auction_flow_session_deleted AFTER DELETE ON agent_sessions
BEGIN
  UPDATE auction_flows SET session=NULL, focus=NULL,
    stage=CASE WHEN stage IN ('preparing','waiting','analysis','delivery') THEN 'cancelled' ELSE stage END
  WHERE session=OLD.id;
END;
