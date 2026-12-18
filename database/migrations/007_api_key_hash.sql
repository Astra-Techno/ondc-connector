-- M12: look API keys up by hash. The plain keys are cleared by hand later: database/manual/clear_plain_api_keys.sql
ALTER TABLE api_keys ADD COLUMN key_hash CHAR(64) NULL;
ALTER TABLE api_keys ADD COLUMN key_prefix VARCHAR(12) NULL;
ALTER TABLE api_keys ADD UNIQUE KEY uq_key_hash (key_hash);
ALTER TABLE api_keys MODIFY key_value VARCHAR(255) NULL;
UPDATE api_keys SET key_hash = SHA2(key_value, 256), key_prefix = LEFT(key_value, 8) WHERE key_hash IS NULL AND key_value IS NOT NULL;
