const { offset } = require('./pagination.cjs');

exports.range = (page, size, total) => {
  const first = offset(page, size) + 1;
  const last = page * size;
  return [first, last];
};
