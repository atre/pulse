import test from 'node:test';
import assert from 'node:assert/strict';
import { HOOK_COMMAND, mergeSessionHook } from '../src/init.js';

test('mergeSessionHook: no prior settings → adds SessionStart hook', () => {
  const { text, changed } = mergeSessionHook(undefined);
  assert.equal(changed, true);
  const json = JSON.parse(text);
  assert.equal(json.hooks.SessionStart[0].hooks[0].command, HOOK_COMMAND);
  assert.equal(json.hooks.SessionStart[0].hooks[0].timeout, 20);
});

test('mergeSessionHook: idempotent — running twice does not duplicate', () => {
  const first = mergeSessionHook(undefined);
  const second = mergeSessionHook(first.text);
  assert.equal(second.changed, false);
  assert.equal(JSON.parse(second.text).hooks.SessionStart.length, 1);
});

test('mergeSessionHook: preserves existing unrelated settings', () => {
  const prior = JSON.stringify({ theme: 'dark', hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'brief .', timeout: 10 }] }] } });
  const { text } = mergeSessionHook(prior);
  const json = JSON.parse(text);
  assert.equal(json.theme, 'dark');
  assert.equal(json.hooks.SessionStart.length, 2);
  assert.match(json.hooks.SessionStart[0].hooks[0].command, /brief/);
  assert.match(json.hooks.SessionStart[1].hooks[0].command, /pulse/);
});

test('mergeSessionHook: invalid JSON throws (caller reports and skips)', () => {
  assert.throws(() => mergeSessionHook('{not json'));
});

test('HOOK_COMMAND ends with "; exit 0" so a red --brief never poisons the SessionStart hook exit status (FEEDBACK 08-19, PLAN L144)', () => {
  assert.ok(HOOK_COMMAND.trim().endsWith('; exit 0'), `HOOK_COMMAND does not end with "; exit 0": ${HOOK_COMMAND}`);
});

test('mergeSessionHook: rewrites an old-form pulse hook command to the current HOOK_COMMAND (init must not skip on stale match)', () => {
  const oldForm = 'command -v pulse >/dev/null 2>&1 || exit 0; pulse --brief 2>/dev/null';
  const prior = JSON.stringify({
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: oldForm, timeout: 20 }] }] },
  });
  const { text, changed } = mergeSessionHook(prior);
  const json = JSON.parse(text);
  assert.equal(changed, true, 're-running init over a stale hook command must report changed');
  assert.equal(json.hooks.SessionStart[0].hooks[0].command, HOOK_COMMAND);
});
