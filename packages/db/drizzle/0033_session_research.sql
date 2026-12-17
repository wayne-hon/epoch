ALTER TABLE agent_automations ADD COLUMN session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE auction_subscriptions ADD COLUMN session_id TEXT REFERENCES agent_sessions(id) ON DELETE SET NULL;
--> statement-breakpoint
UPDATE agent_automations SET session_id=last_session_id WHERE EXISTS (
 SELECT 1 FROM agent_sessions s WHERE s.id=agent_automations.last_session_id
 AND s.user_id IS agent_automations.user_id AND s.archived=0
 AND coalesce(s.preset_id,'standard')=coalesce(agent_automations.preset_id,'standard'));
--> statement-breakpoint
UPDATE agent_automations SET enabled=0 WHERE session_id IS NULL;
--> statement-breakpoint
UPDATE agent_automations AS a SET last_status='completed',last_error=NULL
 WHERE last_status='running' AND session_id IS NOT NULL
 AND (SELECT count(*) FROM agent_messages WHERE session_id=a.session_id AND role='user')=1
 AND EXISTS(SELECT 1 FROM agent_messages m WHERE m.session_id=a.session_id AND m.role='user'
   AND json_extract(m.payload,'$.content')=a.prompt AND m.created_at>=a.last_run_at-1000)
 AND (SELECT json_extract(m.payload,'$.stopReason') FROM agent_messages m
   WHERE m.session_id=a.session_id ORDER BY m.seq DESC LIMIT 1)='stop';
--> statement-breakpoint
UPDATE auction_subscriptions SET session_id=(SELECT f.session FROM auction_flows f JOIN agent_sessions s ON s.id=f.session
 WHERE f.owner=auction_subscriptions.owner AND s.user_id=f.owner AND s.preset_id='dragon' AND s.archived=0 ORDER BY f.day DESC LIMIT 1);
--> statement-breakpoint
UPDATE auction_subscriptions SET enabled=0 WHERE session_id IS NULL;
--> statement-breakpoint
CREATE TRIGGER pause_session_tasks_on_archive AFTER UPDATE OF archived ON agent_sessions WHEN NEW.archived=1
BEGIN
 UPDATE agent_automations SET enabled=0 WHERE session_id=NEW.id;
 UPDATE auction_subscriptions SET enabled=0 WHERE session_id=NEW.id;
 UPDATE auction_flows SET stage='cancelled' WHERE session=NEW.id AND stage IN ('prepare','preparing','waiting','analysis','delivery');
END;
--> statement-breakpoint
CREATE TRIGGER pause_session_tasks_on_delete BEFORE DELETE ON agent_sessions
BEGIN
 UPDATE agent_automations SET enabled=0 WHERE session_id=OLD.id;
 UPDATE agent_automations SET last_session_id=NULL WHERE last_session_id=OLD.id;
 UPDATE auction_subscriptions SET enabled=0 WHERE session_id=OLD.id;
 UPDATE auction_flows SET stage='cancelled' WHERE session=OLD.id AND stage='prepare';
END;
--> statement-breakpoint
ALTER TABLE agent_compactions ADD COLUMN archive TEXT;
--> statement-breakpoint
ALTER TABLE auction_flows ADD COLUMN review TEXT;
--> statement-breakpoint
CREATE TRIGGER clear_auction_review BEFORE DELETE ON agent_sessions
BEGIN
 UPDATE auction_flows SET review=NULL WHERE session=OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER cancel_rebound_flow AFTER UPDATE OF session_id ON auction_subscriptions WHEN OLD.session_id IS NOT NEW.session_id
BEGIN
 UPDATE auction_flows SET stage='cancelled' WHERE owner=OLD.owner AND session=OLD.session_id
 AND stage IN ('prepare','preparing','waiting','analysis','delivery');
END;
