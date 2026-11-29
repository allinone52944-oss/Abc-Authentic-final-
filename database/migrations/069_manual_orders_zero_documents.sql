ALTER TABLE services DROP CONSTRAINT IF EXISTS chk_services_manual_doc_count;
ALTER TABLE services ADD CONSTRAINT chk_services_manual_doc_count CHECK (manual_doc_count BETWEEN 0 AND 6);
COMMENT ON COLUMN services.manual_doc_count IS 'Admin document setting, 0 means no customer documents at checkout';
