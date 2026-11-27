-- A recurring bill or income may have a last day. NULL means it has none.
ALTER TABLE app_recurring_transaction ADD COLUMN end_date TEXT
  CHECK (end_date IS NULL OR (end_date GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]' AND date(end_date) IS end_date))
  CHECK (end_date IS NULL OR end_date >= start_date);
