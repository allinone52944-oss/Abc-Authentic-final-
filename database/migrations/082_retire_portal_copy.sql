-- Only the portal-login product. Keep the API variants, historical records and shared assets.
UPDATE services SET status = 'disabled'
WHERE engine_id = 'nid-server-copy' AND status <> 'disabled';

ALTER TABLE services ADD CONSTRAINT services_retired_portal_copy_disabled
CHECK (engine_id <> 'nid-server-copy' OR status = 'disabled');
