-- When the stored stock was true in CottKart. Separate from external_updated_at: a stock event must not make
-- a slightly older product edit look stale, and an older stock event must not undo a newer one.
ALTER TABLE products ADD COLUMN stock_updated_at DATETIME NULL;
ALTER TABLE product_variants ADD COLUMN stock_updated_at DATETIME NULL;
