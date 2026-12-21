INSERT INTO services (name, name_bn, type, price, serial, fields_required, rules_text, engine_id, status)
SELECT 'Cell Location', 'সেল টাওয়ার লোকেশন', 'automated', 0, 22,
       '[]'::jsonb,
       'সেল টাওয়ারের পরিচিতি দিয়ে আনুমানিক অবস্থান ও accuracy দেখুন। বৈধ ফলাফল পাওয়া গেলে চার্জ কাটবে।',
       'cell-location', 'disabled'
WHERE NOT EXISTS (SELECT 1 FROM services WHERE engine_id = 'cell-location');
