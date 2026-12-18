-- One row per status change: who moved the order, from what, to what.
CREATE TABLE IF NOT EXISTS ondc_order_events (
  id INT NOT NULL AUTO_INCREMENT,
  ondc_order_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NOT NULL,
  from_status VARCHAR(50) NOT NULL,
  to_status VARCHAR(50) NOT NULL,
  source VARCHAR(20) NOT NULL COMMENT 'ondc, cottkart, admin, test',
  detail VARCHAR(500) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_order (ondc_order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
