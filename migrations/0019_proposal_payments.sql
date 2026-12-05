-- Solms can also propose paying a recurring item, a loan term and a credit card bill.
-- SQLite cannot widen a CHECK, so the table is rebuilt.
CREATE TABLE agent_proposal_new (
  id TEXT PRIMARY KEY CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  household_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  -- The reply of Solms that shows it.
  message_id INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('transaction', 'transfer', 'receipt', 'recurring', 'loan', 'cc_bill')),
  -- What gets saved, and what the card shows (names instead of ids).
  payload TEXT NOT NULL CHECK (json_valid(payload)),
  card TEXT NOT NULL CHECK (json_valid(card)),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirmed', 'revised', 'cancelled')),
  decided_at INTEGER CHECK ((status = 'pending') = (decided_at IS NULL)),
  FOREIGN KEY (household_id, user_id) REFERENCES tenant_household_member (household_id, user_id)
) STRICT;

INSERT INTO agent_proposal_new (rowid, id, created_at, household_id, user_id, message_id, kind, payload, card, status, decided_at)
SELECT rowid, id, created_at, household_id, user_id, message_id, kind, payload, card, status, decided_at FROM agent_proposal;

DROP TABLE agent_proposal;
ALTER TABLE agent_proposal_new RENAME TO agent_proposal;

CREATE INDEX agent_proposal_user_idx ON agent_proposal (household_id, user_id, message_id);

-- Decided once: this also stops a second Confirm from saving the money twice.
CREATE TRIGGER agent_proposal_decided_once
BEFORE UPDATE OF status ON agent_proposal
WHEN OLD.status <> 'pending'
BEGIN
  SELECT RAISE(ABORT, 'already decided');
END;
