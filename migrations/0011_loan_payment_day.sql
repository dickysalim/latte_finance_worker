-- The day of the month a loan is paid. Kept on its own, because the first payment date can fall in a month too short for it.
-- NULL on a loan made before this: its day is then the day of start_date.
ALTER TABLE app_loan ADD COLUMN payment_day INTEGER CHECK (payment_day IS NULL OR payment_day BETWEEN 1 AND 31);
