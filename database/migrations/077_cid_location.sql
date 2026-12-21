INSERT INTO services (name, name_bn, type, price, serial, fields_required, rules_text, engine_id, status, category_id)
SELECT 'CID Location Search', 'CID লোকেশন সার্চ', 'automated', 0, 23,
       '[]'::jsonb, 'সেল টাওয়ারের পরিচিতি দিয়ে আনুমানিক বিস্তারিত ঠিকানা অনুসন্ধান। বৈধ ফলাফল পাওয়া গেলে চার্জ কাটবে।',
       'cid-location', 'disabled', (SELECT category_id FROM services WHERE engine_id = 'cell-location' LIMIT 1)
WHERE NOT EXISTS (SELECT 1 FROM services WHERE engine_id = 'cid-location');
