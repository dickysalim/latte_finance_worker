-- Cash lent to someone or borrowed from someone, and the two transaction types that move it.
-- amount is the whole debt; paid_offset is what was paid back before the app tracked it; closed_date is set when written off.
-- Paid back and remaining are calculated from the transactions.
CREATE TABLE app_lend_borrow (
  id TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) ||
    substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  created_by TEXT NOT NULL,
  household_id TEXT NOT NULL REFERENCES tenant_household (id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  updated_by TEXT NOT NULL,
  direction TEXT NOT NULL CHECK (direction IN ('lend', 'borrow')),
  name TEXT NOT NULL CHECK (name <> '' AND name = trim(name)) CHECK (length(name) <= 100),
  person_name TEXT NOT NULL CHECK (person_name <> '' AND person_name = trim(person_name)) CHECK (length(person_name) <= 100),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  amount REAL NOT NULL CHECK (amount = round(amount, 2)) CHECK (amount > 0),
  "date" TEXT NOT NULL CHECK ("date" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date("date") IS "date"),
  due_date TEXT CHECK (due_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(due_date) IS due_date),
  paid_offset REAL NOT NULL DEFAULT 0 CHECK (paid_offset = round(paid_offset, 2)) CHECK (paid_offset >= 0 AND paid_offset <= amount),
  account_id TEXT NOT NULL,
  closed_date TEXT CHECK (closed_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(closed_date) IS closed_date),
  UNIQUE (household_id, id),
  CHECK (due_date IS NULL OR due_date >= "date"),
  FOREIGN KEY (household_id, created_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, updated_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, account_id) REFERENCES app_financial_account (household_id, id)
) STRICT;

CREATE INDEX app_lend_borrow_idx ON app_lend_borrow (household_id) WHERE is_active = 1;

CREATE TRIGGER app_lend_borrow_created_by_current
BEFORE INSERT ON app_lend_borrow
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.created_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'created_by must currently be in this household');
END;

CREATE TRIGGER app_lend_borrow_updated_by_current
BEFORE UPDATE ON app_lend_borrow
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.updated_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'updated_by must currently be in this household');
END;

CREATE TRIGGER app_lend_borrow_household_fixed
BEFORE UPDATE OF household_id ON app_lend_borrow
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER app_lend_borrow_no_restore
BEFORE UPDATE OF is_active ON app_lend_borrow
WHEN OLD.is_active = 0 AND NEW.is_active = 1
BEGIN
  SELECT RAISE(ABORT, 'is_active never goes back to 1');
END;

CREATE TRIGGER app_lend_borrow_direction_fixed
BEFORE UPDATE OF direction ON app_lend_borrow
WHEN NEW.direction IS NOT OLD.direction
BEGIN
  SELECT RAISE(ABORT, 'direction never changes');
END;

