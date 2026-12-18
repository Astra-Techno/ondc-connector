-- After the order: M9 complaint sessions, M10 reconciliation, M15 returns, M16 ratings, M17 settlements, refunds.
ALTER TABLE issue_grievances ADD COLUMN cottkart_complaint_id VARCHAR(100) NULL;
ALTER TABLE issue_grievances ADD COLUMN igm_version VARCHAR(10) NULL;
ALTER TABLE issue_grievances ADD COLUMN session JSON NULL COMMENT 'igm2Workflow state, so it survives a restart';
ALTER TABLE issue_grievances ADD COLUMN expected_response_by DATETIME NULL;
ALTER TABLE issue_grievances ADD COLUMN expected_resolution_by DATETIME NULL;
ALTER TABLE issue_grievances ADD COLUMN resolution_action VARCHAR(50) NULL;
ALTER TABLE issue_grievances ADD COLUMN refund_amount DECIMAL(10,2) NULL;

ALTER TABLE settlement_reconciliation ADD COLUMN recon_id VARCHAR(255) NULL;
ALTER TABLE settlement_reconciliation ADD COLUMN accord TINYINT(1) NULL;
ALTER TABLE settlement_reconciliation ADD COLUMN source ENUM('recon','on_recon','webhook') NULL;
ALTER TABLE settlement_reconciliation ADD UNIQUE KEY uq_recon (tenant_id, ondc_order_id, recon_id, source);

CREATE TABLE IF NOT EXISTS ondc_returns (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  ondc_order_id VARCHAR(255) NOT NULL,
  ondc_return_id VARCHAR(255) NOT NULL,
  cottkart_return_id VARCHAR(100) NULL,
  item_id VARCHAR(200) NOT NULL,
  qty INT NOT NULL,
  reason_code VARCHAR(10) NULL,
  status VARCHAR(40) NOT NULL DEFAULT 'return_initiated',
  fulfillment JSON NOT NULL COMMENT 'the return fulfillment as the buyer app sent it',
  refund_amount DECIMAL(10,2) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_return (ondc_order_id, ondc_return_id),
  KEY idx_return_cottkart (tenant_id, cottkart_return_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ondc_refunds (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  ondc_order_id VARCHAR(255) NOT NULL,
  event_id VARCHAR(100) NOT NULL,
  amount DECIMAL(10,2) NOT NULL,
  utr VARCHAR(100) NULL,
  reason VARCHAR(255) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_refund (tenant_id, event_id),
  KEY idx_refund_order (ondc_order_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS ondc_ratings (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  bap_id VARCHAR(255) NULL,
  transaction_id VARCHAR(255) NULL,
  rating_category VARCHAR(50) NULL,
  rated_id VARCHAR(255) NULL,
  value DECIMAL(4,2) NULL,
  raw_payload JSON NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  KEY idx_rating (tenant_id, rating_category, rated_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE settlements ADD UNIQUE KEY uq_settlement_order (tenant_id, ondc_order_id);
