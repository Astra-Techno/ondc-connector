#!/usr/bin/env node
// Quick diagnostic: inspect IGM raw_payload for evidence/attachment structure
// Run on server: node scripts/igm-inspect.js
// Uses the app's existing DB config from .env

require('dotenv').config();
const mysql = require('mysql2/promise');

async function main() {
  const pool = await mysql.createPool({
    host: process.env.DB_HOST || 'localhost',
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  // 1. Inspect record 146 (order 691078) — the rejection+escalation flow
  console.log('\n=== RECORD 146 (order 691078) — Rejection+Escalation ===');
  const [rows146] = await pool.query(
    `SELECT id, issue_id, order_id, status, descriptor_code, raw_payload FROM issue_grievances WHERE id = 146`
  );
  if (rows146.length) {
    const row = rows146[0];
    console.log(`ID: ${row.id}, Order: ${row.order_id}, Status: ${row.status}, Code: ${row.descriptor_code}`);
    const raw = typeof row.raw_payload === 'string' ? JSON.parse(row.raw_payload) : row.raw_payload;
    const issue = raw?.message?.issue || {};

    // Actions summary
    const actions = issue.actions || [];
    console.log(`\nActions (${actions.length}):`);
    for (const a of actions) {
      const code = a.descriptor?.code || '?';
      const media = a.descriptor?.media || [];
      const addInfo = a.additional_info;
      console.log(`  ${code} @ ${a.updated_at} by ${a.action_by || '?'}`);
      if (media.length) console.log(`    MEDIA: ${JSON.stringify(media)}`);
      if (addInfo) console.log(`    ADDITIONAL_INFO: ${JSON.stringify(addInfo).substring(0, 200)}`);
      // Check for images in tags
      if (a.tags) {
        for (const tag of a.tags) {
          const list = tag.list || [];
          for (const item of list) {
            const val = item.value || '';
            if (/^https?:\/\/.+\.(jpg|jpeg|png|gif|webp|bmp)/i.test(val)) {
              console.log(`    TAG IMAGE: ${val}`);
            }
          }
        }
      }
    }

    // Descriptor images
    if (issue.descriptor?.images?.length) {
      console.log(`\nDescriptor images: ${JSON.stringify(issue.descriptor.images)}`);
    }

    // Check for images anywhere in the payload
    const payloadStr = JSON.stringify(raw);
    const urlMatches = payloadStr.match(/https?:\/\/[^"]+\.(jpg|jpeg|png|gif|webp|bmp)[^"]*/gi) || [];
    if (urlMatches.length) {
      console.log(`\nAll image URLs found in payload:`);
      for (const u of [...new Set(urlMatches)]) console.log(`  ${u}`);
    } else {
      console.log('\nNo image URLs found in raw_payload');
    }

    // Resolutions
    console.log(`\nResolutions (${(issue.resolutions || []).length}):`);
    for (const r of (issue.resolutions || [])) {
      console.log(`  ${r.id}: code=${r.descriptor?.code}, ref_id=${r.ref_id}`);
    }
  }

  // 2. Inspect record 159 (order 426143) — NO-ACTION
  console.log('\n\n=== RECORD 159 (order 426143) — NO-ACTION ===');
  const [rows159] = await pool.query(
    `SELECT id, issue_id, order_id, status, descriptor_code, raw_payload FROM issue_grievances WHERE id = 159`
  );
  if (rows159.length) {
    const row = rows159[0];
    console.log(`ID: ${row.id}, Order: ${row.order_id}, Status: ${row.status}`);
    const raw = typeof row.raw_payload === 'string' ? JSON.parse(row.raw_payload) : row.raw_payload;
    const issue = raw?.message?.issue || {};
    const actions = issue.actions || [];
    console.log(`Actions (${actions.length}):`);
    for (const a of actions) {
      const code = a.descriptor?.code || '?';
      const media = a.descriptor?.media || [];
      console.log(`  ${code} @ ${a.updated_at} by ${a.action_by || '?'}`);
      if (media.length) console.log(`    MEDIA: ${JSON.stringify(media)}`);
    }
    const payloadStr = JSON.stringify(raw);
    const urlMatches = payloadStr.match(/https?:\/\/[^"]+\.(jpg|jpeg|png|gif|webp|bmp)[^"]*/gi) || [];
    if (urlMatches.length) {
      console.log(`Image URLs: ${JSON.stringify([...new Set(urlMatches)])}`);
    } else {
      console.log('No image URLs found');
    }
  }

  // 3. Check ondc_transactions for image evidence in IGM actions
  console.log('\n\n=== IGM TRANSACTIONS for txn 80d28782... (order 691078) ===');
  const [txns] = await pool.query(
    `SELECT id, action, direction, LEFT(request_payload, 2000) as payload_preview
     FROM ondc_transactions
     WHERE transaction_id = '80d28782-745b-4861-8802-f2e5edf116de'
       AND action IN ('issue', 'on_issue', 'issue_status', 'on_issue_status', 'on_update', 'on_status')
     ORDER BY created_at`
  );
  console.log(`Found ${txns.length} IGM transaction records`);
  for (const t of txns) {
    const hasImage = /\.(jpg|jpeg|png|gif|webp|bmp)/i.test(t.payload_preview || '');
    const hasMedia = /"media"/i.test(t.payload_preview || '');
    const hasUrl = /"url"/i.test(t.payload_preview || '');
    console.log(`  ${t.id} ${t.direction} ${t.action} ${hasImage ? '[HAS_IMAGE]' : ''} ${hasMedia ? '[HAS_MEDIA]' : ''}`);
    if (hasImage || hasMedia) {
      // Extract URLs
      const urls = (t.payload_preview || '').match(/https?:\/\/[^"]+/gi) || [];
      for (const u of urls.filter(u => /\.(jpg|jpeg|png|gif|webp)/i.test(u))) {
        console.log(`    IMAGE: ${u}`);
      }
    }
  }

  // 4. Scan ALL issues for any with images/media
  console.log('\n\n=== SCAN ALL ISSUES FOR EVIDENCE IMAGES ===');
  const [allRows] = await pool.query(
    `SELECT id, issue_id, order_id FROM issue_grievances WHERE raw_payload LIKE '%media%' OR raw_payload LIKE '%.jpg%' OR raw_payload LIKE '%.png%'`
  );
  console.log(`Issues with potential images: ${allRows.length}`);
  for (const r of allRows) {
    console.log(`  id=${r.id}, order=${r.order_id}, issue=${r.issue_id?.substring(0, 12)}...`);
  }

  // 5. Also check if any transactions have image evidence
  const [imgTxns] = await pool.query(
    `SELECT COUNT(*) as cnt FROM ondc_transactions WHERE action IN ('issue', 'on_issue') AND (request_payload LIKE '%media%' OR request_payload LIKE '%.jpg%' OR request_payload LIKE '%.png%')`
  );
  console.log(`Transactions with potential images: ${imgTxns[0].cnt}`);

  await pool.end();
  console.log('\nDone.');
}

main().catch(e => { console.error(e.message); process.exit(1); });