-- app_transaction is rebuilt because SQLite cannot change a CHECK. Rows are copied before the triggers exist again.
CREATE TABLE app_transaction_new (
  id TEXT NOT NULL PRIMARY KEY DEFAULT (lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
    substr(lower(hex(randomblob(2))), 2) || '-' || substr('89ab', abs(random()) % 4 + 1, 1) ||
    substr(lower(hex(randomblob(2))), 2) || '-' || lower(hex(randomblob(6)))) CHECK (length(id) = 36),
  created_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (created_at > 0),
  created_by TEXT NOT NULL,
  household_id TEXT NOT NULL REFERENCES tenant_household (id),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  updated_by TEXT NOT NULL,
  "date" TEXT NOT NULL CHECK ("date" GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date("date") IS "date"),
  name TEXT NOT NULL
    CHECK (name <> '' AND name = trim(name))
    CHECK (length(name) <= 100),
  description TEXT NOT NULL DEFAULT '' CHECK (length(description) <= 500),
  amount REAL CHECK (amount = round(amount, 2)) NOT NULL CHECK (amount > 0),
  category_id TEXT,
  account_id TEXT NOT NULL,
  created_via_solms INTEGER NOT NULL DEFAULT 0 CHECK (created_via_solms IN (0, 1)),
  installment_term INTEGER NOT NULL DEFAULT 0
    CHECK (installment_term >= 0)
    CHECK (installment_term = 0 OR transaction_type = 'expense'),
  transaction_type TEXT NOT NULL
    CHECK (transaction_type IN ('initial', 'expense', 'income', 'transfer_in', 'transfer_out', 'adjust_up', 'adjust_down', 'debt_in', 'debt_out')),
  transfer_id TEXT NOT NULL DEFAULT '-'
    CHECK ((transaction_type IN ('transfer_in', 'transfer_out') AND transfer_id <> '-' AND transfer_id <> '')
        OR (transaction_type NOT IN ('transfer_in', 'transfer_out') AND transfer_id = '-')),
  ref_type TEXT NOT NULL DEFAULT 'no_ref' CHECK (ref_type IN ('no_ref', 'loan', 'recurring', 'cc_bill', 'receipt', 'lend_borrow')),
  ref_id TEXT NOT NULL DEFAULT '-',
  flagged INTEGER NOT NULL DEFAULT 0 CHECK (flagged IN (0, 1)),
  exclude_from_pnl INTEGER NOT NULL DEFAULT 0
    CHECK (exclude_from_pnl IN (0, 1))
    CHECK (transaction_type NOT IN ('initial', 'debt_in', 'debt_out') OR exclude_from_pnl = 1),
  UNIQUE (household_id, id),
  FOREIGN KEY (household_id, created_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, updated_by) REFERENCES tenant_household_member (household_id, user_id),
  FOREIGN KEY (household_id, category_id) REFERENCES app_transaction_category (household_id, id),
  FOREIGN KEY (household_id, account_id) REFERENCES app_financial_account (household_id, id),
  CHECK (transaction_type NOT IN ('expense', 'income') OR category_id IS NOT NULL),
  CHECK (category_id IS NULL OR transaction_type IN ('expense', 'income', 'adjust_up', 'adjust_down')),
  CHECK (ref_type <> 'cc_bill' OR transaction_type IN ('transfer_in', 'transfer_out')),
  CHECK (ref_type NOT IN ('loan', 'receipt') OR transaction_type = 'expense'),
  CHECK (ref_type <> 'recurring' OR transaction_type IN ('expense', 'income')),
  CHECK ((ref_type = 'no_ref' AND ref_id = '-') OR (ref_type <> 'no_ref' AND ref_id <> '-' AND ref_id <> '')),
  CHECK ((ref_type = 'lend_borrow') = (transaction_type IN ('debt_in', 'debt_out')))
) STRICT;
INSERT INTO app_transaction_new SELECT * FROM app_transaction;
DROP TABLE app_transaction;
ALTER TABLE app_transaction_new RENAME TO app_transaction;

CREATE UNIQUE INDEX app_transaction_transfer_uq ON app_transaction (household_id, transfer_id, transaction_type) WHERE transfer_id <> '-';
CREATE INDEX app_transaction_date_idx ON app_transaction (household_id, "date") WHERE is_active = 1;
CREATE INDEX app_transaction_category_idx ON app_transaction (household_id, category_id) WHERE is_active = 1;
CREATE INDEX app_transaction_account_idx ON app_transaction (household_id, account_id) WHERE is_active = 1;
CREATE INDEX app_transaction_ref_idx ON app_transaction (household_id, ref_type, ref_id) WHERE ref_type <> 'no_ref';

CREATE TRIGGER app_transaction_created_by_current
BEFORE INSERT ON app_transaction
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.created_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'created_by must currently be in this household');
END;

CREATE TRIGGER app_transaction_updated_by_current
BEFORE UPDATE ON app_transaction
WHEN (SELECT household_id FROM tenant_user WHERE id = NEW.updated_by) IS NOT NEW.household_id
BEGIN
  SELECT RAISE(ABORT, 'updated_by must currently be in this household');
END;

CREATE TRIGGER app_transaction_household_fixed
BEFORE UPDATE OF household_id ON app_transaction
WHEN NEW.household_id IS NOT OLD.household_id
BEGIN
  SELECT RAISE(ABORT, 'household_id never changes');
END;

