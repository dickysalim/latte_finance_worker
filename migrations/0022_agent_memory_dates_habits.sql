-- Solms' memory, second shape. Only adds: existing facts stay as they are.

-- A fact may come back every year (on_date, MM-DD, e.g. an anniversary), may stop mattering
-- after a day (expires_on, YYYY-MM-DD), and may be private: shown only to the person who taught it.
ALTER TABLE agent_long_term_memory ADD COLUMN on_date TEXT
  CHECK (on_date IS NULL OR (on_date GLOB '[0-1][0-9]-[0-3][0-9]' AND date('2000-' || on_date) IS '2000-' || on_date));
ALTER TABLE agent_long_term_memory ADD COLUMN expires_on TEXT
  CHECK (expires_on IS NULL OR date(expires_on) IS expires_on);
ALTER TABLE agent_long_term_memory ADD COLUMN is_private INTEGER NOT NULL DEFAULT 0 CHECK (is_private IN (0, 1));

-- Solms' habits with one household: slang, nicknames, inside jokes, the words they use.
-- One short text per household, rewritten whole by Solms after a chat goes quiet.
CREATE TABLE agent_household_habit (
  household_id TEXT NOT NULL PRIMARY KEY REFERENCES tenant_household (id),
  updated_at INTEGER NOT NULL DEFAULT (unixepoch()) CHECK (updated_at > 0),
  habits TEXT NOT NULL DEFAULT '' CHECK (habits = trim(habits) AND length(habits) <= 1000)
) STRICT;
