// Money is counted in whole paise; the database and both APIs hold rupees.
// → paise, or null when the value is not an amount that fits DECIMAL(10,2)
const toPaise = value => {
  if (typeof value !== 'number' && !(typeof value === 'string' && value.trim())) return null;
  const rupees = Number(value);
  return Math.abs(rupees) < 1e8 ? Math.round(rupees * 100) : null;
};
const toRupees = paise => (paise / 100).toFixed(2);

module.exports = { toPaise, toRupees };
