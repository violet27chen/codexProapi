import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 端到端校验 index.js 的路由接线：WorkBuddy OAuth、账号管理、模型列表、对话转发
const dataDir = mkdtempSync(join(tmpdir(), 'codex-proapi-wb-routes-'));
process.env.CODEX_DATA_DIR = dataDir;
process.env.CODEX_ACCOUNTS_FILE = join(dataDir, 'accounts.json');
delete process.env.ADMIN_PASSWORD;

function sendJson(res, status, obj) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(obj));
}

function sendSSE(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${JSON.stringify(event)}\n\n`);
  res.end('data: [DONE]\n\n');
}

const upstream = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.method === 'POST' && req.url.startsWith('/v2/plugin/auth/state')) {
      return sendJson(res, 200, { code: 0, data: { state: 'route-state', authUrl: 'https://www.codebuddy.cn/login?state=route-state' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/v2/plugin/auth/token')) {
      return sendJson(res, 200, { code: 0, data: { accessToken: 'route-at', refreshToken: 'route-rt', expiresIn: 7200, domain: 'www.codebuddy.cn' } });
    }
    if (req.method === 'GET' && req.url === '/v2/plugin/account') {
      return sendJson(res, 200, { code: 0, data: { uid: 'route-uid', nickname: '路由测试', enterpriseId: '' } });
    }
    if (req.method === 'GET' && req.url === '/v3/config') {
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [{ id: 'glm-5.4', name: 'GLM 5.4', maxInputTokens: 131072, maxOutputTokens: 8192 }],
          agents: [{ name: 'cli', models: ['glm-5.4'] }],
        },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/chat/completions') {
      const payload = JSON.parse(body);
      assert.equal(payload.model, 'glm-5.4');
      assert.equal(payload.stream, true);
      return sendSSE(res, [
        { id: 'route-cmpl', choices: [{ index: 0, delta: { role: 'assistant', content: '来自 WorkBuddy 的回复' } }] },
        { id: 'route-cmpl', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'route-cmpl', choices: [], usage: { prompt_tokens: 6, completion_tokens: 4, total_tokens: 10 } },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
});

await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
process.env.WORKBUDDY_CN_BASE = upstreamUrl;
process.env.WORKBUDDY_CN_CHAT_BASE = upstreamUrl;
process.env.WORKBUDDY_CN_BILLING_BASE = upstreamUrl;

const { app } = await import('../src/index.js');
const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const baseUrl = `http://127.0.0.1:${server.address().port}`;

async function api(path, options = {}) {
  const response = await fetch(baseUrl + path, {
    ...options,
    headers: { 'content-type': 'application/json', ...(options.headers || {}) },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: response.status, json, text };
}

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await new Promise((resolve) => upstream.close(resolve));
  rmSync(dataDir, { recursive: true, force: true });
});

test('通过管理路由完成 WorkBuddy 授权、模型发现、对话与账号管理', async () => {
  const started = await api('/api/workbuddy/oauth', { method: 'POST', body: { realm: 'cn' } });
  assert.equal(started.status, 200);
  assert.equal(started.json.ok, true);
  assert.equal(started.json.flow.status, 'waiting');
  assert.equal(started.json.flow.auth_url, 'https://www.codebuddy.cn/login?state=route-state');
  const flowId = started.json.flow.id;

  const polled = await api(`/api/workbuddy/oauth/${encodeURIComponent(flowId)}`);
  assert.equal(polled.status, 200);
  assert.equal(polled.json.flow.status, 'complete');
  assert.equal(polled.json.flow.uid, 'route-uid');

  const accounts = await api('/api/accounts');
  const wbAccount = accounts.json.accounts.find((a) => a.type === 'workbuddy');
  assert.ok(wbAccount);
  assert.equal(wbAccount.uid, 'route-uid');
  assert.equal(wbAccount.realm, 'cn');
  assert.equal(wbAccount.activationPending, false);

  const models = await api('/v1/models');
  assert.ok(models.json.data.some((m) => m.id === 'cn:glm-5.4' && m.owned_by === 'workbuddy'));

  const status = await api('/api/models');
  assert.ok(status.json.models.some((m) => m.id === 'cn:glm-5.4' && m.source === 'workbuddy' && m.available === true));
  assert.deepEqual(status.json.workbuddyCatalogErrors, []);

  const health = await api('/api/accounts/health');
  const wbHealth = health.json.accounts.find((a) => a.accountId === 'route-uid');
  assert.ok(wbHealth);
  assert.equal(wbHealth.healthy, true);

  const chat = await api('/v1/chat/completions', {
    method: 'POST',
    body: { model: 'cn:glm-5.4', stream: false, messages: [{ role: 'user', content: '你好' }] },
  });
  assert.equal(chat.status, 200);
  assert.equal(chat.json.object, 'chat.completion');
  assert.equal(chat.json.model, 'cn:glm-5.4');
  assert.equal(chat.json.choices[0].message.content, '来自 WorkBuddy 的回复');
  assert.equal(chat.json.usage.total_tokens, 10);

  const responses = await api('/v1/responses', {
    method: 'POST',
    body: { model: 'cn:glm-5.4', input: '你好', stream: false },
  });
  assert.equal(responses.status, 200);
  assert.equal(responses.json.object, 'response');
  assert.equal(responses.json.output[0].content[0].text, '来自 WorkBuddy 的回复');

  const messages = await api('/v1/messages', {
    method: 'POST',
    body: { model: 'cn:glm-5.4', max_tokens: 64, messages: [{ role: 'user', content: '你好' }] },
  });
  assert.equal(messages.status, 200);
  assert.equal(messages.json.choices[0].message.content, '来自 WorkBuddy 的回复');

  const usage = await api('/api/usage');
  const wbUsage = usage.json.accounts.find((u) => u.index === wbAccount.index);
  assert.ok(wbUsage);
  assert.equal(wbUsage.type, 'workbuddy');
  assert.ok(wbUsage.used_tokens >= 30); // 三次请求累计

  // 修改账号名称（WorkBuddy 账号的 PUT 只接受名称/代理，忽略 token 字段）
  const edited = await api(`/api/accounts/${wbAccount.index}`, {
    method: 'PUT',
    body: { name: '改名后的 WorkBuddy', access_token: 'ignored' },
  });
  assert.equal(edited.status, 200);
  const afterEdit = (await api('/api/accounts')).json.accounts.find((a) => a.index === wbAccount.index);
  assert.equal(afterEdit.name, '改名后的 WorkBuddy');
  assert.equal(afterEdit.proxy, null);

  // 屏蔽 → 模型目录不再包含该账号模型；解除屏蔽恢复
  await api(`/api/accounts/${wbAccount.index}/blocked`, { method: 'PUT', body: { blocked: true } });
  assert.equal((await api('/api/models')).json.models.some((m) => m.source === 'workbuddy'), false);
  await api(`/api/accounts/${wbAccount.index}/blocked`, { method: 'PUT', body: { blocked: false } });
  assert.equal((await api('/api/models')).json.models.some((m) => m.source === 'workbuddy'), true);

  // 删除账号
  const deleted = await api(`/api/accounts/${wbAccount.index}`, { method: 'DELETE' });
  assert.equal(deleted.json.ok, true);
  assert.equal((await api('/api/accounts')).json.accounts.length, 0);
  assert.equal((await api('/v1/models')).json.data.some((m) => m.owned_by === 'workbuddy'), false);

  // 流程取消接口
  const cancelled = await api(`/api/workbuddy/oauth/${encodeURIComponent(flowId)}`, { method: 'DELETE' });
  assert.equal(cancelled.json.ok, true);
});
