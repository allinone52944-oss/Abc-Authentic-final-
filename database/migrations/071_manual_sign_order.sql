ALTER TABLE services ADD COLUMN manual_order_kind text;

UPDATE services SET manual_order_kind = 'nid_sign_copy'
WHERE type = 'manual'
  AND NULLIF(BTRIM(engine_id), '') IS NULL
  AND (name_bn = 'নাম-ঠিকানা দিয়ে সাইন কপি' OR name = 'নাম-ঠিকানা দিয়ে সাইন কপি');
