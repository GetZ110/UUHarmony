'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');

function input(page, id) {
  const source = fs.readFileSync(path.join(__dirname, '../entry/src/main/ets/pages', page + '.ets'), 'utf8');
  const fields = source.match(/TextInput\([^\n]+(?:\r?\n\s*\.[^\n]+)*/g) || [];
  const field = fields.find(value => value.includes(".id('" + id + "')"));
  assert.ok(field, id);
  assert.match(field, /\.enableAutoFill\(false\)/);
  assert.doesNotMatch(field, /InputType\.(?:Password|NumberPassword|NewPassword)|\.enableAutoFill\(true\)/);
  return field;
}

test('partner ID and pasted invitations share an autofill-disabled input', () => {
  const partner = input('Assistance', 'assistancePartnerId');
  assert.match(partner, /text:this\.partnerId/);
  assert.match(partner, /\.onPaste\(.*this\.recognizeInvite\(/);
});

test('temporary assistance codes are ordinary text, never a password field', () => {
  const code = input('Assistance', 'assistanceCode');
  assert.match(code, /text:this\.code/);
  assert.match(code, /\.type\(InputType\.Normal\)/);
});
