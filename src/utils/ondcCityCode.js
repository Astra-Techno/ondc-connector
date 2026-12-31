// ONDC city code for a pincode, from ONDC's own pincode sheet (scripts/build-city-codes.js makes the file).
// Null when the pincode is unknown or sits on a district border with several codes: then a person picks it.
const PINCODES = require('../data/ondcCityCodes.json');

const cityCodeForPincode = pincode => {
  const code = PINCODES[String(pincode ?? '').trim()];
  return typeof code === 'string' ? `std:${code}` : null;
};

module.exports = { cityCodeForPincode };
