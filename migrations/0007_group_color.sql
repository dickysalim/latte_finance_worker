-- Each group icon sits on a circle whose colour the user picks. The allowed colours are in src/lib/groupColors.ts.
ALTER TABLE app_transaction_group ADD COLUMN color TEXT NOT NULL DEFAULT '#E9ECEF'
  CHECK (length(color) = 7 AND substr(color, 1, 1) = '#');
