const test = require('node:test');
const assert = require('node:assert');
const { cityCodeForPincode } = require('../src/utils/ondcCityCode');

test('a pincode gets the city code from ONDC\'s sheet', () => {
  assert.equal(cityCodeForPincode('636001'), 'std:0427'); // Salem, which the old guess gave as Chennai
  assert.equal(cityCodeForPincode(600017), 'std:044');
  assert.equal(cityCodeForPincode(' 635109 '), 'std:04343'); // Hosur: the sheet's "4344" row lost its leading 0 and is dropped
  assert.equal(cityCodeForPincode('600112'), 'std:044'); // an appended row that agrees with its area is kept
});

test('no code when the pincode is unknown, wrong or on a district border', () => {
  assert.equal(cityCodeForPincode('441002'), null); // appended as Nagpur 022; Nagpur is 0712
  assert.equal(cityCodeForPincode('121004'), null); // Faridabad 0129 or Palwal 01275
  assert.equal(cityCodeForPincode('999999'), null);
  assert.equal(cityCodeForPincode(null), null);
});
