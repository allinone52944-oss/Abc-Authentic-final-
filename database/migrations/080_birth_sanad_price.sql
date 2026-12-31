ALTER TABLE services ADD COLUMN IF NOT EXISTS sanad_price numeric(10,2) CHECK (sanad_price > 0);
