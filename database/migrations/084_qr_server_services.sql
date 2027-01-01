-- migrate.js runs this once in a transaction. Keep the original id for old orders.
DO $$
DECLARE
  original services%ROWTYPE;
  second_id uuid;
  config jsonb;
BEGIN
  SELECT * INTO original FROM services WHERE engine_id='qr-photo-verify'
    ORDER BY (status='active') DESC, created_at, id LIMIT 1 FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM services WHERE engine_id='qr-photo-verify-2') THEN
    RETURN;
  END IF;
  SELECT value INTO config FROM settings WHERE key='qr_verify';
  IF jsonb_typeof(config)='string' THEN config := (config #>> '{}')::jsonb; END IF;
  INSERT INTO services (name,name_bn,category_id,type,price,serial,documents_required,
    fields_required,schedule,rules_text,engine_id,status,show_on_dashboard,featured)
  VALUES ('QR Photo Verification - Server 2','QR + ছবি যাচাই — সার্ভার ২',original.category_id,
    'automated',COALESCE((config->>'bdx_price')::numeric,original.price),original.serial+1,
    original.documents_required,original.fields_required,original.schedule,original.rules_text,
    'qr-photo-verify-2',CASE WHEN config->>'bdx_enabled'='false' THEN 'disabled' ELSE original.status END,
    original.show_on_dashboard,original.featured)
  RETURNING id INTO second_id;

  INSERT INTO user_services (user_id,service_id,custom_price,access_enabled)
    SELECT user_id,second_id,custom_price,access_enabled FROM user_services WHERE service_id=original.id;
  UPDATE services SET name='QR Photo Verification - Server 1',name_bn='QR + ছবি যাচাই — সার্ভার ১',
    price=COALESCE((config->>'primary_price')::numeric,original.price),updated_at=now()
    WHERE id=original.id;
END $$;
