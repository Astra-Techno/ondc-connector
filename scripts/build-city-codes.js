// Builds src/data/ondcCityCodes.json from ONDC's "City to Pincode mapping" sheet, saved as TSV
// (linked from https://github.com/ONDC-Official/developer-docs/blob/main/City-codes.md).
// Usage: node scripts/build-city-codes.js "<path to the .tsv>"
const fs = require('fs');
const path = require('path');

const rows = fs.readFileSync(process.argv[2], 'utf8').split(/\r?\n/).slice(1).filter(l => l.trim())
  .map(l => l.split('\t').map(s => s.trim()));

// The sheet is sorted by pincode, then has ~70 rows appended out of order; some of those are wrong
// (Nagpur as 022, a Mumbai pincode as Delhi). An appended row is kept only when its code is one the
// sorted part already uses for the same 3-digit pincode area.
const end = rows.findIndex((r, i) => i && r[0] < rows[i - 1][0]);
const sorted = end < 0 ? rows : rows.slice(0, end);
const tail = end < 0 ? [] : rows.slice(end);
const areaCodes = new Map();
for (const [pin, , , std] of sorted) (areaCodes.get(pin.slice(0, 3)) || areaCodes.set(pin.slice(0, 3), new Set()).get(pin.slice(0, 3))).add(std);

const pins = new Map();
let dropped = 0;
for (const [pin, , , std] of [...sorted, ...tail.filter(r => areaCodes.get(r[0].slice(0, 3))?.has(r[3]))]) {
  if (!/^\d{6}$/.test(pin) || !/^0\d{2,4}$/.test(std)) { dropped++; continue; } // e.g. "4344": the leading 0 is lost
  (pins.get(pin) || pins.set(pin, new Set()).get(pin)).add(std);
}

// One code per pincode; a pincode on a district border has several, and then a person must choose.
const pincodes = Object.fromEntries([...pins].sort().map(([pin, codes]) => [pin, codes.size === 1 ? [...codes][0] : [...codes].sort()]));
const out = path.join(__dirname, '../src/data/ondcCityCodes.json');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, JSON.stringify(pincodes) + '\n');
const ambiguous = Object.values(pincodes).filter(Array.isArray).length;
console.log(`${Object.keys(pincodes).length} pincodes (${ambiguous} with more than one code), ${tail.length} appended rows checked, ${dropped} bad rows dropped → ${out}`);
