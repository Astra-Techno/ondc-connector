#!/usr/bin/env node
/**
 * Additive migration: settlement_audit_log + settlement_reconciliation tables
 * Safe to run multiple times (CREATE TABLE IF NOT EXISTS, ADD COLUMN IF NOT EXISTS).
 *
 * Usage: node src/config/migrate-settlement-audit.js
 */
require('dotenv').config();
const mysql = require('mysql2/promise');

async function migrate() {
  const conn = await mysql.createConnection({
    host:     process.env.DB_HOST,
    user:     process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  // 1. Settlement audit log — immutable event journal
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS settlement_audit_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      settlement_id INT,
      ondc_order_id VARCHAR(255),
      event_type VARCHAR(50) NOT NULL,
      prev_status VARCHAR(50),
      new_status VARCHAR(50),
      details JSON,
      operator VARCHAR(100) DEFAULT 'system',
      is_demo TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      INDEX idx_settlement_id (settlement_id),
      INDEX idx_ondc_order_id (ondc_order_id),
      INDEX idx_tenant_created (tenant_id, created_at)
    )
  `);
  console.log('  settlement_audit_log table ready');

  // 2. Settlement reconciliation — expected vs received tracking
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS settlement_reconciliation (
      id INT AUTO_INCREMENT PRIMARY KEY,
      tenant_id INT NOT NULL,
      settlement_id INT,
      ondc_order_id VARCHAR(255),
      vendor_id INT,
      expected_amount DECIMAL(10,2) NOT NULL,
      received_amount DECIMAL(10,2) DEFAULT 0.00,
      difference DECIMAL(10,2) GENERATED ALWAYS AS (received_amount - expected_amount) STORED,
      recon_status ENUM('matched','pending','underpaid','overpaid','missing','refund_adjusted') DEFAULT 'pending',
      investigation_status ENUM('none','investigating','resolved','reopened') DEFAULT 'none',
      investigation_notes TEXT,
      resolution_notes TEXT,
      resolved_by VARCHAR(100),
      resolved_at TIMESTAMP NULL,
      is_demo TINYINT(1) DEFAULT 0,
      created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      INDEX idx_tenant_recon (tenant_id, recon_status),
      INDEX idx_settlement_id (settlement_id),
      INDEX idx_ondc_order_id (ondc_order_id)
    )
  `);
  console.log('  settlement_reconciliation table ready');

  console.log('Migration complete.');
  await conn.end();
}

migrate().catch(err => { console.error('Migration failed:', err.message); process.exit(1); });
