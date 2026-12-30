const test = require('node:test');
const assert = require('node:assert');
const { groupBy } = require('../src/utils/groupBy');

test('groupBy keeps order within each group, like Map.groupBy', () => {
  const rows = [{ v: 1, id: 'a' }, { v: 2, id: 'b' }, { v: 1, id: 'c' }];
  const groups = groupBy(rows, r => r.v);
  assert.deepEqual([...groups.keys()], [1, 2]);
  assert.deepEqual(groups.get(1).map(r => r.id), ['a', 'c']);
  assert.deepEqual([...groups], [...Map.groupBy(rows, r => r.v)]);
});
