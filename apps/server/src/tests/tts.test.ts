import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import { defaultTts } from '@mindeck/shared';
import { openStore } from '../store/db';
import { createHub } from '../hub';
import { createAttachmentStore } from '../store/attachments';
import { createPush } from '../push';
import { mindeckMcpFor } from '../mcp';
import { createTtsCache, registerTtsRoutes, speechChunks } from '../tts';

test('朗读清洗保留段落、列表及可读标签，按句切分并保持 Unicode 字符完整', () => {
  const md = '# 标题\n\n> [文档](https://example.com) 与 `/Users/a/docs/file.ts`\n\n- **甲**\n- <em>乙</em>\n\n![图](a.png)\n\n```sh\nskip\n```\n\nhttps://example.com/test';
  assert.deepEqual(speechChunks(md), ['标题\n\n文档 与 file.ts\n\n甲\n\n乙']);
  const text = '甲'.repeat(2998) + '。' + '😀'.repeat(2000) + '完。';
  const chunks = speechChunks(text);
  assert.equal(chunks[0], '甲'.repeat(2998) + '。');
  assert.ok(chunks.every(c => c.length <= 3000 && Buffer.from(c).toString('utf8') === c));
  assert.equal(chunks.join(''), text);
  assert.deepEqual(speechChunks('![](a)\n\n```\ncode\n```'), []);
});

test('同一文本与参数并发只合成一次，去除 ID3 和单段时长帧，失败可重试，按限额淘汰', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-speech-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const frame = Buffer.alloc(576);
  frame.set([255, 251, 152, 192]);
  const info = Buffer.from(frame);
  info.write('Info', 21);
  const tag = Buffer.alloc(128);
  tag.write('TAG');
  const mp3 = Buffer.concat([Buffer.from([73,68,51,3,0,0,0,0,0,0]), info, frame, tag]);
  let calls = 0;
  const cache = createTtsCache(dir, async (text) => {
    calls++;
    if (calls === 1 && text === 'retry') throw Error('offline');
    return mp3;
  }, 2 * frame.length, 2);
  await assert.rejects(cache('retry', defaultTts, 'test'), /offline/);
  assert.deepEqual(readdirSync(dir), []);
  await cache('retry', defaultTts, 'test');
  const text = '一'.repeat(3100);
  const full = { ...defaultTts, mode: 'full' as const };
  const ids = (await Promise.all([cache(text, full, 'test'), cache(text, full, 'test')])).map(result => result.id);
  assert.equal(calls, 4);
  assert.equal(ids[0], ids[1]);
  assert.deepEqual(readFileSync(join(dir, ids[0] + '.mp3')), Buffer.concat([frame, frame]));
  assert.deepEqual(readdirSync(dir), [ids[0] + '.mp3']);
  assert.equal((await cache(text, full, 'another key')).id, ids[0]);
  assert.equal(calls, 4);
  assert.notEqual((await cache(text, { ...full, voiceId: 'other' }, 'test')).id, ids[0]);
});

test('旧设置更新保留朗读偏好和独立密钥，只有显式读取才返回密钥，音频支持 Range', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-speech-'));
  const store = openStore(join(dir, 'test.db'));
  const hub = createHub(store, createAttachmentStore(store, dir), id => mindeckMcpFor('http://127.0.0.1:0/mcp', id), createPush(store));
  const app = Fastify();
  t.after(async () => { await app.close(); hub.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  await app.register(fastifyStatic, { root: dir, serve: false });
  registerTtsRoutes(app, store, () => hub.settings().tts, dir);
  const { tts, ...legacy } = hub.settings();
  const { mode, ...oldTts } = tts;
  assert.equal(mode, 'summary');
  store.setSettings({ ...legacy, tts: oldTts });
  assert.equal(hub.settings().tts.mode, 'summary');
  hub.updateSettings({ ...legacy, tts: { ...tts, mode: 'full', region: 'global', voiceId: 'custom', apiKey: 'unit-test-value' } });
  hub.updateSettings(legacy);
  assert.equal(store.getSettings()?.tts?.mode, 'full');
  assert.deepEqual(hub.settings().tts, { ...tts, mode: 'full', region: 'global', voiceId: 'custom', apiKeyConfigured: true });
  assert.ok(!JSON.stringify([hub.settings(), store.getSettings()]).includes('unit-test-value'));
  const reveal = await app.inject({ method: 'POST', url: '/api/settings/tts/reveal-key' });
  assert.equal(reveal.headers['cache-control'], 'no-store');
  assert.deepEqual(reveal.json(), { apiKey: 'unit-test-value' });
  const request = { method: 'POST' as const, url: '/api/tts', payload: { source: 'room', roomId: 'global', topicId: 'global', entrySeq: 1 } };
  store.appendRoomEntry('global', 'user', { text: 'private', attachments: [] });
  assert.equal((await app.inject(request)).statusCode, 404);
  const entry = store.appendRoomEntry('global', 'assistant', { text: '![image](a)', messageId: 'a', costUsd: null, durationMs: null });
  assert.equal((await app.inject({ ...request, payload: { ...request.payload, entrySeq: entry.seq } })).statusCode, 400);
  // 播放条和自动队列都只提交消息引用。长消息必须使用已保存的 Full text。
  const long = '直接朗读的正文。'.repeat(40);
  const full = store.appendRoomEntry('global', 'assistant', { text: long, messageId: 'full', costUsd: null, durationMs: null });
  const upstream = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.minimax.io/v1/t2a_v2');
    assert.equal(JSON.parse(String(init.body)).text, long);
    return Response.json({ base_resp: { status_code: 0 }, data: { audio: 'fffb98c0' } });
  });
  const result = await app.inject({ ...request, payload: { ...request.payload, entrySeq: full.seq } });
  assert.equal(result.statusCode, 200);
  assert.equal(result.json().mode, 'full');
  assert.equal(upstream.mock.callCount(), 1);
  hub.updateSettings({ ...legacy, tts: { ...tts, apiKey: '' } });
  assert.equal(hub.settings().tts.apiKeyConfigured, false);
  assert.equal((await app.inject(request)).statusCode, 412);
  const id = 'a'.repeat(64);
  writeFileSync(join(dir, id + '.mp3'), '0123456789');
  const url = '/api/tts/' + id + '/audio';
  const slice = await app.inject({ url, headers: { range: 'bytes=2-5' } });
  assert.equal(slice.statusCode, 206);
  assert.equal(slice.headers['content-type'], 'audio/mpeg');
  assert.equal(slice.headers['accept-ranges'], 'bytes');
  assert.equal(slice.headers['content-range'], 'bytes 2-5/10');
  assert.equal(slice.body, '2345');
  assert.equal((await app.inject({ url, headers: { range: 'bytes=-3' } })).body, '789');
  assert.equal((await app.inject({ url, headers: { range: 'bytes=11-' } })).statusCode, 416);
  assert.equal((await app.inject('/api/tts/no/audio')).statusCode, 400);
});

