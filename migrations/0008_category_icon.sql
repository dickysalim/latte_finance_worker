-- Each category has its own icon. Its circle takes the colour of its group, so no colour is stored here.
ALTER TABLE app_transaction_category ADD COLUMN icon TEXT NOT NULL DEFAULT '🏷️'
  CHECK (icon <> '' AND length(icon) <= 16);
