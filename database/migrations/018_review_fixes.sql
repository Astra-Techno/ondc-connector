-- skipped: a message that waited for its invoice while the order was cancelled or sent back
ALTER TABLE ondc_order_events MODIFY COLUMN callback ENUM('pending','sent','nacked','failed','skipped') NULL COMMENT 'NULL = no callback owed';
ALTER TABLE catalog_subscriptions ADD COLUMN refused_since DATETIME NULL COMMENT 'the buyer app answers NACK since then; off after a day';
ALTER TABLE ondc_refunds ADD COLUMN about VARCHAR(100) NULL COMMENT 'the return or complaint it is for, when CottKart says so';
