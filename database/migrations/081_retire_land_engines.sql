-- Keep all historical orders, wallet entries and delivered files.
UPDATE services SET status = 'disabled'
WHERE engine_id IN ('land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map') AND status <> 'disabled';

UPDATE service_categories AS c SET status = 'disabled'
WHERE EXISTS (SELECT 1 FROM services s WHERE s.category_id = c.id AND s.engine_id IN ('land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map'))
AND NOT EXISTS (SELECT 1 FROM services s WHERE s.category_id = c.id
                AND COALESCE(s.engine_id, '') NOT IN ('land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map'));

ALTER TABLE services ADD CONSTRAINT services_retired_land_disabled
CHECK (engine_id NOT IN ('land-search', 'land-scan', 'land-verify', 'land-mouza-value', 'land-khatian', 'land-mouza-map') OR status = 'disabled');
