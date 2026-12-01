-- A money record Solms proposes. Nothing is saved until the person presses Confirm.
CREATE TABLE agent_proposal (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  household_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  -- The reply of Solms that shows it.
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transaction', 'transfer', 'receipt')),
  -- What gets saved, and what the card shows (names instead of ids).
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  card TEXT NOT NULL CHECK (json_valid(card)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'revised', 'cancelled')),
  decided_at INTEGER CHECK ((status = 'pending') = (decided_at IS NULL)),
  FOREIGN KEY (household_id, user_id) REFERENCES tenant_household_member (household_id, user_id)
) STRICT;
CREATE INDEX agent_proposal_user_idx ON agent_proposal (household_id, user_id, message_id);

-- Decided once: this also stops a second Confirm from saving the money twice.
CREATE TRIGGER agent_proposal_decided_once
BEFORE UPDATE OF status ON agent_proposal
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'already decided');
END;
