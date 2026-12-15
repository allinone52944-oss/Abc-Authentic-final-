CREATE TABLE IF NOT EXISTS auto_nid_pending_reports (
    order_id UUID PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
    encrypted_record BYTEA NOT NULL
);
