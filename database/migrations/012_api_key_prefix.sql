-- 007 stored 8 characters, the fixed "ck_live_", as prefix, and keys made after it without a hash would stop working.
UPDATE api_keys SET key_hash = SHA2(key_value, 256), key_prefix = LEFT(key_value, 12) WHERE key_value IS NOT NULL;
-- For the job that retries tenant webhooks every minute
ALTER TABLE webhook_logs ADD INDEX idx_webhook_due (status, created_at);
