import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createPlugin } from '../src/plugin.js';
import { loadPlugin } from '../src/runtime/manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

test('each manifest component has a handler and each handler has a manifest', () => {
  const plugin = loadPlugin(ROOT);
  const definition = createPlugin();
  assert.equal(`${plugin.author}/${plugin.name}`, 'unveil/UnveilGate');
  const names = (kind: string): string[] => plugin.components.filter((c) => c.kind === kind).map((c) => c.name);
  assert.deepEqual(names('Tool').sort(), Object.keys(definition.tools).sort());
  assert.deepEqual(names('Command').sort(), Object.keys(definition.commands).sort());
  assert.equal(plugin.components.length, 3);
});

test('a tool call before the settings arrive is an error', () => {
  const definition = createPlugin();
  assert.throws(() => definition.tools.request_action?.({ parameters: {}, session: {}, queryId: 0 }), /no settings/);
});
