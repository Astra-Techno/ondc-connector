#!/usr/bin/env node
/**
 * Generate signed content for ondc-site-verification.html
 *
 * Usage:
 *   node scripts/sign-site-verification.js <request_id>
 *
 * The request_id comes from the /subscribe API response on the ONDC portal.
 * This script signs it with your Ed25519 private key and outputs the HTML file.
 */
require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const requestId = process.argv[2];
if (!requestId) {
  console.error('Usage: node scripts/sign-site-verification.js <request_id>');
  console.error('  The request_id is returned by the ONDC registry after you submit the subscription form.');
  process.exit(1);
}

const signingPrivateKey = process.env.ONDC_SIGNING_PRIVATE_KEY;
if (!signingPrivateKey) {
  console.error('Error: ONDC_SIGNING_PRIVATE_KEY not set in .env');
  process.exit(1);
}

// Build Ed25519 private key from raw base64 (same as crypto.js buildPrivateKey)
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const rawKey = Buffer.from(signingPrivateKey, 'base64');
const seed = rawKey.slice(0, 32);
const pkcs8 = Buffer.concat([ED25519_PKCS8_PREFIX, seed]);
const privKeyObj = crypto.createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });

// Ed25519 sign the request_id (raw, no hashing)
const signature = crypto.sign(null, Buffer.from(requestId), privKeyObj);
const signedContent = signature.toString('base64');

console.log('request_id:', requestId);
console.log('signed_content:', signedContent);

// Write the HTML file
const html = `<html>
<head>
    <meta name='ondc-site-verification' content='${signedContent}' />
</head>
<body>
    ONDC Site Verification Page
</body>
</html>`;

const outPath = path.join(__dirname, '..', 'public', 'ondc-site-verification.html');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, html, 'utf8');
console.log(`\nWritten to: ${outPath}`);
console.log('Deploy and restart server to serve at https://ondc.cottkart.com/ondc-site-verification.html');
