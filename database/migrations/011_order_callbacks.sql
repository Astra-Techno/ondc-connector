-- The callback each status change owes the buyer app. Written in the same transaction as the status,
-- so a crash between the two loses nothing (src/services/ondc/orderEvents.js sends and retries it).
ALTER TABLE ondc_order_events ADD COLUMN callback ENUM('pending','sent','nacked','failed') NULL COMMENT 'NULL = no callback owed';
ALTER TABLE ondc_order_events ADD COLUMN callback_attempts INT NOT NULL DEFAULT 0;
ALTER TABLE ondc_order_events ADD COLUMN callback_next_at DATETIME NULL;
ALTER TABLE ondc_order_events ADD COLUMN callback_error VARCHAR(500) NULL;
ALTER TABLE ondc_order_events ADD INDEX idx_order_callback (callback, callback_next_at);
