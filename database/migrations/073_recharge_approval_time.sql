ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ;

-- Recover historical approval times only where an approval was logged.
WITH approvals AS (
  SELECT details->>'tx_id' AS tx_id, MIN(created_at) AS approved_at
  FROM activity_log
  WHERE action IN ('transaction.approve', 'sms.auto_match')
    AND details ? 'tx_id'
  GROUP BY details->>'tx_id'
)
UPDATE transactions AS t
SET approved_at = a.approved_at
FROM approvals AS a
WHERE t.id::text = a.tx_id
  AND t.type = 'recharge' AND t.status = 'approved' AND t.approved_at IS NULL;

CREATE OR REPLACE FUNCTION stamp_recharge_approval() RETURNS trigger AS $$
BEGIN
  IF NEW.type = 'recharge' AND NEW.status = 'approved' THEN
    IF TG_OP = 'INSERT' THEN
      NEW.approved_at := COALESCE(NEW.approved_at, clock_timestamp());
    ELSIF OLD.status IS DISTINCT FROM 'approved' THEN
      NEW.approved_at := clock_timestamp();
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS transactions_recharge_approval ON transactions;
CREATE TRIGGER transactions_recharge_approval
BEFORE INSERT OR UPDATE OF status ON transactions
FOR EACH ROW EXECUTE FUNCTION stamp_recharge_approval();

CREATE INDEX IF NOT EXISTS idx_transactions_recharge_approved_at
ON transactions (approved_at) WHERE type = 'recharge' AND status = 'approved';
