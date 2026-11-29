ALTER TABLE services
  ADD COLUMN manual_birth_gender text CHECK (manual_birth_gender IN ('male', 'female')),
  ADD COLUMN manual_birth_rates jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(manual_birth_rates) = 'object');

UPDATE services SET manual_birth_gender = CASE
  WHEN name_bn = 'নতুন জন্মনিবন্ধন (ছেলে)' THEN 'male'
  ELSE 'female'
END
WHERE type = 'manual' AND NULLIF(BTRIM(engine_id), '') IS NULL
  AND name_bn IN ('নতুন জন্মনিবন্ধন (ছেলে)', 'নতুন জন্মনিবন্ধন অর্ডার (মেয়ে)');

CREATE UNIQUE INDEX services_manual_birth_gender_idx
  ON services (manual_birth_gender) WHERE manual_birth_gender IS NOT NULL;
