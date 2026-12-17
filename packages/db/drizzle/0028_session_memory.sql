ALTER TABLE agent_memories ADD COLUMN session_id TEXT REFERENCES agent_sessions(id) ON DELETE CASCADE;
--> statement-breakpoint
DROP INDEX IF EXISTS agent_memory_owner_note;
--> statement-breakpoint
CREATE UNIQUE INDEX agent_memory_session_note ON agent_memories(session_id,user_id,note);
