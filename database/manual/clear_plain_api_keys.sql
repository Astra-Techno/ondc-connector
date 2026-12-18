-- Run by hand, after a backup, when logging in with API keys works on the new version.
-- After this the old code can no longer check API keys.
UPDATE api_keys SET key_value = NULL WHERE key_hash IS NOT NULL;
