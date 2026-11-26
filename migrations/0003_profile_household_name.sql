-- Household name, and the user's own gender and date of birth. Only adds columns: existing rows stay as they are.
ALTER TABLE tenant_household ADD COLUMN name TEXT
  CHECK (name = trim(name) AND length(name) BETWEEN 1 AND 40);

ALTER TABLE tenant_user ADD COLUMN gender TEXT
  CHECK (gender IN ('male', 'female', 'prefer_not_to_say'));
-- date() turns an impossible day (2026-02-30) into another one, or NULL, so only real dates match.
ALTER TABLE tenant_user ADD COLUMN date_of_birth TEXT
  CHECK (date_of_birth IS NULL OR date(date_of_birth) IS date_of_birth);
ALTER TABLE tenant_user ADD COLUMN date_of_birth_declined INTEGER NOT NULL DEFAULT 0
  CHECK (date_of_birth_declined IN (0, 1) AND (date_of_birth_declined = 0 OR date_of_birth IS NULL));
