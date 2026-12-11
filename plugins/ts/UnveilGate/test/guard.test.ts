import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canonicalJson, checkGuard, MAX_PARAMETER_BYTES } from '../src/gate/guard.js';

const ZERO_WIDTH_SPACE = String.fromCharCode(0x200b);
const RIGHT_TO_LEFT_OVERRIDE = String.fromCharCode(0x202e);

test('a plain request passes', () => {
  assert.equal(checkGuard('send_email', { to: 'a@example.com', body: 'Line 1\nLine 2\tend' }, []), null);
});

test('canonical JSON does not depend on key order', () => {
  assert.equal(canonicalJson({ b: 1, a: { d: [2, { z: 1, y: 2 }], c: 3 } }), '{"a":{"c":3,"d":[2,{"y":2,"z":1}]},"b":1}');
});

test('a pattern stops a match in a value, in a key and in the tool name', () => {
  const patterns = [/drop\s+table/i];
  assert.match(String(checkGuard('sql', { query: 'DROP   TABLE users' }, patterns)), /guard pattern/);
  assert.match(String(checkGuard('sql', { nested: [{ 'drop table': 1 }] }, patterns)), /guard pattern/);
  assert.match(String(checkGuard('drop table', {}, patterns)), /guard pattern/);
  assert.equal(checkGuard('sql', { query: 'select 1' }, patterns), null);
});

test('a pattern can match across the whole parameter text', () => {
  assert.match(String(checkGuard('pay', { amount: 5000, currency: 'USD' }, [/"amount":\d{4,}/])), /guard pattern/);
  assert.equal(checkGuard('pay', { amount: 500, currency: 'USD' }, [/"amount":\d{4,}/]), null);
});

test('a number or boolean value is checked as text', () => {
  assert.match(String(checkGuard('pay', { amount: 99999 }, [/^99999$/])), /guard pattern/);
});

test('characters that a person cannot see stop the request', () => {
  assert.match(String(checkGuard('send', { to: `a${ZERO_WIDTH_SPACE}b` }, [])), /cannot see/);
  assert.match(String(checkGuard('send', { [`k${RIGHT_TO_LEFT_OVERRIDE}`]: 'v' }, [])), /cannot see/);
  assert.match(String(checkGuard(`send${ZERO_WIDTH_SPACE}`, {}, [])), /cannot see/);
  assert.match(String(checkGuard('send', { deep: [[{ x: String.fromCharCode(0) }]] }, [])), /cannot see/);
});

test('parameters that are too large or too deep stop the request', () => {
  assert.match(String(checkGuard('send', { body: 'x'.repeat(MAX_PARAMETER_BYTES) }, [])), /larger than/);
  let deep: Record<string, unknown> = {};
  for (let level = 0; level < 20; level += 1) deep = { deep };
  assert.match(String(checkGuard('send', deep, [])), /nested deeper/);
});
