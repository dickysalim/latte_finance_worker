-- The icon a household picks for an account. NULL means the default for its type.
-- The allowed names live in the worker (src/lib/icons.ts), so a new icon needs no table rebuild.
ALTER TABLE app_financial_account ADD COLUMN icon TEXT CHECK (icon <> '' AND length(icon) <= 30);
