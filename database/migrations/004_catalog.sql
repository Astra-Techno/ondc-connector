-- Catalog data from CottKart: M5 variants, M6 products, M7 vendors, M8 categories, M16 subscriptions.
CREATE TABLE IF NOT EXISTS product_variants (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  product_id INT NOT NULL COMMENT 'products.id',
  external_variant_id VARCHAR(100) NOT NULL COMMENT 'CottKart variant id',
  sku VARCHAR(100) NULL,
  attributes JSON NULL,
  price DECIMAL(10,2) NOT NULL,
  mrp DECIMAL(10,2) NULL,
  stock INT NOT NULL DEFAULT 0,
  weight_grams INT NULL,
  images JSON NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_variant (tenant_id, external_variant_id),
  KEY idx_variant_product (product_id),
  CONSTRAINT fk_variant_product FOREIGN KEY (product_id) REFERENCES products (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE products ADD COLUMN brand VARCHAR(255) NULL;
ALTER TABLE products ADD COLUMN gst_rate DECIMAL(5,2) NULL;
ALTER TABLE products ADD COLUMN net_quantity_value DECIMAL(10,3) NULL;
ALTER TABLE products ADD COLUMN net_quantity_unit VARCHAR(20) NULL;
ALTER TABLE products ADD COLUMN is_veg TINYINT(1) NULL;
ALTER TABLE products ADD COLUMN ondc_category VARCHAR(100) NULL;
ALTER TABLE products ADD COLUMN food JSON NULL COMMENT 'manufacturer, address, origin, ingredients, nutrition, additives, allergens, shelf life';
ALTER TABLE products ADD COLUMN external_updated_at DATETIME NULL;
ALTER TABLE products ADD COLUMN validation_status ENUM('ok','excluded') NULL COMMENT 'NULL = not checked yet, never sent to live buyers';
ALTER TABLE products ADD COLUMN validation_errors JSON NULL;
ALTER TABLE products ADD COLUMN rejection_reason JSON NULL COMMENT 'last /catalog_rejection from a buyer app';
ALTER TABLE products ADD COLUMN deleted_at DATETIME NULL;
ALTER TABLE products ADD INDEX idx_products_updated (tenant_id, updated_at);

ALTER TABLE vendors ADD COLUMN latitude DECIMAL(10,7) NULL;
ALTER TABLE vendors ADD COLUMN longitude DECIMAL(10,7) NULL;
ALTER TABLE vendors ADD COLUMN address_line1 VARCHAR(255) NULL;
ALTER TABLE vendors ADD COLUMN locality VARCHAR(255) NULL;
ALTER TABLE vendors ADD COLUMN fssai_valid_to DATE NULL;
ALTER TABLE vendors ADD COLUMN fssai_doc_verified TINYINT(1) NULL;
ALTER TABLE vendors ADD COLUMN kyc_status VARCHAR(30) NULL;
ALTER TABLE vendors ADD COLUMN pan_verified TINYINT(1) NULL;
ALTER TABLE vendors ADD COLUMN bank_verified TINYINT(1) NULL;
ALTER TABLE vendors ADD COLUMN ondc_opt_in TINYINT(1) NULL;
ALTER TABLE vendors ADD COLUMN ondc_terms_accepted_at DATETIME NULL;
ALTER TABLE vendors ADD COLUMN support_name VARCHAR(255) NULL;
ALTER TABLE vendors ADD COLUMN support_phone VARCHAR(20) NULL;
ALTER TABLE vendors ADD COLUMN support_email VARCHAR(255) NULL;
ALTER TABLE vendors ADD COLUMN store_hours JSON NULL;
ALTER TABLE vendors ADD COLUMN holidays JSON NULL;
ALTER TABLE vendors ADD COLUMN serviceability JSON NULL;
ALTER TABLE vendors ADD COLUMN prep_time_minutes INT NULL;
ALTER TABLE vendors ADD COLUMN external_updated_at DATETIME NULL;
ALTER TABLE vendors ADD COLUMN validation_status ENUM('ok','excluded') NULL;
ALTER TABLE vendors ADD COLUMN validation_errors JSON NULL;

CREATE TABLE IF NOT EXISTS category_map (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  cottkart_category_id VARCHAR(100) NOT NULL,
  path VARCHAR(500) NULL,
  ondc_domain VARCHAR(20) NOT NULL,
  ondc_category VARCHAR(100) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_category (tenant_id, cottkart_category_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS catalog_subscriptions (
  id INT NOT NULL AUTO_INCREMENT,
  tenant_id INT NOT NULL,
  bap_id VARCHAR(255) NOT NULL,
  bap_uri VARCHAR(500) NOT NULL,
  city VARCHAR(50) NOT NULL,
  transaction_id VARCHAR(255) NOT NULL,
  context JSON NOT NULL,
  last_pushed_at DATETIME(3) NOT NULL,
  is_active TINYINT(1) NOT NULL DEFAULT 1,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_subscription (tenant_id, bap_id, transaction_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE sync_logs MODIFY sync_type ENUM('catalog','inventory','order','vendor','category','settlement') NULL;
