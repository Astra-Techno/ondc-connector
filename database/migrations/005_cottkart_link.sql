-- Talking to CottKart: M3 webhook inbox, M4 outbox, M11 per-tenant settings, and order fields for the live flow.
CREATE TABLE IF NOT EXISTS cottkart_events (
  id BIGINT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  event_id VARCHAR(100) NOT NULL,
  event VARCHAR(60) NOT NULL,
  entity_type VARCHAR(30) NULL,
  entity_id VARCHAR(255) NULL,
  entity_updated_at DATETIME(3) NULL,
  payload JSON NOT NULL,
  status ENUM('received','processing','done','failed','dead','skipped_stale') NOT NULL DEFAULT 'received',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NULL,
  last_error TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  processed_at DATETIME NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_event (tenant_id, event_id),
  KEY idx_event_due (status, next_attempt_at),
  KEY idx_event_entity (tenant_id, entity_type, entity_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS cottkart_outbox (
  id BIGINT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  kind ENUM('release','cancel','return','complaint','complaint_message','settlement') NOT NULL,
  ondc_ref VARCHAR(255) NOT NULL COMMENT 'ONDC order, return or issue id',
  dedupe_key VARCHAR(255) NOT NULL COMMENT 'the same job is never queued twice',
  params JSON NULL,
  payload JSON NULL,
  status ENUM('pending','processing','done','dead') NOT NULL DEFAULT 'pending',
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_error TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_outbox (tenant_id, kind, dedupe_key),
  KEY idx_outbox_due (status, next_attempt_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE tenant_ondc_config ADD COLUMN cottkart_base_url VARCHAR(500) NULL;
ALTER TABLE tenant_ondc_config ADD COLUMN cottkart_api_key_enc TEXT NULL;
ALTER TABLE tenant_ondc_config ADD COLUMN cottkart_webhook_secret_enc TEXT NULL COMMENT 'signs calls and webhooks, both ways';
ALTER TABLE tenant_ondc_config ADD COLUMN settlement_bank_json_enc TEXT NULL;
ALTER TABLE tenant_ondc_config ADD COLUMN finder_fee_default DECIMAL(5,2) NOT NULL DEFAULT 3.00;
ALTER TABLE tenant_ondc_config ADD COLUMN finder_fee_max DECIMAL(5,2) NOT NULL DEFAULT 3.00 COMMENT 'a higher fee is refused with 41001';

ALTER TABLE ondc_orders ADD COLUMN confirm_state ENUM('validating','awaiting_ack','accepted','failed') NULL COMMENT 'live orders only';
ALTER TABLE ondc_orders ADD COLUMN quote_id VARCHAR(100) NULL;
ALTER TABLE ondc_orders ADD COLUMN hold_expires_at DATETIME NULL;
ALTER TABLE ondc_orders ADD COLUMN cancel_reason_code VARCHAR(10) NULL;
ALTER TABLE ondc_orders ADD COLUMN cancelled_by VARCHAR(255) NULL;
ALTER TABLE ondc_orders ADD COLUMN last_push_error TEXT NULL;
ALTER TABLE ondc_orders ADD COLUMN cottkart_synced_at DATETIME NULL;
ALTER TABLE ondc_orders ADD COLUMN awb VARCHAR(150) NULL;
ALTER TABLE ondc_orders ADD COLUMN tracking_url VARCHAR(500) NULL;
ALTER TABLE ondc_orders ADD COLUMN invoice_url VARCHAR(500) NULL;
