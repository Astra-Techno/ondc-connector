-- Settings that are not in .env. Read once at each start (src/config/appConfig.js); an empty value counts as not set.
CREATE TABLE IF NOT EXISTS app_config (
  config_key VARCHAR(100) NOT NULL PRIMARY KEY,
  config_value TEXT NOT NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

INSERT IGNORE INTO app_config (config_key, config_value) VALUES
  ('APP_ENC_KEY', ''), ('ADMIN_TOKEN', ''), ('GRO_PHONE', ''), ('GRO_EMAIL', ''), ('ALERT_WEBHOOK_URL', ''), ('ONDC_SIGNATURE_MODE', '');
