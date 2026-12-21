-- Preserve historical orders and prevent retired services from being reactivated.
UPDATE services SET status = 'disabled'
WHERE engine_id IN ('cell-location', 'cid-location');

ALTER TABLE services ADD CONSTRAINT services_retired_cell_location_disabled
CHECK (engine_id NOT IN ('cell-location', 'cid-location') OR status = 'disabled');
