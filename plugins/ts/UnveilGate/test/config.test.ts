import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/gate/config.js';

test('with no settings, no tool can be requested', () => {
  const config = parseConfig({});
  assert.equal(config.allowedTools.size, 0);
  assert.equal(config.blockedPatterns.length, 0);
  assert.equal(config.ticketTtlMs, 15 * 60_000);
  assert.equal(config.maxPendingPerSession, 5);
});

test('settings are read', () => {
  const config = parseConfig({
    allowed_tools: [' send_email ', 'create_issue'],
    blocked_patterns: ['drop\\s+table'],
    ticket_ttl_minutes: 30,
    max_pending_per_session: 2,
  });
  assert.deepEqual([...config.allowedTools], ['send_email', 'create_issue']);
  assert.ok(config.blockedPatterns[0]?.test('DROP TABLE'));
  assert.equal(config.ticketTtlMs, 30 * 60_000);
  assert.equal(config.maxPendingPerSession, 2);
});

test('a setting that is not usable is an error, not a default', () => {
  assert.throws(() => parseConfig({ allowed_tools: 'send_email' }), /allowed_tools/);
  assert.throws(() => parseConfig({ allowed_tools: ['ok', ''] }), /allowed_tools/);
  assert.throws(() => parseConfig({ allowed_tools: ['ok', 3] }), /allowed_tools/);
  assert.throws(() => parseConfig({ blocked_patterns: ['('] }), /not valid/);
  assert.throws(() => parseConfig({ ticket_ttl_minutes: 0 }), /ticket_ttl_minutes/);
  assert.throws(() => parseConfig({ ticket_ttl_minutes: '15' }), /ticket_ttl_minutes/);
  assert.throws(() => parseConfig({ ticket_ttl_minutes: 1.5 }), /ticket_ttl_minutes/);
  assert.throws(() => parseConfig({ max_pending_per_session: 51 }), /max_pending_per_session/);
});

test('the gate tools cannot be put on the list', () => {
  assert.throws(() => parseConfig({ allowed_tools: ['run_approved_action'] }), /must not contain/);
  assert.throws(() => parseConfig({ allowed_tools: ['request_action'] }), /must not contain/);
});
