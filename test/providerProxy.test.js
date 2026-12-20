import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  openaiToAnthropic, anthropicToOpenai,
  openaiToGoogle, googleToOpenai, fetchProviderModels, forwardChatCompletion,
  parseMessageLimitError, compactMessages,
} from '../src/providerProxy.js';

function fakeRes() {
  return {
    statusCode: 200, body: null, headersSent: false,
    setHeader() {}, write() {}, end() {},
    json(o) { this.body = o; },
    status(c) { this.statusCode = c; return this; },
  };
}

test('fetchProviderModels: openai /models', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert.match(String(url), /\/v1\/models$/);
    assert.equal(opts.headers.Authorization, 'Bearer k');
    return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] }); } };
  };
  try { assert.deepEqual(await fetchProviderModels({ type: 'openai', base_url: 'https://x.com/v1', api_key: 'k' }), ['a', 'b']); }
  finally { globalThis.fetch = real; }
});

test('fetchProviderModels: google 去 models/ 前缀', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/v1beta\/models$/);
    return { ok: true, status: 200, async text() { return JSON.stringify({ models: [{ name: 'models/gemini-2.0-flash' }] }); } };
  };
  try { assert.deepEqual(await fetchProviderModels({ type: 'google', base_url: 'https://generativelanguage.googleapis.com', api_key: 'k' }), ['gemini-2.0-flash']); }
  finally { globalThis.fetch = real; }
});

test('fetchProviderModels: 非 2xx 抛错', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 401, async text() { return 'unauthorized'; } });
  try { await assert.rejects(() => fetchProviderModels({ type: 'openai', base_url: 'https://x.com/v1', api_key: 'k' }), /401/); }
  finally { globalThis.fetch = real; }
});

test('openaiToAnthropic: system 抽出、role 映射、max_tokens 默认', () => {
  const out = openaiToAnthropic({
    model: 'claude-3-5-sonnet',
    messages: [
      { role: 'system', content: 'be nice' },
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
      { role: 'user', content: [{ type: 'text', text: 'again' }] },
    ],
  });
  assert.equal(out.system, 'be nice');
  assert.equal(out.max_tokens, 4096);
  assert.deepEqual(out.messages.map((m) => m.role), ['user', 'assistant', 'user']);
  assert.equal(out.messages[2].content, 'again');
});

test('anthropicToOpenai: 文本与 usage/finish 映射', () => {
  const o = anthropicToOpenai({
    id: 'msg_1',
    content: [{ type: 'text', text: 'world' }],
    usage: { input_tokens: 10, output_tokens: 5 },
    stop_reason: 'max_tokens',
  }, 'claude-3-5-sonnet');
  assert.equal(o.object, 'chat.completion');
  assert.equal(o.choices[0].message.content, 'world');
  assert.equal(o.choices[0].finish_reason, 'length');
  assert.equal(o.usage.total_tokens, 15);
});

test('openaiToGoogle: contents/systemInstruction/generationConfig', () => {
  const out = openaiToGoogle({
    model: 'gemini-2.0-flash',
    messages: [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
    ],
    temperature: 0.2,
    max_tokens: 256,
  });
  assert.equal(out.systemInstruction.parts[0].text, 'sys');
  assert.deepEqual(out.contents.map((c) => c.role), ['user', 'model']);
  assert.equal(out.generationConfig.temperature, 0.2);
  assert.equal(out.generationConfig.maxOutputTokens, 256);
});

test('googleToOpenai: 文本/usage/finish 映射', () => {
  const o = googleToOpenai({
    candidates: [{ content: { parts: [{ text: 'ans' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
  }, 'gemini-2.0-flash');
  assert.equal(o.choices[0].message.content, 'ans');
  assert.equal(o.choices[0].finish_reason, 'stop');
  assert.equal(o.usage.total_tokens, 7);
});

test('forwardChatCompletion: 多个 Key 自动轮询（每次请求换一个）', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push(opts.headers.Authorization);
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: 'x' } }] }; } };
  };
  const p = { id: 'rr-p1', type: 'openai', base_url: 'https://x.com/v1', api_keys: ['k1', 'k2', 'k3'] };
  try {
    for (let i = 0; i < 4; i++) await forwardChatCompletion(p, { model: 'm', messages: [] }, fakeRes());
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2', 'Bearer k3', 'Bearer k1']);
  } finally { globalThis.fetch = real; }
});

