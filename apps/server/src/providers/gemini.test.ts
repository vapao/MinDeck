import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { geminiRoomPermission, prepareGeminiProfile } from './gemini';

test('Gemini approval and bypass use separate policies and retain personal deny rules', () => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-'));
  try {
    const original = { toolPermission: 'always-proceed', permissions: { allow: ['command(*)'], deny: ['command(rm)'] } };
    mkdirSync(join(root, 'antigravity-cli'));
    const personal = join(root, 'antigravity-cli/settings.json');
    writeFileSync(personal, JSON.stringify(original));
    const approval = prepareGeminiProfile(root, 'approval');
    const bypass = prepareGeminiProfile(root, 'bypass');
    const policy = (name: string) => JSON.parse(readFileSync(join(root, name, 'settings.json'), 'utf8'));
    assert.notEqual(approval, bypass);
    assert.equal(policy(approval).toolPermission, 'request-review');
    assert.ok(policy(approval).permissions.ask.includes('command(*)'));
    assert.deepEqual(policy(approval).permissions.allow, []);
    assert.equal(policy(bypass).toolPermission, 'always-proceed');
    for (const p of [approval, bypass]) assert.deepEqual(policy(p).permissions.deny, ['command(rm)']);
    assert.deepEqual(JSON.parse(readFileSync(personal, 'utf8')), original);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('Gemini Room profiles deny local mutations and only authorize role-specific ACP requests', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'mindeck-agy-room-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const kind of ['lead', 'advisor', 'scout'] as const) {
    const profile = prepareGeminiProfile(root, 'bypass', kind);
    assert.equal(profile, 'mindeck-room-' + kind);
    const policy = JSON.parse(readFileSync(join(root, profile, 'settings.json'), 'utf8'));
    assert.equal(policy.toolPermission, 'request-review');
    for (const rule of ['write_file(*)', 'command(*)', 'unsandboxed(*)', 'read_url(*)', 'execute_url(*)']) {
      assert.ok(policy.permissions.deny.includes(rule));
    }
    assert.equal(policy.permissions.deny.includes('read_file(*)'), kind !== 'scout');
    assert.equal(policy.permissions.deny.includes('mcp(*)'), false);
    assert.deepEqual(policy.permissions.ask, ['mcp(*)']);
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_get_skill'), kind !== 'advisor');
    for (const name of ['write_file', 'command', 'unsandboxed', 'read_url', 'execute_url', 'mcp_external_read_file', undefined]) {
      assert.equal(geminiRoomPermission(kind, name), false);
    }
    for (const name of ['view_file', 'list_dir', 'grep_search']) assert.equal(geminiRoomPermission(kind, name), kind === 'scout');
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_room_dispatch'), kind === 'lead');
    assert.equal(geminiRoomPermission(kind, 'mcp_mindeck_search_room_history'), kind !== 'scout');
  }
});
