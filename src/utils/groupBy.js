// Map.groupBy came in Node 21; the server runs Node 20. shortcut: drop this file once the server is on Node 22.
const groupBy = (items, keyOf) => {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (groups.has(key)) groups.get(key).push(item); else groups.set(key, [item]);
  }
  return groups;
};
if (!Map.groupBy) Map.groupBy = groupBy;
module.exports = { groupBy };
