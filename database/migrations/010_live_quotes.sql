-- What was last quoted at /select and /init (live orders). /init must notice a changed price, and
-- /confirm must match the on_init: same items, total, finder fee, and CottKart's quote_id.
CREATE TABLE IF NOT EXISTS ondc_quotes (
  tenant_id INT NOT NULL,
  bap_id VARCHAR(255) NOT NULL,
  transaction_id VARCHAR(255) NOT NULL,
  provider_id VARCHAR(100) NOT NULL,
  stage ENUM('select','init') NOT NULL,
  quote_id VARCHAR(100) NULL COMMENT 'from CottKart',
  quote JSON NOT NULL,
  terms JSON NULL COMMENT 'init only: agreed payment terms and delivery minutes',
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (tenant_id, bap_id, transaction_id, provider_id, stage),
  KEY idx_quote_age (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
