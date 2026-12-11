import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Ticket } from '../src/gate/gate.js';
import { ADMIN, CHAT, fixture, MINUTE, OTHER_CHAT, USER } from './helpers.js';

function stored(store: Map<string, string>, code: string): Ticket {
  const raw = store.get(`ticket:${code}`);
  assert.ok(raw !== undefined, `ticket ${code} is not in storage`);
  return JSON.parse(raw) as Ticket;
}

test('an action runs only after a request, an admin approval and the guard', async () => {
  const f = fixture();
  const code = await f.open({ to: 'team@example.com', subject: 'Report' });
  assert.equal(f.toolCalls.length, 0, 'a request must not run the tool');

  assert.equal((await f.gate.run({ ticket: code }, CHAT, 7)).status, 'pending');
  assert.equal(f.toolCalls.length, 0, 'a pending ticket must not run');

  assert.match(await f.command(['approve', code], ADMIN), /^Approved\./);
  const result = await f.gate.run({ ticket: code }, CHAT, 7);
  assert.deepEqual(result, { status: 'done', result: { sent: true } });
  assert.deepEqual(f.toolCalls, [
    { toolName: 'send_email', parameters: { to: 'team@example.com', subject: 'Report' } },
  ]);
  assert.deepEqual(
    stored(f.store, code).history.map((entry) => entry.state),
    ['pending', 'approved', 'running', 'done'],
  );
});

test('a tool that is not on the list cannot be requested', async () => {
  const f = fixture();
  const reply = await f.gate.request({ tool_name: 'run_shell', tool_parameters: {}, reason: 'test' }, CHAT);
  assert.equal(reply.status, 'refused');
  assert.equal(f.store.size, 0, 'a refused request must not leave a ticket');
});

test('with the default settings every request is refused', async () => {
  const f = fixture({});
  const reply = await f.gate.request({ tool_name: 'send_email', tool_parameters: {}, reason: 'test' }, CHAT);
  assert.equal(reply.status, 'refused');
});

test('a request with input that is not usable is refused', async () => {
  const f = fixture();
  const cases = [
    { tool_parameters: {}, reason: 'r' },
    { tool_name: 'send_email', reason: 'r' },
    { tool_name: 'send_email', tool_parameters: [], reason: 'r' },
    { tool_name: 'send_email', tool_parameters: 'x', reason: 'r' },
    { tool_name: 'send_email', tool_parameters: {} },
    { tool_name: 'send_email', tool_parameters: {}, reason: '   ' },
    { tool_name: 'send_email', tool_parameters: {}, reason: 'x'.repeat(501) },
    { tool_name: 'send_email', tool_parameters: { body: 'x'.repeat(20_000) }, reason: 'r' },
  ];
  for (const parameters of cases) {
    assert.equal((await f.gate.request(parameters, CHAT)).status, 'refused', JSON.stringify(parameters).slice(0, 80));
  }
  assert.equal(f.store.size, 0);
});

test('a user who is not an admin cannot show, approve or deny', async () => {
  const f = fixture();
  const code = await f.open();
  for (const verb of ['show', 'approve', 'deny']) {
    assert.match(await f.command([verb, code], USER), /Only an admin/);
  }
  assert.equal(stored(f.store, code).state, 'pending');
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'pending');
  assert.equal(f.toolCalls.length, 0);
});

test('a privilege value other than admin does not count as admin', async () => {
  const f = fixture();
  const code = await f.open();
  for (const privilege of [0, 3, -1, Number.NaN]) {
    assert.match(await f.command(['approve', code], privilege), /Only an admin/);
  }
  assert.equal(stored(f.store, code).state, 'pending');
});

test('a denied ticket does not run and cannot be approved later', async () => {
  const f = fixture();
  const code = await f.open();
  assert.match(await f.command(['deny', code], ADMIN), /^Denied\./);
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'denied');
  assert.match(await f.command(['approve', code], ADMIN), /is denied/);
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'denied');
  assert.equal(f.toolCalls.length, 0);
});

test('a ticket runs one time only', async () => {
  const f = fixture();
  const code = await f.open();
  await f.command(['approve', code], ADMIN);
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'done');
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'used');
  assert.match(await f.command(['approve', code], ADMIN), /is done/);
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'used');
  assert.equal(f.toolCalls.length, 1);
});

test('two run calls at the same moment run the tool one time', async () => {
  const f = fixture();
  const code = await f.open();
  await f.command(['approve', code], ADMIN);
  const results = await Promise.all(Array.from({ length: 5 }, () => f.gate.run({ ticket: code }, CHAT, 1)));
  assert.equal(results.filter((result) => result.status === 'done').length, 1);
  assert.equal(f.toolCalls.length, 1);
});