test('forwardChatCompletion: 某个 Key 被拒(401)自动换下一个 Key 成功', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push(opts.headers.Authorization);
    if (opts.headers.Authorization === 'Bearer k1') return { ok: false, status: 401, async text() { return 'bad key'; } };
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: 'ok' } }] }; } };
  };
  const p = { id: 'rr-p2', type: 'openai', base_url: 'https://x.com/v1', api_keys: ['k1', 'k2'] };
  const res = fakeRes();
  try {
    await forwardChatCompletion(p, { model: 'm', messages: [] }, res);
    assert.deepEqual(seen, ['Bearer k1', 'Bearer k2'], '应先试 k1 失败再试 k2');
    assert.equal(res.statusCode, 200);
  } finally { globalThis.fetch = real; }
});

test('forwardChatCompletion: 全部 Key 都失败时透传上游错误码', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push(opts.headers.Authorization);
    return { ok: false, status: 429, async text() { return 'rate limited'; } };
  };
  const p = { id: 'rr-p3', type: 'openai', base_url: 'https://x.com/v1', api_keys: ['k1', 'k2'] };
  const res = fakeRes();
  try {
    await forwardChatCompletion(p, { model: 'm', messages: [] }, res);
    assert.equal(seen.length, 2, '两个 Key 都试过');
    assert.equal(res.statusCode, 429);
    assert.match(res.body.error.message, /429/);
  } finally { globalThis.fetch = real; }
});

test('fetchProviderModels: 多 Key 时换 Key 重试', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push(opts.headers.Authorization);
    if (opts.headers.Authorization === 'Bearer bad') return { ok: false, status: 403, async text() { return 'forbidden'; } };
    return { ok: true, status: 200, async text() { return JSON.stringify({ data: [{ id: 'a' }] }); } };
  };
  try {
    assert.deepEqual(await fetchProviderModels({ type: 'openai', base_url: 'https://x.com/v1', api_key: 'bad\ngood' }), ['a']);
    assert.deepEqual(seen, ['Bearer bad', 'Bearer good']);
  } finally { globalThis.fetch = real; }
});

test('forwardChatCompletion: anthropic 用 x-api-key 轮询并翻译响应', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push({ url, key: opts.headers['x-api-key'], ver: opts.headers['anthropic-version'], payload: JSON.parse(opts.body) });
    return { ok: true, status: 200, async json() { return { id: 'msg_1', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 2, output_tokens: 3 }, stop_reason: 'end_turn' }; } };
  };
  const p = { id: 'rr-anth', type: 'anthropic', base_url: 'https://api.anthropic.com/v1', api_keys: ['a1', 'a2'] };
  const r1 = fakeRes(); const r2 = fakeRes();
  try {
    await forwardChatCompletion(p, { model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'q' }] }, r1);
    await forwardChatCompletion(p, { model: 'claude-3-5-sonnet', messages: [{ role: 'user', content: 'q' }] }, r2);
    assert.equal(seen[0].url, 'https://api.anthropic.com/v1/messages');
    assert.equal(seen[0].ver, '2023-06-01');
    assert.equal(seen[0].key, 'a1');
    assert.equal(seen[1].key, 'a2', '第二次应换下一个 Key');
    assert.equal(seen[0].payload.model, 'claude-3-5-sonnet');
    assert.equal(r1.body.object, 'chat.completion');
    assert.equal(r1.body.choices[0].message.content, 'hi');
  } finally { globalThis.fetch = real; }
});