test('按清洗后的 250 个字符分流，双模式独立缓存，并发或重开缓存只调用一次摘要', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const short = '😀'.repeat(249);
  const long = short + '。';
  const chat = t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.minimax.io/v1/chat/completions');
    const body = JSON.parse(String(init.body));
    assert.equal(body.model, 'MiniMax-M3.1-Flash');
    assert.equal(body.reasoning_effort, 'low');
    assert.equal(body.messages[1].content, long);
    return Response.json({ choices: [{ message: { reasoning_content: 'hidden', content: '<think>skip</think> **口语稿**' } }] });
  });
  const spoken: string[] = [];
  const generate = async (text: string) => { spoken.push(text); return Buffer.from([255, 251, 152, 192]); };
  const cache = createTtsCache(dir, generate);
  const prefs = { ...defaultTts, region: 'global' as const };
  const brief = await cache('![](ignored-url)' + short, prefs, 'test');
  assert.deepEqual(brief, { id: brief.id, mode: 'full', canSummarize: false, summarized: false, fallback: false });
  assert.equal(chat.mock.callCount(), 0);
  const [summary, concurrent] = await Promise.all([cache(long, prefs, 'test'), cache(long, prefs, 'test')]);
  assert.deepEqual(summary, { id: summary.id, mode: 'summary', canSummarize: true, summarized: true, fallback: false });
  assert.deepEqual(concurrent, summary);
  const fullPrefs = { ...prefs, mode: 'full' as const };
  const full = await cache(long, fullPrefs, 'test');
  assert.deepEqual(full, { id: full.id, mode: 'full', canSummarize: true, summarized: false, fallback: false });
  assert.notEqual(full.id, summary.id);
  const reopened = createTtsCache(dir, generate);
  assert.deepEqual(await reopened(long, fullPrefs, 'test'), full);
  assert.deepEqual(await reopened(long, prefs, 'test'), summary);
  assert.equal(chat.mock.callCount(), 1);
  assert.deepEqual(spoken, [short, '口语稿', long]);
});

test('摘要超时、上游失败、空正文或只有思考时复用原文，恢复后可重试摘要', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mindeck-summary-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const text = '原文'.repeat(130);
  let failure = '';
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    assert.equal(ms, 12_000);
    return timeout(5);
  });
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(url, 'https://api.minimax.cn/v1/chat/completions');
    if (failure === 'timeout') {
      await new Promise((_, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason)));
    }
    if (failure === 'http') return new Response(null, { status: 503 });
    return Response.json({ choices: [{ message: { reasoning_content: 'hidden', content: failure } }] });
  });
  const spoken: string[] = [];
  const warnings: string[] = [];
  const cache = createTtsCache(dir, async value => {
    spoken.push(value);
    return Buffer.from([255, 251, 152, 192]);
  }, undefined, undefined, message => warnings.push(message));
  let fullId = '';
  for (failure of ['timeout', 'http', '', '<think>内部思考</think>', '<think>未闭合']) {
    const result = await cache(text, defaultTts, 'test');
    fullId ||= result.id;
    assert.deepEqual(result, { id: fullId, mode: 'full', canSummarize: true, summarized: false, fallback: true });
  }
  assert.equal(warnings.length, 5);
  failure = '恢复后的摘要';
  const recovered = await cache(text, defaultTts, 'test');
  assert.equal(recovered.summarized, true);
  assert.notEqual(recovered.id, fullId);
  assert.deepEqual(spoken, [text, '恢复后的摘要']);
});
