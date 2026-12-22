const assert = require('node:assert/strict');
const { pageCount } = require('./pagination.cjs');
const { range } = require('./summary.cjs');

for (const size of [1, 3, 10, 25]) {
  for (let total = 0; total <= 100; total++) {
    const pages = pageCount(total, size);
    assert.equal(pages, Math.ceil(total / size));
    if (pages) assert.deepEqual(range(pages, size, total), [(pages - 1) * size + 1, total]);
  }
}
