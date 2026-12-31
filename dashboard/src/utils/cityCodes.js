// ONDC city codes (std: + STD code) for the city dropdown on the vendor page, as ONDC's pincode sheet gives them:
// ONDC uses the district's code, so a town takes its district's (Hosur → Krishnagiri, Kumbakonam → Thanjavur).
// The connector sets the code from the vendor's pincode by itself; this list is for the pincodes that have several codes.
// shortcut: Tamil Nadu and the big cities only; "Other" takes any code, so add cities here as vendors join.
export const CITY_CODES = [
  ['Chennai', 'std:044'], ['Coimbatore', 'std:0422'], ['Madurai', 'std:0452'], ['Salem', 'std:0427'],
  ['Tiruchirappalli', 'std:0431'], ['Tirunelveli', 'std:0462'], ['Erode', 'std:0424'], ['Tiruppur', 'std:0421'],
  ['Vellore', 'std:0416'], ['Thoothukudi', 'std:0461'], ['Thanjavur', 'std:04362'], ['Dindigul', 'std:0451'],
  ['Karur', 'std:04324'], ['Namakkal', 'std:04286'], ['Nagercoil', 'std:04652'], ['Hosur (Krishnagiri)', 'std:04343'],
  ['Kumbakonam (Thanjavur)', 'std:04362'], ['Ooty', 'std:0423'], ['Puducherry', 'std:0413'],
  ['Bengaluru', 'std:080'], ['Mysuru', 'std:0821'], ['Hyderabad', 'std:040'], ['Kochi', 'std:0484'],
  ['Thiruvananthapuram', 'std:0471'], ['Mumbai', 'std:022'], ['Pune', 'std:020'], ['Delhi', 'std:011'],
  ['Noida', 'std:0120'], ['Gurugram', 'std:0124'], ['Kolkata', 'std:033'], ['Ahmedabad', 'std:079'],
  ['Jaipur', 'std:0141'], ['Lucknow', 'std:0522'],
].map(([city, code]) => ({ city, code }))
