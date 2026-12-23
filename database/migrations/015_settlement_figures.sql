-- P2-3: figures that had no place. A reconciliation has no CottKart figure until CottKart has answered.
ALTER TABLE settlement_reconciliation MODIFY COLUMN expected_amount DECIMAL(10,2) NULL COMMENT 'from CottKart (B9); NULL = not answered yet';
ALTER TABLE settlement_reconciliation ADD COLUMN finder_fee DECIMAL(10,2) NULL COMMENT 'this and the next three: as the buyer app stated them';
ALTER TABLE settlement_reconciliation ADD COLUMN withholding DECIMAL(10,2) NULL;
ALTER TABLE settlement_reconciliation ADD COLUMN tds DECIMAL(10,2) NULL;
ALTER TABLE settlement_reconciliation ADD COLUMN tcs DECIMAL(10,2) NULL;

ALTER TABLE settlements ADD COLUMN refund_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00 COMMENT 'already taken off amount';
ALTER TABLE settlements ADD COLUMN adjustment_amount DECIMAL(10,2) NOT NULL DEFAULT 0.00 COMMENT 'change to net_amount from refunds after the payout';
ALTER TABLE settlements ADD COLUMN paid_amount DECIMAL(10,2) NULL COMMENT 'what CottKart paid the vendor (settlement.paid)';
