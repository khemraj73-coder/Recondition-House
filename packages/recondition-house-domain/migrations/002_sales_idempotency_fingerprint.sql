-- Add a durable request fingerprint so an idempotency key cannot be replayed
-- with a different sale payload.
BEGIN;
ALTER TABLE sales ADD COLUMN idempotency_fingerprint text;
UPDATE sales
   SET idempotency_fingerprint = 'legacy:' || id::text
 WHERE idempotency_fingerprint IS NULL;
ALTER TABLE sales ALTER COLUMN idempotency_fingerprint SET NOT NULL;
COMMIT;