CREATE TRIGGER app_transaction_no_restore
BEFORE UPDATE OF is_active ON app_transaction
WHEN OLD.is_active = 0 AND NEW.is_active = 1
BEGIN
  SELECT RAISE(ABORT, 'is_active never goes back to 1');
END;

CREATE TRIGGER app_transaction_transaction_type_fixed
BEFORE UPDATE OF transaction_type ON app_transaction
WHEN NEW.transaction_type IS NOT OLD.transaction_type
BEGIN
  SELECT RAISE(ABORT, 'transaction_type never changes');
END;

CREATE TRIGGER app_transaction_category_type_ins
BEFORE INSERT ON app_transaction
WHEN NEW.category_id IS NOT NULL AND (SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id WHERE c.household_id = NEW.household_id AND c.id = NEW.category_id) IS NOT CASE NEW.transaction_type WHEN 'adjust_up' THEN 'income' WHEN 'adjust_down' THEN 'expense' ELSE NEW.transaction_type END
BEGIN
  SELECT RAISE(ABORT, 'category group type must equal transaction_type');
END;

CREATE TRIGGER app_transaction_category_type_upd
BEFORE UPDATE OF category_id ON app_transaction
WHEN NEW.category_id IS NOT NULL AND (SELECT g.type FROM app_transaction_category c JOIN app_transaction_group g ON g.household_id = c.household_id AND g.id = c.group_id WHERE c.household_id = NEW.household_id AND c.id = NEW.category_id) IS NOT CASE NEW.transaction_type WHEN 'adjust_up' THEN 'income' WHEN 'adjust_down' THEN 'expense' ELSE NEW.transaction_type END
BEGIN
  SELECT RAISE(ABORT, 'category group type must equal transaction_type');
END;

CREATE TRIGGER app_transaction_account_active
BEFORE INSERT ON app_transaction
WHEN (SELECT is_active FROM app_financial_account WHERE household_id = NEW.household_id AND id = NEW.account_id) IS NOT 1
BEGIN
  SELECT RAISE(ABORT, 'account must be active');
END;

CREATE TRIGGER app_transaction_ref_exists_insert
BEFORE INSERT ON app_transaction
WHEN (NEW.ref_type = 'loan' AND NOT EXISTS (SELECT 1 FROM app_loan WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'recurring' AND NOT EXISTS (SELECT 1 FROM app_recurring_transaction WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'cc_bill' AND NOT EXISTS (SELECT 1 FROM app_credit_card_bill WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'lend_borrow' AND NOT EXISTS (SELECT 1 FROM app_lend_borrow WHERE household_id = NEW.household_id AND id = NEW.ref_id))
BEGIN
  SELECT RAISE(ABORT, 'referenced loan / recurring / cc_bill / lend_borrow row must exist in this household');
END;

CREATE TRIGGER app_transaction_ref_exists_update
BEFORE UPDATE OF ref_type, ref_id ON app_transaction
WHEN (NEW.ref_type = 'loan' AND NOT EXISTS (SELECT 1 FROM app_loan WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'recurring' AND NOT EXISTS (SELECT 1 FROM app_recurring_transaction WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'cc_bill' AND NOT EXISTS (SELECT 1 FROM app_credit_card_bill WHERE household_id = NEW.household_id AND id = NEW.ref_id))
  OR (NEW.ref_type = 'lend_borrow' AND NOT EXISTS (SELECT 1 FROM app_lend_borrow WHERE household_id = NEW.household_id AND id = NEW.ref_id))
BEGIN
  SELECT RAISE(ABORT, 'referenced loan / recurring / cc_bill / lend_borrow row must exist in this household');
END;

CREATE TRIGGER app_transaction_transfer_soft_delete
AFTER UPDATE OF is_active ON app_transaction
WHEN OLD.is_active = 1 AND NEW.is_active = 0 AND NEW.transfer_id <> '-'
BEGIN
  UPDATE app_transaction
     SET is_active = 0, updated_at = NEW.updated_at, updated_by = NEW.updated_by
   WHERE household_id = NEW.household_id AND transfer_id = NEW.transfer_id AND id <> NEW.id AND is_active = 1;
END;