test('forwardChatCompletion: google 用 x-goog-api-key 与 generateContent 端点', async () => {
  const real = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, opts) => {
    seen.push({ url, key: opts.headers['x-goog-api-key'] });
    return { ok: true, status: 200, async json() { return { candidates: [{ content: { parts: [{ text: 'yo' }] }, finishReason: 'STOP' }], usageMetadata: { totalTokenCount: 5 } }; } };
  };
  const p = { id: 'rr-g', type: 'google', base_url: 'https://generativelanguage.googleapis.com', api_keys: ['g1'] };
  const res = fakeRes();
  try {
    await forwardChatCompletion(p, { model: 'gemini-2.0-flash', messages: [{ role: 'user', content: 'q' }] }, res);
    assert.match(seen[0].url, /\/v1beta\/models\/gemini-2\.0-flash:generateContent$/);
    assert.equal(seen[0].key, 'g1');
    assert.equal(res.body.choices[0].message.content, 'yo');
  } finally { globalThis.fetch = real; }
});

test('parseMessageLimitError: 识别常见消息数上限并排除 token/context 错误', () => {
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"Too many messages (max 100)","type":"invalid_request","code":400}}', 105),
    100,
  );
  assert.equal(
    parseMessageLimitError(422, '{"detail":[{"type":"too_long","loc":["body","messages"],"msg":"List should have at most 60 items after validation, not 65","ctx":{"max_length":60}}]}', 65),
    60,
  );
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"消息数量超过上限（最多 50 条）"}}', 80),
    50,
  );
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"Too many messages in conversation"}}', 100),
    50,
  );
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"Too many messages (max 120)"}}', 100),
    80,
  );
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"This model\'s maximum context length is 8192 tokens"}}', 120),
    null,
  );
  assert.equal(
    parseMessageLimitError(400, '{"error":{"message":"max_tokens limit exceeded for messages"}}', 120),
    null,
  );
  assert.equal(
    parseMessageLimitError(500, '{"error":{"message":"Too many messages (max 100)"}}', 120),
    null,
  );
});

test('compactMessages: 保留 system 与近期对话，不修改原数组', () => {
  const short = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'yo' }];
  assert.equal(compactMessages(short, 5), short);

  const msgs = [
    { role: 'system', content: 'You are helpful.' },
    { role: 'user', content: 'turn 1' },
    { role: 'assistant', content: 'reply 1' },
    { role: 'user', content: 'turn 2' },
    { role: 'assistant', content: 'reply 2' },
    { role: 'user', content: 'turn 3' },
  ];
  const snapshot = structuredClone(msgs);
  const out = compactMessages(msgs, 4);
  assert.deepEqual(msgs, snapshot, '不应修改原消息数组');
  assert.ok(out.length <= 4, `实际长度 ${out.length}`);
  assert.deepEqual(out[0], { role: 'system', content: 'You are helpful.' });
  assert.match(out[1].content, /turn 1/);
  assert.match(out[1].content, /reply 1/);
  assert.match(out[1].content, /turn 2/);
  assert.deepEqual(out.at(-1), { role: 'user', content: 'turn 3' });
});

