-- The amount of a monthly budget for one cycle, where it differs from app_budget.amount.
-- adjusted = 1: set for that cycle by a member. adjusted = 0: the old amount, kept for a past cycle when the budget's amount changed.
-- cycle_month is the first day of the month the cycle starts in, so it holds when the cycle start day changes.
CREATE TABLE app_budget_adjustment_cycle (
  id TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) ||
    substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  created_by TEXT NOT NULL,
  household_id TEXT NOT NULL REFERENCES tenant_household (id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  updated_by TEXT NOT NULL,
  budget_id TEXT NOT NULL,
  cycle_month TEXT NOT NULL CHECK (cycle_month GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-01' AND date(cycle_month) IS cycle_month),
  amount REAL CHECK (amount = round(amount, 2)) NOT NULL CHECK (amount > 0),
  adjusted INTEGER NOT NULL DEFAULT 1 CHECK (adjusted IN (0, 1)),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, created_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, updated_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, budget_id) REFERENCES app_budget (household_id, id)
) STRICT;

CREATE UNIQUE INDEX app_budget_adjustment_cycle_uq ON app_budget_adjustment_cycle (household_id, budget_id, cycle_month) WHERE is_active = 1;

CREATE TRIGGER app_budget_adjustment_cycle_created_by_current
BEFORE INSERT ON app_budget_adjustment_cycle
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.created_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'created_by must currently be in this household');
END;

CREATE TRIGGER app_budget_adjustment_cycle_updated_by_current
BEFORE UPDATE ON app_budget_adjustment_cycle
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.updated_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'updated_by must currently be in this household');
END;

CREATE TRIGGER app_budget_adjustment_cycle_household_fixed
BEFORE UPDATE OF household_id ON app_budget_adjustment_cycle
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER app_budget_adjustment_cycle_no_restore
BEFORE UPDATE OF is_active ON app_budget_adjustment_cycle
WHEN OLD.is_active = 0 AND NEW.is_active = 1
BEGIN
  SELECT RAISE(ABORT, 'is_active never goes back to 1');
END;
