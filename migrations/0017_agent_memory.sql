-- Memory of the Solms agent (latte_finance_agent), which shares this database.

-- Short-term: one person's conversation. 'summary' is the first row of a part made by compaction.
CREATE TABLE agent_short_term_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  household_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  session_id TEXT NOT NULL CHECK (length(session_id) = 36),
  part_id TEXT NOT NULL CHECK (length(part_id) = 36),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'summary')),
  content TEXT NOT NULL DEFAULT '',
  tool_calls TEXT CHECK (tool_calls IS NULL OR (role = 'assistant' AND json_valid(tool_calls))),
  tool_call_id TEXT CHECK ((role = 'tool') = (tool_call_id IS NOT NULL)),
  FOREIGN KEY (household_id, user_id) REFERENCES tenant_household_member (household_id, user_id)
) STRICT;
CREATE INDEX agent_stm_user_idx ON agent_short_term_memory (household_id, user_id, id);
CREATE INDEX agent_stm_part_idx ON agent_short_term_memory (part_id, id);

-- Long-term: facts, preferences and rules shared by the household.
CREATE TABLE agent_long_term_memory (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  household_id TEXT NOT NULL,
  taught_by TEXT NOT NULL,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  fact TEXT NOT NULL CHECK (fact <> '' AND fact = trim(fact)) CHECK (length(fact) <= 500),
  category TEXT NOT NULL DEFAULT 'context' CHECK (category IN ('preference', 'rule', 'context')),
  FOREIGN KEY (household_id, taught_by) REFERENCES tenant_household_member (household_id, user_id)
) STRICT;
CREATE INDEX agent_ltm_household_idx ON agent_long_term_memory (household_id, category, id) WHERE is_active = 1;

CREATE TRIGGER agent_long_term_memory_household_fixed
BEFORE UPDATE OF household_id ON agent_long_term_memory
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER agent_long_term_memory_no_restore
BEFORE UPDATE OF is_active ON agent_long_term_memory
WHEN OLD.is_active = 0 AND NEW.is_active = 1
BEGIN
  SELECT RAISE(ABORT, 'is_active never goes back to 1');
END;
