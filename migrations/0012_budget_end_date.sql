-- A monthly budget may have a last day. NULL means it repeats until it is given one.
-- SQLite cannot change a CHECK, so the table is made again.
PRAGMA defer_foreign_keys = true;

DROP TRIGGER app_budget_created_by_current;
DROP TRIGGER app_budget_updated_by_current;
DROP TRIGGER app_budget_household_fixed;
DROP TRIGGER app_budget_no_restore;
DROP TRIGGER app_budget_category_expense_insert;
DROP TRIGGER app_budget_group_expense_insert;
DROP TRIGGER app_budget_category_expense_update;
DROP TRIGGER app_budget_group_expense_update;

CREATE TABLE app_budget_new (
  id TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) ||
    substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  created_by TEXT NOT NULL,
  household_id TEXT NOT NULL REFERENCES tenant_household (id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  updated_by TEXT NOT NULL,
  category_id TEXT,
  group_id TEXT,
  period_type TEXT NOT NULL DEFAULT 'monthly_cycle' CHECK (period_type IN ('monthly_cycle', 'date_range')),
  start_date TEXT NOT NULL CHECK (start_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(start_date) IS start_date),
  end_date TEXT
    CHECK (end_date IS NULL OR (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(end_date) IS end_date))
    CHECK (end_date IS NULL OR end_date >= start_date),
  amount REAL CHECK (amount = round(amount, 2)) NOT NULL CHECK (amount > 0),
  paid_offset REAL CHECK (paid_offset = round(paid_offset, 2)) NOT NULL DEFAULT 0
    CHECK (paid_offset >= 0)
    CHECK (period_type <> 'monthly_cycle' OR paid_offset = 0),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, created_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, updated_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, category_id) REFERENCES app_transaction_category (household_id, id),
  FOREIGN KEY (household_id, group_id) REFERENCES app_transaction_group (household_id, id),
  CHECK ((category_id IS NULL) <> (group_id IS NULL)),
  CHECK (period_type = 'monthly_cycle' OR end_date IS NOT NULL)
) STRICT;

INSERT INTO app_budget_new SELECT * FROM app_budget;
DROP TABLE app_budget;
ALTER TABLE app_budget_new RENAME TO app_budget;

-- Only one budget with no last day per target. Budgets with one are kept apart by the app.
CREATE UNIQUE INDEX app_budget_category_uq ON app_budget (household_id, category_id) WHERE period_type = 'monthly_cycle' AND is_active = 1 AND end_date IS NULL AND category_id IS NOT NULL;
CREATE UNIQUE INDEX app_budget_group_uq ON app_budget (household_id, group_id) WHERE period_type = 'monthly_cycle' AND is_active = 1 AND end_date IS NULL AND group_id IS NOT NULL;


CREATE TRIGGER app_budget_created_by_current
BEFORE INSERT ON app_budget
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.created_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'created_by must currently be in this household');
END;

CREATE TRIGGER app_budget_updated_by_current
BEFORE UPDATE ON app_budget
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.updated_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'updated_by must currently be in this household');
END;

CREATE TRIGGER app_budget_household_fixed
BEFORE UPDATE OF household_id ON app_budget
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER app_budget_no_restore
BEFORE UPDATE OF is_active ON app_budget
WHEN OLD.is_active = 0 AND NEW.is_active = 1
BEGIN
  SELECT RAISE(ABORT, 'is_active never goes back to 1');
END;

CREATE TRIGGER app_budget_category_expense_insert
BEFORE INSERT ON app_budget
WHEN NEW.category_id IS NOT NULL AND (SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id WHERE c.household_id = NEW.household_id AND c.id = NEW.category_id) IS NOT 'expense'
BEGIN
  SELECT RAISE(ABORT, 'category must belong to an expense group');
END;

CREATE TRIGGER app_budget_group_expense_insert
BEFORE INSERT ON app_budget
WHEN NEW.group_id IS NOT NULL AND (SELECT type FROM app_transaction_group WHERE household_id = NEW.household_id AND id = NEW.group_id) IS NOT 'expense'
BEGIN
  SELECT RAISE(ABORT, 'group must belong to an expense group');
END;

CREATE TRIGGER app_budget_category_expense_update
BEFORE UPDATE OF category_id ON app_budget
WHEN NEW.category_id IS NOT NULL AND (SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id WHERE c.household_id = NEW.household_id AND c.id = NEW.category_id) IS NOT 'expense'
BEGIN
  SELECT RAISE(ABORT, 'category must belong to an expense group');
END;

CREATE TRIGGER app_budget_group_expense_update
BEFORE UPDATE OF group_id ON app_budget
WHEN NEW.group_id IS NOT NULL AND (SELECT type FROM app_transaction_group WHERE household_id = NEW.household_id AND id = NEW.group_id) IS NOT 'expense'
BEGIN
  SELECT RAISE(ABORT, 'group must belong to an expense group');
END;
