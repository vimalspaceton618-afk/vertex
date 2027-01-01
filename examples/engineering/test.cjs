const assert = require('node:assert/strict');
const { pageCount, offset } = require('./pagination.cjs');

assert.equal(offset(1, 10), 0);
assert.equal(pageCount(20, 10), 2);
assert.equal(pageCount(21, 10), 3);
