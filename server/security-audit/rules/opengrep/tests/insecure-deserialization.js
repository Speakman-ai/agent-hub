const serialize = require('node-serialize');

function load(cookie) {
  // ruleid: js-node-serialize-unserialize
  const obj = serialize.unserialize(cookie);
  // ok: js-node-serialize-unserialize
  const data = JSON.parse(cookie);
  return [obj, data];
}

module.exports = { load };
