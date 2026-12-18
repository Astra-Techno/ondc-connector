#!/usr/bin/env node
// ONDC vendor eligibility report against the CottKart database (read-only).
// Run: node scripts/vendor-eligibility.js [--all]   (--all also lists vendors that pass)
// Uses DB_HOST/DB_PORT/DB_USER/DB_PASSWORD from .env; COTTKART_DB_NAME defaults to 'cottkart'.
// Checks presence of fields only — PAN/GSTIN/FSSAI validity and FSSAI expiry are not verified here.

require('dotenv').config();
const mysql = require('mysql2/promise');

const FOOD_ROOT_CATEGORY_ID = 67; // "Food & Groceries"

const SQL = `
  SELECT v.id, v.store_name,
    v.kyc_status = 'verified'                                         AS kyc,
    (COALESCE(v.pan_number,'') <> '' OR EXISTS (SELECT 1 FROM vendor_documents d
       WHERE d.vendor_id = v.id AND d.doc_type = 'pan_card' AND d.status = 'verified')) AS pan,
    COALESCE(v.gst_number,'') <> ''                                   AS gst,
    (COALESCE(v.bank_account,'') <> '' AND COALESCE(v.bank_ifsc,'') <> '') AS bank,
    EXISTS (SELECT 1 FROM vendor_documents d WHERE d.vendor_id = v.id
       AND d.doc_type = 'cancelled_cheque' AND d.status = 'verified') AS cheque,
    (COALESCE(v.address,'') <> '' AND COALESCE(v.pincode,'') <> '')   AS addr,
    (COALESCE(v.phone,'') <> '' AND COALESCE(v.email,'') <> '')       AS contact,
    COALESCE(v.fssai_number,'') <> ''                                 AS fssai_no,
    EXISTS (SELECT 1 FROM vendor_documents d WHERE d.vendor_id = v.id
       AND d.doc_type = 'fssai_license' AND d.status = 'verified')    AS fssai_doc,
    EXISTS (SELECT 1 FROM products p JOIN categories c ON c.id = p.category_id
       WHERE p.vendor_id = v.id AND p.is_active = 1 AND p.approval_status = 'approved'
         AND (c.id = ? OR c.parent_id = ?))                           AS food
  FROM vendors v
  WHERE v.status = 'active'
    AND EXISTS (SELECT 1 FROM products p WHERE p.vendor_id = v.id
                AND p.is_active = 1 AND p.approval_status = 'approved')
  ORDER BY v.store_name`;

// Tier 1 + Tier 2 (food) presence checks. Returns the list of what is missing.
const missingFor = (v) => {
  const m = [];
  if (!v.kyc)  m.push('KYC not verified');
  if (!v.pan && !v.gst) m.push('PAN or GSTIN');
  if (!v.bank) m.push('bank details');
  if (!v.addr) m.push('address/pincode');
  if (!v.contact) m.push('phone/email');
  if (v.food && !v.fssai_no && !v.fssai_doc) m.push('FSSAI');
  else if (v.food && !v.fssai_no) m.push('FSSAI number (doc verified, field empty)');
  return m;
};

async function main() {
  const showAll = process.argv.includes('--all');
  const conn = await mysql.createConnection({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.COTTKART_DB_NAME || 'cottkart',
  });
  try {
    const [rows] = await conn.query(SQL, [FOOD_ROOT_CATEGORY_ID, FOOD_ROOT_CATEGORY_ID]);
    const count = (f) => rows.filter(f).length;
    const core = (v) => v.kyc && v.bank && v.addr;
    const hasFssai = (v) => v.fssai_no || v.fssai_doc;

    console.log('ONDC vendor eligibility (presence of fields only)\n');
    console.table([
      { stage: 'Active with live products',                         vendors: rows.length },
      { stage: '+ KYC verified, bank details, address',             vendors: count(core) },
      { stage: '+ PAN',                                             vendors: count((v) => core(v) && v.pan) },
      { stage: '+ PAN and GSTIN',                                   vendors: count((v) => core(v) && v.pan && v.gst) },
      { stage: 'Food vendors',                                      vendors: count((v) => v.food) },
      { stage: 'Food vendors with FSSAI (number or verified doc)',  vendors: count((v) => v.food && hasFssai(v)) },
      { stage: 'Food + FSSAI + KYC + bank + address + PAN or GSTIN', vendors: count((v) => v.food && hasFssai(v) && core(v) && (v.pan || v.gst)) },
    ]);

    const report = rows
      .map((v) => ({ id: v.id, vendor: v.store_name, food: v.food ? 'yes' : '', missing: missingFor(v).join(', ') || 'none' }))
      .filter((r) => showAll || r.missing !== 'none');
    console.log(`\nPer vendor${showAll ? '' : ' (only vendors with something missing; --all for everyone)'}:`);
    console.table(report);
    console.log('Not checked: GPS, ONDC terms, opt-in, store hours (fields not built yet); number validity; FSSAI expiry.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => { console.error(err.message); process.exit(1); });
