import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, watch, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UsageInfo } from '@mindeck/shared';
import { geminiEnv } from './index';

type Bucket = { remaining_fraction?: number; reset_time?: string; disabled?: boolean };

export function quotaWindows(buckets: Record<string, Bucket>): UsageInfo[] {
  return Object.entries(buckets).flatMap(([rateLimitType, bucket]) => {
    const left = bucket.remaining_fraction;
    const provider = rateLimitType.startsWith('gemini-') ? 'gemini'
      : rateLimitType === '3p-5h' || rateLimitType === '3p-weekly' ? 'agy-claude' : null;
    if (!provider || bucket.disabled || typeof left !== 'number' || !(left >= 0 && left <= 1)) return [];
    const resetSeconds = Math.floor(Date.parse(bucket.reset_time ?? '') / 1000);
    return [{
      provider, rateLimitType, utilization: 1 - left,
      resetsAt: resetSeconds > 0 ? resetSeconds : null,
      windowMinutes: rateLimitType.endsWith('-weekly') ? 7 * 1440 : rateLimitType.endsWith('-5h') ? 300 : null,
    }];
  });
}

// ACP 的 usage_update 只有上下文 token。官方 statusLine 在终端模式下提供账号 quota；只提取额度，避免把含账号信息的原始载荷落盘。
async function readQuota() {
  const dir = await mkdtemp(join(tmpdir(), 'mindeck-gemini-quota-'));
  try {
    const helper = join(dir, 'quota.cjs');
    await writeFile(helper, `const fs = require('node:fs');
const { quota } = JSON.parse(fs.readFileSync(0, 'utf8'));
if (quota && Object.keys(quota).length) {
  fs.writeFileSync(__dirname + '/snapshot.tmp', JSON.stringify(quota));
  fs.renameSync(__dirname + '/snapshot.tmp', __dirname + '/snapshot.json');
}
`);
    const settings = JSON.stringify({ statusLine: { type: 'command', command: '"$MINDECK_QUOTA_NODE" "$MINDECK_QUOTA_SCRIPT"' } });
    // macOS 的 script 对 Node 创建的 stdin socket 会报 ioctl 错误；用 /dev/null 提供输入。
    const child = spawn('/usr/bin/script', ['-q', '/dev/null', 'agy', '--settings', settings], {
      cwd: dir, stdio: 'ignore',
      env: { ...geminiEnv(), TERM: 'xterm-256color', MINDECK_QUOTA_NODE: process.execPath, MINDECK_QUOTA_SCRIPT: helper },
    });
    const stop = new AbortController();
    const closed = new Promise<void>((resolve) => child.once('close', () => {
      stop.abort(new Error('Antigravity closed before reporting quota. Check agy acp --login on the Hub.'));
      resolve();
    }));
    child.once('error', (error) => stop.abort(error));
    const timeout = setTimeout(() => stop.abort(new Error('Antigravity did not report quota within 20 seconds. Check /usage in the CLI.')), 20_000);
    try {
      for await (const change of watch(dir, { signal: stop.signal })) {
        if (change.filename !== 'snapshot.json') continue;
        const windows = quotaWindows(JSON.parse(await readFile(join(dir, 'snapshot.json'), 'utf8')));
        if (!windows.length) throw new Error('Antigravity reported no percentage-based Antigravity quota for this account.');
        return windows;
      }
      throw new Error('Antigravity quota snapshot unavailable');
    } catch (e) {
      throw stop.signal.aborted ? stop.signal.reason : e;
    } finally {
      clearTimeout(timeout);
      child.kill();
      await closed;
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

let refreshing: Promise<UsageInfo[]> | undefined;
export function refreshGeminiQuota() {
  return refreshing ??= readQuota().finally(() => { refreshing = undefined; });
}
