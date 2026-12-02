#!/usr/bin/env node
/**
 * Seed DEMO settlement data for dashboard walkthrough.
 *
 * Creates clearly labeled demo records:
 * - ondc_order_id prefixed with "DEMO-"
 * - settlement_id prefixed with "DEMO-"
 * - No fake UTR numbers (pending settlements have NULL utr)
 * - Only completed demos get a "DEMO-UTR-xxx" marker (not real bank ref)
 *
 * Usage:
 *   node scripts/seed-demo-settlements.js [--clean]
 *
 *   --clean   Remove all DEMO- prefixed settlements (idempotent)
 */
require('dotenv').config();
const { pool } = require('../src/config/database');

const TENANT_ID = 1;
const VENDOR_ID = 1;

const DEMO_SETTLEMENTS = [
  // 3 pending (awaiting payout)
  { ondc_order_id: 'DEMO-ORD-001', amount: 598.00, commission: 29.90, net_amount: 568.10, status: 'pending',   days_ago: 1 },
  { ondc_order_id: 'DEMO-ORD-002', amount: 1250.00, commission: 62.50, net_amount: 1187.50, status: 'pending', days_ago: 1 },
  { ondc_order_id: 'DEMO-ORD-003', amount: 320.00, commission: 16.00, net_amount: 304.00, status: 'pending',   days_ago: 2 },

  // 3 completed (with DEMO UTR markers — clearly not real)
  { ondc_order_id: 'DEMO-ORD-004', amount: 450.00, commission: 22.50, net_amount: 427.50, status: 'completed', days_ago: 5, utr: 'DEMO-UTR-00001' },
  { ondc_order_id: 'DEMO-ORD-005', amount: 890.00, commission: 44.50, net_amount: 845.50, status: 'completed', days_ago: 7, utr: 'DEMO-UTR-00002' },
  { ondc_order_id: 'DEMO-ORD-006', amount: 1500.00, commission: 75.00, net_amount: 1425.00, status: 'completed', days_ago: 10, utr: 'DEMO-UTR-00003' },

  // 1 failed
  { ondc_order_id: 'DEMO-ORD-007', amount: 275.00, commission: 13.75, net_amount: 261.25, status: 'failed', days_ago: 3 },

  // 1 processing
  { ondc_order_id: 'DEMO-ORD-008', amount: 680.00, commission: 34.00, net_amount: 646.00, status: 'processing', days_ago: 1 },
];

async function cleanDemo() {
  const [result] = await pool.query(
    `DELETE FROM settlements WHERE ondc_order_id LIKE 'DEMO-%' AND tenant_id = ?`,
    [TENANT_ID]
  );
  console.log(`Cleaned ${result.affectedRows} DEMO settlement rows`);
}

async function seedDemo() {
  // Clean first (idempotent)
  await cleanDemo();

  for (const s of DEMO_SETTLEMENTS) {
    const settlementDate = new Date();
    settlementDate.setDate(settlementDate.getDate() - s.days_ago);
    const dateStr = settlementDate.toISOString().split('T')[0];

    await pool.query(`
      INSERT INTO settlements
        (tenant_id, vendor_id, ondc_order_id, settlement_id,
         amount, commission, net_amount, currency,
         status, settlement_date, utr_number, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, ?, ?)
    `, [
      TENANT_ID, VENDOR_ID,
      s.ondc_order_id,
      `DEMO-STL-${s.ondc_order_id.split('-').pop()}`,
      s.amount, s.commission, s.net_amount,
      s.status,
      dateStr,
      s.utr || null,
      settlementDate,
    ]);
    console.log(`  Inserted: ${s.ondc_order_id} — ${s.status} — ₹${s.net_amount}`);
  }

  console.log(`\nSeeded ${DEMO_SETTLEMENTS.length} DEMO settlements for tenant ${TENANT_ID}`);
}

async function main() {
  try {
    if (process.argv.includes('--clean')) {
      await cleanDemo();
    } else {
      await seedDemo();
    }
  } catch (err) {
    console.error('Error:', err.message);
  } finally {
    await pool.end();
    process.exit(0);
  }
}

main();
