import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { prepareGeminiProfile } from './gemini';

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
