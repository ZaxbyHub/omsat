'use strict';

const assert = require('node:assert/strict');

function requireClipboard(actual, expected) {
  assert.equal(actual, expected, 'Native clipboard contains the wrong handoff text');
}

function requireClosed(states) {
  assert.ok(states.length >= 2 && states.every(state => state === 'ended'),
    'Expected both acquired microphone tracks to be closed');
}

module.exports = { requireClipboard, requireClosed };
