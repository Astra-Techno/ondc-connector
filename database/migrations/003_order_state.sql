-- What the connector needs to pick an order up again after a restart.
-- The buyer app's full request (context, items, addresses) is already in raw_payload.
ALTER TABLE ondc_orders ADD COLUMN transaction_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL AFTER ondc_order_id;
ALTER TABLE ondc_orders ADD COLUMN bap_id VARCHAR(255) COLLATE utf8mb4_unicode_ci NULL AFTER transaction_id;
ALTER TABLE ondc_orders ADD COLUMN bap_uri VARCHAR(500) COLLATE utf8mb4_unicode_ci NULL AFTER bap_id;
ALTER TABLE ondc_orders ADD COLUMN is_test TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 = certification order, never a real sale';
ALTER TABLE ondc_orders ADD COLUMN on_confirm JSON NULL COMMENT 'the on_confirm message we sent, repeated if /confirm comes again';
ALTER TABLE ondc_orders ADD INDEX idx_orders_transaction (transaction_id);
ALTER TABLE ondc_orders ADD INDEX idx_orders_cottkart (cottkart_order_id);
ALTER TABLE ondc_orders ADD INDEX idx_orders_status (status);

-- Orders from before this column existed all came from certification runs.
UPDATE ondc_orders SET
  transaction_id = JSON_UNQUOTE(JSON_EXTRACT(raw_payload, '$.context.transaction_id')),
  bap_id = JSON_UNQUOTE(JSON_EXTRACT(raw_payload, '$.context.bap_id')),
  bap_uri = JSON_UNQUOTE(JSON_EXTRACT(raw_payload, '$.context.bap_uri')),
  is_test = IF(JSON_UNQUOTE(JSON_EXTRACT(raw_payload, '$.context.bap_id')) REGEXP '^(workbench\\.ondc\\.tech|staging-automation\\.ondc\\.org|pramaan\\.ondc\\.org(/|$))', 1, 0)
WHERE transaction_id IS NULL AND raw_payload IS NOT NULL;
