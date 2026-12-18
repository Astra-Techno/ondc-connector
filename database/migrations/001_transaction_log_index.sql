-- Order screens and the order timeline look rows up by transaction_id.
ALTER TABLE ondc_transactions ADD INDEX idx_txn_transaction_id (transaction_id);
