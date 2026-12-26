-- Preserve any existing admin settings on repeat installation.
INSERT INTO services (name, name_bn, type, price, serial, engine_id, status, show_on_dashboard)
SELECT 'ABC Engine', 'ABC Engine', 'automated', 0, 22, 'abc-engine', 'active', TRUE
WHERE NOT EXISTS (SELECT 1 FROM services WHERE engine_id = 'abc-engine');
