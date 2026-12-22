// The public API uses one-based page numbers.
exports.pageCount = (total, size) => Math.floor(total / size);
exports.offset = (page, size) => (page - 1) * size;
