-- Reminders Solms brings up when their day comes: for the person who asked, for one member, or for
-- everyone in the household (for_user NULL). One stays open until someone it is for closes it.
CREATE TABLE agent_reminder (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  household_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  for_user TEXT,
  remind_on TEXT NOT NULL CHECK (date(remind_on) IS remind_on),
  note TEXT NOT NULL CHECK (note <> '' AND note = trim(note) AND length(note) <= 300),
  closed_by TEXT,
  closed_at INTEGER CHECK (closed_at IS NULL OR closed_at > 0),
  CHECK ((closed_by IS NULL) = (closed_at IS NULL)),
  FOREIGN KEY (household_id, created_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, for_user) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, closed_by) REFERENCES tenant_household_member (household_id, user_id)
) STRICT;
CREATE INDEX agent_reminder_open_idx ON agent_reminder (household_id, remind_on) WHERE closed_at IS NULL;

CREATE TRIGGER agent_reminder_household_fixed
BEFORE UPDATE OF household_id ON agent_reminder
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER agent_reminder_stays_closed
BEFORE UPDATE OF closed_at ON agent_reminder
WHEN OLD.closed_at IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'a closed reminder stays closed');
END;