test('a slow storage read cannot make a ticket run two times', async () => {
  const f = fixture();
  const code = await f.open();
  await f.command(['approve', code], ADMIN);
  // The second call reads the ticket while it still says "approved", and gets that answer late.
  let release = (): void => {};
  let reads = 0;
  f.readGate.wait = () => {
    reads += 1;
    return reads === 2 ? new Promise<void>((resolve) => (release = resolve)) : Promise.resolve();
  };
  const first = f.gate.run({ ticket: code }, CHAT, 1);
  const second = f.gate.run({ ticket: code }, CHAT, 1);
  const firstResult = await first;
  release();
  const statuses = [firstResult.status, (await second).status].sort();
  assert.equal(f.toolCalls.length, 1);
  assert.deepEqual(statuses, ['done', 'running']);
});

test('an approval and a denial at the same moment give one decision', async () => {
  const f = fixture();
  const code = await f.open();
  let release = (): void => {};
  f.readGate.wait = () => new Promise<void>((resolve) => (release = resolve));
  const approve = f.command(['approve', code], ADMIN);
  const deny = await f.command(['deny', code], ADMIN);
  assert.match(deny, /in use at this moment/);
  release();
  f.readGate.wait = null;
  assert.match(await approve, /^Approved\./);
  assert.equal(stored(f.store, code).state, 'approved');
});

test('a ticket belongs to the chat that asked for it', async () => {
  const f = fixture();
  const code = await f.open();
  assert.match(await f.command(['show', code], ADMIN, OTHER_CHAT), /no ticket with that code/);
  assert.match(await f.command(['approve', code], ADMIN, OTHER_CHAT), /no ticket with that code/);
  assert.equal(await f.command(['list'], ADMIN, OTHER_CHAT), 'This chat has no action requests.');
  assert.equal(stored(f.store, code).state, 'pending');

  await f.command(['approve', code], ADMIN);
  assert.equal((await f.gate.run({ ticket: code }, OTHER_CHAT, 1)).status, 'not_found');
  const otherBot = { ...CHAT, bot_uuid: 'bot-2' };
  assert.equal((await f.gate.run({ ticket: code }, otherBot, 1)).status, 'not_found');
  const group = { ...CHAT, launcher_type: 'group' };
  assert.equal((await f.gate.run({ ticket: code }, group, 1)).status, 'not_found');
  assert.equal(f.toolCalls.length, 0);
});

test('the tool runs with the parameters the admin saw, not with new ones', async () => {
  const f = fixture();
  const code = await f.open({ to: 'team@example.com' });
  assert.match(await f.command(['show', code], ADMIN), /team@example\.com/);
  await f.command(['approve', code], ADMIN);
  await f.gate.run({ ticket: code, tool_name: 'other', tool_parameters: { to: 'elsewhere@example.com' } }, CHAT, 1);
  assert.deepEqual(f.toolCalls, [{ toolName: 'send_email', parameters: { to: 'team@example.com' } }]);
});

test('a pending ticket expires', async () => {
  const f = fixture();
  const code = await f.open();
  f.clock.now += 15 * MINUTE + 1;
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'expired');
  assert.match(await f.command(['approve', code], ADMIN), /is expired/);
  assert.match(await f.command(['list'], USER), /expired/);
  assert.equal(f.toolCalls.length, 0);
});

test('an approval expires', async () => {
  const f = fixture({ allowed_tools: ['send_email'], ticket_ttl_minutes: 10 });
  const code = await f.open();
  f.clock.now += 9 * MINUTE;
  await f.command(['approve', code], ADMIN);
  f.clock.now += 9 * MINUTE;
  assert.equal(stored(f.store, code).state, 'approved');
  f.clock.now += 2 * MINUTE;
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'expired');
  assert.equal(f.toolCalls.length, 0);
});

test('the guard stops an approved request, and the ticket cannot run later', async () => {
  const f = fixture({ allowed_tools: ['send_email'], blocked_patterns: ['@competitor\\.example'] });
  const code = await f.open({ to: 'sales@competitor.example' });
  await f.command(['approve', code], ADMIN);
  const result = await f.gate.run({ ticket: code }, CHAT, 1);
  assert.equal(result.status, 'blocked');
  assert.equal(stored(f.store, code).state, 'blocked');
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'blocked');
  assert.match(await f.command(['approve', code], ADMIN), /is blocked/);
  assert.equal(f.toolCalls.length, 0);
});

test('the guard stops hidden characters that an approval cannot see', async () => {
  const f = fixture();
  const code = await f.open({ to: `team@example.com${String.fromCharCode(0x200b)}` });
  await f.command(['approve', code], ADMIN);
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'blocked');
  assert.equal(f.toolCalls.length, 0);
});

test('a tool taken off the list after the approval does not run', async () => {
  const first = fixture();
  const code = await first.open();
  await first.command(['approve', code], ADMIN);
  const second = fixture({ allowed_tools: ['create_issue'] }, undefined, first.store);
  assert.equal((await second.gate.run({ ticket: code }, CHAT, 1)).status, 'blocked');
  assert.equal(second.toolCalls.length, 0);
});

