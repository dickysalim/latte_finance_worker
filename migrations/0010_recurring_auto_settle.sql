-- Settled by itself: money debited for a bill, or received for an income.
ALTER TABLE app_recurring_transaction RENAME COLUMN auto_debit TO auto_settle;
