UPDATE services SET manual_order_kind = 'nid_card'
WHERE type = 'manual'
  AND NULLIF(BTRIM(engine_id), '') IS NULL
  AND name_bn = 'এনআইডি কার্ড অর্ডার';