test('tickets stay in storage when the plugin starts again', async () => {
  const first = fixture();
  const code = await first.open();
  await first.command(['approve', code], ADMIN);
  const second = fixture(undefined, undefined, first.store);
  assert.equal((await second.gate.run({ ticket: code }, CHAT, 1)).status, 'done');
  assert.equal(second.toolCalls.length, 1);
});

test('a ticket that was running when the plugin stopped does not run again', async () => {
  const first = fixture();
  const code = await first.open();
  await first.command(['approve', code], ADMIN);
  const ticket = stored(first.store, code);
  first.store.set(`ticket:${code}`, JSON.stringify({ ...ticket, state: 'running' }));
  const second = fixture(undefined, undefined, first.store);
  assert.equal((await second.gate.run({ ticket: code }, CHAT, 1)).status, 'used');
  assert.equal(second.toolCalls.length, 0);
});

test('a tool failure is reported and uses the ticket', async () => {
  const f = fixture();
  const code = await f.open();
  await f.command(['approve', code], ADMIN);
  f.toolFailure.message = 'mail server is down';
  const result = await f.gate.run({ ticket: code }, CHAT, 1);
  assert.equal(result.status, 'failed');
  assert.match(String(result.message), /mail server is down/);
  f.toolFailure.message = null;
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'used');
  assert.equal(f.toolCalls.length, 1);
});

test('the tool does not start when the ticket cannot be marked as used', async () => {
  const f = fixture();
  const code = await f.open();
  await f.command(['approve', code], ADMIN);
  f.writeFailure.message = 'database is not reachable';
  await assert.rejects(f.gate.run({ ticket: code }, CHAT, 1), /database is not reachable/);
  assert.equal(f.toolCalls.length, 0);
  f.writeFailure.message = null;
  assert.equal((await f.gate.run({ ticket: code }, CHAT, 1)).status, 'done', 'the ticket is free again after the failed write');
  assert.equal(f.toolCalls.length, 1);
});

test('a chat has a limit of open requests', async () => {
  const f = fixture({ allowed_tools: ['send_email'], max_pending_per_session: 2 });
  await f.open();
  const second = await f.open();
  const third = await f.gate.request({ tool_name: 'send_email', tool_parameters: {}, reason: 'r' }, CHAT);
  assert.equal(third.status, 'refused');
  await f.open({}, OTHER_CHAT);
  await f.command(['deny', second], ADMIN);
  await f.open();
  assert.equal(f.store.size, 4);
});

test('a ticket code is found in lower case, and a wrong code format is not found', async () => {
  const f = fixture(undefined, ['ABC234']);
  const code = await f.open();
  assert.equal(code, 'ABC234');
  assert.match(await f.command(['approve', ' abc234 '.trim().toLowerCase()], ADMIN), /^Approved\./);
  for (const bad of ['', 'ABC23', 'ABC2345', 'ABC23!', '../ABC', 42, null, undefined, { code }]) {
    assert.equal((await f.gate.run({ ticket: bad }, CHAT, 1)).status, 'not_found');
  }
  assert.equal(f.toolCalls.length, 0);
  assert.equal((await f.gate.run({ ticket: 'abc234' }, CHAT, 1)).status, 'done');
});

test('a new ticket code never replaces a ticket that exists', async () => {
  const f = fixture(undefined, ['AAAAAA', 'AAAAAA', 'BBBBBB']);
  assert.equal(await f.open({ n: 1 }), 'AAAAAA');
  assert.equal(await f.open({ n: 2 }), 'BBBBBB');
  assert.deepEqual(stored(f.store, 'AAAAAA').toolParameters, { n: 1 });
});

test('old tickets are deleted after the retention time', async () => {
  const f = fixture();
  const old = await f.open();
  f.clock.now += 15 * MINUTE + 24 * 60 * MINUTE + 1;
  const fresh = await f.open();
  assert.equal(f.store.has(`ticket:${old}`), false);
  assert.equal(f.store.has(`ticket:${fresh}`), true);
});

test('the command shows its usage for input it does not know', async () => {
  const f = fixture();
  for (const params of [[], ['help'], ['approve'], ['approve', 'A', 'B'], ['list', 'x']]) {
    assert.match(await f.command(params, ADMIN), /^Usage:/);
  }
});

test('the list shows each ticket of the chat with its state', async () => {
  const f = fixture(undefined, ['AAAAAA', 'BBBBBB']);
  await f.open();
  await f.open();
  await f.command(['deny', 'BBBBBB'], ADMIN);
  assert.equal(await f.command(['list'], USER), 'AAAAAA  pending  send_email\nBBBBBB  denied  send_email');
});

test('a session that does not name its chat is an error', async () => {
  const f = fixture();
  await assert.rejects(f.gate.request({ tool_name: 'send_email', tool_parameters: {}, reason: 'r' }, {}), /which chat/);
  await assert.rejects(f.gate.run({ ticket: 'AAAAAA' }, { launcher_type: 'person', launcher_id: '' }, 1), /which chat/);
});