test('compactMessages: 不拆散 tool_calls 与 tool 响应，保留多模态图片，处理极端上限', () => {
  const withTool = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old 1' },
    { role: 'assistant', content: 'old 2' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'lookup', arguments: '{"q":"a"}' } }] },
    { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    { role: 'assistant', content: 'done' },
  ];
  const toolOut = compactMessages(withTool, 4);
  assert.ok(toolOut.length <= 4);
  assert.equal(toolOut[0].role, 'system');
  assert.notEqual(toolOut[1].role, 'tool');
  assert.notEqual(toolOut[2].role, 'tool', '不能以孤立 tool 消息作为保留尾部起点');

  const multiModal = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: 'old q' },
    { role: 'assistant', content: 'old a' },
    { role: 'user', content: [{ type: 'text', text: 'check' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } }] },
    { role: 'assistant', content: 'latest' },
  ];
  const mmOut = compactMessages(multiModal, 4);
  assert.ok(mmOut.length <= 4);
  assert.ok(Array.isArray(mmOut[1].content));
  assert.match(mmOut[1].content[0].text, /old q/);
  assert.deepEqual(mmOut[1].content[2], { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } });

  const oneOut = compactMessages(multiModal, 1);
  assert.equal(oneOut.length, 1);
  assert.equal(oneOut[0].role, 'user');
  assert.match(oneOut[0].content, /old q/);
  assert.match(oneOut[0].content, /latest/);

  const multiSys = [
    { role: 'system', content: 's1' },
    { role: 'developer', content: 's2' },
    { role: 'system', content: 's3' },
    { role: 'user', content: 'u1' },
    { role: 'assistant', content: 'a1' },
  ];
  const sysOut = compactMessages(multiSys, 3);
  assert.ok(sysOut.length <= 3);
  assert.equal(sysOut[0].role, 'system');
  assert.match(sysOut[0].content, /s1[\s\S]*s2[\s\S]*s3/);
});

test('forwardChatCompletion: 上游返回 max 100 时用同一 Key 压缩重试并缓存上限', async () => {
  const real = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const payload = JSON.parse(opts.body);
    calls.push({ key: opts.headers.Authorization, count: payload.messages.length, payload });
    if (payload.messages.length > 100) {
      return {
        ok: false,
        status: 400,
        async text() { return '{"error":{"message":"Too many messages (max 100)","type":"invalid_request","code":400}}'; },
      };
    }
    return { ok: true, status: 200, async json() { return { choices: [{ message: { content: 'recovered' } }] }; } };
  };
  const p = { id: 'limit-p1', type: 'openai', base_url: 'https://limit-test-1.example/v1', api_keys: ['k1', 'k2'] };
  const makeMsgs = (n) => [
    { role: 'system', content: 'sys prompt' },
    ...Array.from({ length: n - 1 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg ${i}` })),
  ];
  try {
    const r1 = fakeRes();
    await forwardChatCompletion(p, { model: 'm-limit', messages: makeMsgs(105) }, r1);
    assert.equal(r1.statusCode, 200);
    assert.equal(r1.body.choices[0].message.content, 'recovered');
    assert.equal(calls.length, 2, '首次失败后应压缩并重试一次');
    assert.equal(calls[0].count, 105);
    assert.ok(calls[1].count <= 100, `重试消息数应 <= 100，实际 ${calls[1].count}`);
    assert.equal(calls[1].key, calls[0].key, '应使用同一个 Key 重试');
    assert.equal(calls[1].payload.messages[0].content, 'sys prompt');

    calls.length = 0;
    const r2 = fakeRes();
    await forwardChatCompletion(p, { model: 'm-limit', messages: makeMsgs(110) }, r2);
    assert.equal(r2.statusCode, 200);
    assert.equal(calls.length, 1, '后续请求应命中缓存上限直接预压缩');
    assert.ok(calls[0].count <= 100, `预压缩消息数应 <= 100，实际 ${calls[0].count}`);
  } finally { globalThis.fetch = real; }
});

test('forwardChatCompletion: 非消息上限的 400 错误不重试', async () => {
  const real = globalThis.fetch;
  let fetchCount = 0;
  globalThis.fetch = async () => {
    fetchCount++;
    return {
      ok: false,
      status: 400,
      async text() { return '{"error":{"message":"Invalid model parameter","type":"invalid_request","code":400}}'; },
    };
  };
  const p = { id: 'limit-p2', type: 'openai', base_url: 'https://limit-test-2.example/v1', api_keys: ['k1', 'k2'] };
  const res = fakeRes();
  try {
    await forwardChatCompletion(p, { model: 'm', messages: [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'ok' }] }, res);
    assert.equal(fetchCount, 1);
    assert.equal(res.statusCode, 400);
    assert.match(res.body.error.message, /Invalid model parameter/);
  } finally { globalThis.fetch = real; }
});
