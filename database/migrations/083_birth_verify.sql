-- Initialize once from the Sanad fee. Admin can subsequently price this independently.
INSERT INTO services (name,name_bn,category_id,type,price,serial,engine_id,status,show_on_dashboard)
SELECT 'Birth registration information report','নিবন্ধন ভেরিফাই কপি',category_id,
       'automated',COALESCE(sanad_price,price),serial+1,'birth-verify',CASE WHEN COALESCE(sanad_price,price)>0 THEN status ELSE 'disabled' END,TRUE
FROM services WHERE engine_id='birth-final'
AND NOT EXISTS (SELECT 1 FROM services WHERE engine_id='birth-verify')
ORDER BY created_at LIMIT 1;
