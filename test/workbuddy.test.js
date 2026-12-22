import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dataDir = mkdtempSync(join(tmpdir(), 'codex-proapi-wb-'));
process.env.CODEX_DATA_DIR = dataDir;
process.env.CODEX_ACCOUNTS_FILE = join(dataDir, 'accounts.json');

const wb = await import('../src/workbuddy.js');
const accounts = await import('../src/accounts.js');
const { refreshAllAccounts } = await import('../src/tokenAutoRefresh.js');

const FUTURE = Math.floor(Date.now() / 1000) + 7200;

function resetAccounts() {
  rmSync(process.env.CODEX_ACCOUNTS_FILE, { force: true });
}

function setCnEnv(base) {
  process.env.WORKBUDDY_CN_BASE = base;
  process.env.WORKBUDDY_CN_CHAT_BASE = base;
  process.env.WORKBUDDY_CN_BILLING_BASE = base;
}

function setGlobalEnv(base) {
  process.env.WORKBUDDY_GLOBAL_BASE = base;
  process.env.WORKBUDDY_GLOBAL_CHAT_BASE = base;
  process.env.WORKBUDDY_GLOBAL_BILLING_BASE = base;
}

async function startMock(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    try {
      await handler(record, res);
    } catch (error) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: error.message }));
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function sendJson(res, status, obj, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(obj));
}

function sendSSE(res, events) {
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  for (const event of events) res.write(`data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`);
  res.end('data: [DONE]\n\n');
}

function mockRes() {
  const headers = {};
  return {
    statusCode: 200,
    headersSent: false,
    locals: {},
    body: null,
    chunks: [],
    ended: false,
    setHeader(key, value) { headers[String(key).toLowerCase()] = value; },
    getHeader(key) { return headers[String(key).toLowerCase()]; },
    status(code) { this.statusCode = code; return this; },
    json(obj) { this.body = obj; this.headersSent = true; this.ended = true; return this; },
    write(chunk) { this.headersSent = true; this.chunks.push(String(chunk)); return true; },
    end() { this.ended = true; },
  };
}

function parseSSEChunks(chunks) {
  return chunks.join('').split('\n\n')
    .map((block) => block.trim())
    .filter((block) => block.startsWith('data: '))
    .map((block) => block.slice(6))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload));
}

// ── accounts 存储 ───────────────────────────────────────

test('WorkBuddy 账号存储：去重更新、与 Codex 账号共存、不进入 Codex 调度与导出', () => {
  resetAccounts();
  accounts.addAccount({ access_token: 'codex-access', account_id: 'codex-acc-1', refresh_token: 'codex-refresh' });
  const first = accounts.addWorkbuddyAccount({
    realm: 'cn',
    uid: 'wb-user-1',
    nickname: '小助手',
    enterprise_id: 'ent-1',
    access_token: 'wb-at-1',
    refresh_token: 'wb-rt-1',
    expires_at: FUTURE,
    domain: 'www.codebuddy.cn',
    activation_pending: true,
    proxy: 'http://127.0.0.1:7890',
    source: 'workbuddy_oauth',
  });
  assert.deepEqual(first, { ok: true, updated: false, duplicate: false, index: 1 });

  const second = accounts.addWorkbuddyAccount({
    realm: 'cn',
    uid: 'wb-user-1',
    access_token: 'wb-at-2',
    refresh_token: 'wb-rt-2',
    expires_at: FUTURE + 10,
    activation_pending: false,
  });
  assert.deepEqual(second, { ok: true, updated: true, duplicate: true, index: 1 });
  assert.throws(() => accounts.addWorkbuddyAccount({ realm: 'bad', uid: 'x', access_token: 'a' }), /请选择国内版或国际版/);
  assert.throws(() => accounts.addWorkbuddyAccount({ realm: 'cn', uid: 'bad uid', access_token: 'a' }), /账号 ID 无效/);

  const loaded = accounts.loadWorkbuddyAccounts();
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].index, 1);
  assert.equal(loaded[0].accessToken, 'wb-at-2');
  assert.equal(loaded[0].refreshToken, 'wb-rt-2');
  assert.equal(loaded[0].nickname, '小助手');
  assert.equal(loaded[0].enterpriseId, 'ent-1');
  assert.equal(loaded[0].proxyUrl, 'http://127.0.0.1:7890');
  assert.equal(loaded[0].activationPending, false);

  // Codex 账号池只包含 Codex 账号；导出不包含 WorkBuddy 账号的 refresh_token
  assert.deepEqual(accounts.loadAccountsForProxy().map((a) => a.accountId), ['codex-acc-1']);
  assert.deepEqual(accounts.exportAccounts(), ['codex-refresh']);

  const api = accounts.listAccountsForApi().accounts;
  assert.equal(api.length, 2);
  assert.equal(api[1].type, 'workbuddy');
  assert.equal(api[1].realm, 'cn');
  assert.equal(api[1].realmLabel, 'WorkBuddy 国内版');
  assert.equal(api[1].uid, 'wb-user-1');
  assert.equal(api[1].activationPending, false);
  assert.equal(api[0].type, 'codex');
  assert.equal(accounts.getAccountType(0), 'codex');
  assert.equal(accounts.getAccountType(1), 'workbuddy');

  accounts.updateWorkbuddyAccount(1, { activation_pending: true, domain: 'new.example' });
  assert.equal(accounts.loadWorkbuddyAccounts()[0].activationPending, true);
  assert.equal(accounts.loadWorkbuddyAccounts()[0].domain, 'new.example');
  assert.throws(() => accounts.updateWorkbuddyAccount(0, { name: 'x' }), /不是 WorkBuddy 账号/);
  assert.equal(accounts.loadWorkbuddyAccounts({ includeBlocked: true }).length, 1);
  accounts.setAccountBlocked(1, true);
  assert.equal(accounts.loadWorkbuddyAccounts().length, 0);
  assert.equal(accounts.loadWorkbuddyAccounts({ includeBlocked: true }).length, 1);
});

// ── OAuth（国内版）──────────────────────────────────────

test('国内版浏览器授权：state 校验、pending 判定、snake_case 凭据与 uid 回退', async (t) => {
  resetAccounts();
  let tokenCalls = 0;
  const mock = await startMock((req, res) => {
    if (req.method === 'POST' && req.url === '/v2/plugin/auth/state?platform=workbuddy') {
      assert.equal(req.headers.origin, 'https://www.codebuddy.cn');
      assert.equal(req.headers.accept, 'application/json');
      assert.match(req.headers['user-agent'], /CLI\/2\.63\.2 CodeBuddy\/2\.63\.2/);
      return sendJson(res, 200, { code: 0, data: { state: 'st-cn-1', authUrl: 'https://www.codebuddy.cn/login?state=st-cn-1' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/v2/plugin/auth/token?state=st-cn-1')) {
      tokenCalls++;
      if (tokenCalls === 1) return sendJson(res, 200, { code: 11217, msg: '11217:login ing...' });
      return sendJson(res, 200, {
        code: 0,
        data: { access_token: 'cn-at-1', refresh_token: 'cn-rt-1', expires_in: 3600, domain: 'www.codebuddy.cn' },
      });
    }
    if (req.method === 'GET' && req.url === '/v2/plugin/account') {
      assert.equal(req.headers.authorization, 'Bearer cn-at-1');
      assert.equal(req.headers['x-domain'], 'www.codebuddy.cn');
      return sendJson(res, 200, { code: 0, data: { userId: 'cn-user-1', nickname: '国内用户' } });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);

  const started = await wb.startWorkbuddyAuth('cn');
  assert.deepEqual(started, { state: 'st-cn-1', authUrl: 'https://www.codebuddy.cn/login?state=st-cn-1' });

  const pending = await wb.pollWorkbuddyAuth('cn', 'st-cn-1');
  assert.deepEqual(pending, { status: 'pending' });

  const ok = await wb.pollWorkbuddyAuth('cn', 'st-cn-1');
  assert.equal(ok.status, 'ok');
  assert.equal(ok.account.realm, 'cn');
  assert.equal(ok.account.uid, 'cn-user-1');
  assert.equal(ok.account.nickname, '国内用户');
  assert.equal(ok.account.accessToken, 'cn-at-1');
  assert.equal(ok.account.refreshToken, 'cn-rt-1');
  assert.equal(ok.account.domain, 'www.codebuddy.cn');
  assert.ok(ok.account.expiresAt > Math.floor(Date.now() / 1000) + 3000);
});

test('授权链接域名校验与非法参数拒绝', async (t) => {
  assert.equal(wb.validAuthorizationUrl('https://www.codebuddy.cn/login'), true);
  assert.equal(wb.validAuthorizationUrl('https://www.workbuddy.ai/oauth?x=1'), true);
  assert.equal(wb.validAuthorizationUrl('http://www.codebuddy.cn/login'), false);
  assert.equal(wb.validAuthorizationUrl('https://evil.com/login'), false);
  assert.equal(wb.validAuthorizationUrl('https://codebuddy.cn.evil.com/login'), false);
  assert.equal(wb.validAuthorizationUrl('https://user:pass@www.codebuddy.cn/login'), false);
  assert.equal(wb.validWorkbuddyUid('user_01.a-b'), true);
  assert.equal(wb.validWorkbuddyUid('../etc'), false);
  assert.equal(wb.validWorkbuddyUid(''), false);

  const mock = await startMock((req, res) => sendJson(res, 200, {
    code: 0,
    data: { state: 'st-bad', authUrl: 'https://evil.example.com/login' },
  }));
  t.after(() => mock.close());
  setCnEnv(mock.url);
  await assert.rejects(() => wb.startWorkbuddyAuth('cn'), /未返回授权链接/);
  await assert.rejects(() => wb.startWorkbuddyAuth('other'), /请选择国内版或国际版/);
});

test('国内版完整流程：开始 → 轮询 → 保存账号 → 刷新模型目录', async (t) => {
  resetAccounts();
  const mock = await startMock((req, res) => {
    if (req.method === 'POST' && req.url.startsWith('/v2/plugin/auth/state')) {
      return sendJson(res, 200, { code: 0, data: { state: 'st-flow-cn', authUrl: 'https://www.codebuddy.cn/login?state=st-flow-cn' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/v2/plugin/auth/token')) {
      return sendJson(res, 200, { code: 0, data: { accessToken: 'flow-at', refreshToken: 'flow-rt', expiresIn: 7200, domain: 'www.codebuddy.cn' } });
    }
    if (req.method === 'GET' && req.url === '/v2/plugin/account') {
      return sendJson(res, 200, { code: 0, data: { uid: 'flow-cn-uid', nickname: '流程用户', enterpriseId: 'ent-9' } });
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
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);

  const flow = wb.startWorkbuddyFlow('cn');
  const view = await wb.beginWorkbuddyFlow(flow.id);
  assert.equal(view.status, 'waiting');
  assert.equal(view.auth_url, 'https://www.codebuddy.cn/login?state=st-flow-cn');

  const done = await wb.pollWorkbuddyFlow(flow.id);
  assert.equal(done.status, 'complete');
  assert.equal(done.uid, 'flow-cn-uid');
  assert.equal(done.nickname, '流程用户');

  const stored = accounts.loadWorkbuddyAccounts();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].uid, 'flow-cn-uid');
  assert.equal(stored[0].enterpriseId, 'ent-9');
  assert.equal(stored[0].activationPending, false);
  assert.equal(stored[0].source, 'workbuddy_oauth');

  await assert.rejects(() => wb.pollWorkbuddyFlow(flow.id), /已过期/);
  assert.equal(wb.cancelWorkbuddyFlow(flow.id).ok, true);
  // 等待流程完成时触发的后台模型刷新结束，避免影响后续用例
  await wb.refreshWorkbuddyModels();
});

// ── OAuth（国际版：地区选择 + 试用激活）──────────────────

test('国际版完整流程：需要地区 → 提交地区 → 试用激活 → 完成', async (t) => {
  resetAccounts();
  let registered = false;
  let trialCalls = 0;
  let regionBody = null;
  const mock = await startMock((req, res) => {
    if (req.method === 'POST' && req.url === '/v2/plugin/auth/state?platform=CLI') {
      return sendJson(res, 200, { code: 0, data: { state: 'st-g-1', authUrl: 'https://www.workbuddy.ai/oauth?state=st-g-1' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/v2/plugin/auth/token')) {
      return sendJson(res, 200, { code: 0, data: { accessToken: 'g-at-1', refreshToken: 'g-rt-1', expiresIn: 7200, domain: 'www.workbuddy.ai' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/v2/plugin/login/account')) {
      assert.equal(req.headers.authorization, 'Bearer g-at-1');
      return sendJson(res, 200, { code: 0, data: { uid: 'global-user-1', nickname: 'Global User', enterpriseId: '' } });
    }
    if (req.method === 'GET' && req.url.startsWith('/auth/realms/copilot/overseas/user/register?userId=global-user-1')) {
      if (!registered) return sendJson(res, 200, { code: 500, msg: 'region required' });
      return sendJson(res, 200, { code: 200 });
    }
    if (req.method === 'POST' && req.url === '/billing/area/get-country-code') {
      assert.equal(req.body, JSON.stringify({ filterForbidden: 1 }));
      // data 为 JSON 字符串，且地区代码为小写 + 含不允许的地区
      return sendJson(res, 200, {
        code: 0,
        data: JSON.stringify({
          code: 0,
          data: {
            list: [
              { Code: '852', Name: '中国香港', EnName: 'Hong Kong', IOS2: 'hk' },
              { Code: '1', Name: '美国', EnName: 'United States', IOS2: 'US' },
              { Code: '65', Name: '新加坡', EnName: 'Singapore', IOS2: 'SG' },
            ],
          },
        }),
      });
    }
    if (req.method === 'POST' && req.url === '/console/login/account') {
      regionBody = JSON.parse(req.body);
      assert.equal(req.headers.authorization, 'Bearer g-at-1');
      registered = true;
      return sendJson(res, 200, { code: 0 });
    }
    if (req.method === 'POST' && req.url === '/billing/ide/trial') {
      trialCalls++;
      assert.equal(req.headers.authorization, 'Bearer g-at-1');
      assert.equal(req.headers['x-user-id'], 'global-user-1');
      return sendJson(res, 200, { code: 0 });
    }
    if (req.method === 'GET' && req.url === '/v3/config') {
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [{ id: 'gpt-5.6-sol', name: 'GPT 5.6 Sol', maxInputTokens: 200000, maxOutputTokens: 16384 }],
          agents: [{ name: 'cli', models: ['gpt-5.6-sol'] }],
        },
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setGlobalEnv(mock.url);

  const flow = wb.startWorkbuddyFlow('global');
  const view = await wb.beginWorkbuddyFlow(flow.id);
  assert.equal(view.realm, 'global');

  const needsRegion = await wb.pollWorkbuddyFlow(flow.id);
  assert.equal(needsRegion.status, 'needs_region');
  assert.deepEqual(needsRegion.countries.map((c) => c.ios2), ['HK', 'SG']);

  // 凭据已落盘但标记待激活
  let stored = accounts.loadWorkbuddyAccounts();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].activationPending, true);

  const done = await wb.completeWorkbuddyFlowRegion(flow.id, 'SG');
  assert.equal(done.status, 'complete');
  assert.deepEqual(regionBody, {
    attributes: { countryCode: ['65'], countryFullName: ['Singapore'], countryName: ['SG'] },
  });
  assert.equal(trialCalls, 1);
  stored = accounts.loadWorkbuddyAccounts();
  assert.equal(stored[0].activationPending, false);
  await wb.refreshWorkbuddyModels();
});

test('国际版试用激活幂等：14051 视为已领取，不抛错', async (t) => {
  resetAccounts();
  const mock = await startMock((req, res) => {
    if (req.url === '/billing/ide/trial') return sendJson(res, 200, { code: 14051, msg: 'already claimed' });
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setGlobalEnv(mock.url);
  const account = { realm: 'global', uid: 'trial-user', accessToken: 'at', refreshToken: 'rt' };
  assert.equal(await wb.claimWorkbuddyTrial(account), false);
  assert.equal(await wb.claimWorkbuddyTrial({ realm: 'cn', uid: 'cn', accessToken: 'at' }), false);

  const mock2 = await startMock((req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end('{"code": 14051, "msg": "already"}');
  });
  t.after(() => mock2.close());
  setGlobalEnv(mock2.url);
  assert.equal(await wb.claimWorkbuddyTrial(account), false);
});

// ── 模型目录 ─────────────────────────────────────────────

test('国内版模型目录：/v3/config 解析与过滤规则', async (t) => {
  resetAccounts();
  let failPrimary = false;
  const mock = await startMock((req, res) => {
    if (req.url === '/v3/config') {
      assert.equal(req.headers['x-user-id'], 'cat-cn-user');
      assert.equal(req.headers['x-enterprise-id'], 'ent-1');
      assert.equal(req.headers['x-tenant-id'], 'ent-1');
      assert.match(req.headers['user-agent'], /WorkBuddy\/5\.8\.3 WorkBuddy\/5\.8\.3 CLI\/2\.161\.0/);
      if (failPrimary) return sendJson(res, 500, { code: 500 });
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [
            { id: 'glm-5.4', name: 'GLM 5.4', maxInputTokens: 131072, maxOutputTokens: 8192, supportsImages: true, disabledMultimodal: true, reasoning: { supportedEfforts: ['low', 'high'], defaultEffort: 'high' } },
            { id: 'kimi-k2', name: 'Kimi K2', maxInputTokens: 128000, maxOutputTokens: 4096 },
            { id: 'disabled-model', maxInputTokens: 1000, maxOutputTokens: 1000, disabled: true },
            { id: 'nes-embed', maxInputTokens: 1000, maxOutputTokens: 1000 },
            { id: 'tiny-model', maxInputTokens: 1000, maxOutputTokens: 256 },
            { id: 'img-model', maxInputTokens: 1000, maxOutputTokens: 1000, tags: ['text-to-image'] },
            { id: 'auto', maxInputTokens: 1000, maxOutputTokens: 1000 },
            { id: 'default-model', maxInputTokens: 1000, maxOutputTokens: 1000 },
            { id: 'vision-ok', maxInputTokens: 1000, maxOutputTokens: 1000, supportsImages: true },
          ],
          agents: [{ name: 'cli', models: ['glm-5.4', 'glm-5.4', 'auto', 'default-model', 'disabled-model', 'nes-embed', 'tiny-model', 'img-model', 'kimi-k2', 'vision-ok'] }],
        },
      });
    }
    if (req.url === '/v2/enterprises/personal/models') {
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [{ id: 'fallback-model', maxInputTokens: 1000, maxOutputTokens: 1000 }],
          agents: [{ name: 'cli', models: ['fallback-model'] }],
        },
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);

  const account = {
    realm: 'cn', uid: 'cat-cn-user', accessToken: 'cat-at', refreshToken: 'cat-rt',
    expiresAt: FUTURE, enterpriseId: 'ent-1', domain: 'www.codebuddy.cn',
  };
  const models = await wb.fetchWorkbuddyModels(account);
  assert.deepEqual(models.map((m) => m.id), ['glm-5.4', 'kimi-k2', 'vision-ok']);
  assert.equal(models[0].supportsImages, false); // cn && disabledMultimodal
  assert.equal(models[2].supportsImages, true);
  assert.deepEqual(models[0].efforts, ['low', 'high']);
  assert.equal(models[0].defaultEffort, 'high');

  failPrimary = true;
  const fallback = await wb.fetchWorkbuddyModels(account);
  assert.deepEqual(fallback.map((m) => m.id), ['fallback-model']);
});

test('国际版模型目录：/v3/config 双通道合并 + 单通道降级 + 状态汇总', async (t) => {
  resetAccounts();
  let failCli = false;
  const uas = [];
  const mock = await startMock((req, res) => {
    if (req.url === '/v3/config') {
      assert.equal(req.headers.authorization, 'Bearer cat-g-at');
      assert.equal(req.headers['x-user-id'], 'cat-global-user');
      assert.equal(req.headers['x-product'], 'SaaS');
      assert.equal(req.headers['x-requested-with'], 'XMLHttpRequest');
      uas.push(req.headers['user-agent']);
      if (req.headers['user-agent'] === 'CLI/2.63.2 CodeBuddy/2.63.2') {
        if (failCli) return sendJson(res, 500, { code: 500 });
        return sendJson(res, 200, {
          code: 0,
          data: {
            models: [
              { id: 'gpt-5.6-sol', maxInputTokens: 200000, maxOutputTokens: 16384, supportsImages: true },
              { id: 'fast-model', maxInputTokens: 128000, maxOutputTokens: 8192 },
              { id: 'default-model', maxInputTokens: 128000, maxOutputTokens: 8192 },
            ],
            agents: [{ name: 'cli', models: ['gpt-5.6-sol', 'fast-model', 'default-model'] }],
          },
        });
      }
      assert.equal(req.headers['user-agent'], 'WorkBuddy/5.8.3');
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [
            { id: 'gpt-5.6-sol', maxInputTokens: 200000, maxOutputTokens: 16384, supportsImages: false },
            { id: 'max-model', maxInputTokens: 128000, maxOutputTokens: 8192 },
          ],
          agents: [{ name: 'cli', models: ['gpt-5.6-sol', 'max-model'] }],
        },
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setGlobalEnv(mock.url);

  accounts.addWorkbuddyAccount({
    realm: 'global', uid: 'cat-global-user', access_token: 'cat-g-at', refresh_token: 'cat-g-rt',
    expires_at: FUTURE, domain: 'www.workbuddy.ai',
  });
  wb.invalidateWorkbuddyModels();
  await wb.refreshWorkbuddyModels();

  const status = wb.getWorkbuddyModelsStatus();
  assert.deepEqual(status.models.map((m) => m.id), ['global:gpt-5.6-sol', 'global:fast-model', 'global:max-model']);
  assert.equal(status.models[0].source, 'workbuddy');
  assert.equal(status.models[0].provider, 'WorkBuddy 国际版');
  assert.equal(status.models[0].available, true);
  // 同名模型以 CLI 名册为准
  assert.equal(status.models[0].supportsImages, true);
  assert.deepEqual(status.errors, []);
  assert.deepEqual(wb.getWorkbuddyModelIds(), [
    { id: 'global:gpt-5.6-sol', owned_by: 'workbuddy' },
    { id: 'global:fast-model', owned_by: 'workbuddy' },
    { id: 'global:max-model', owned_by: 'workbuddy' },
  ]);
  assert.ok(uas.includes('CLI/2.63.2 CodeBuddy/2.63.2'));
  assert.ok(uas.includes('WorkBuddy/5.8.3'));

  // CLI 通道失败时降级为桌面端名册
  failCli = true;
  const fallback = await wb.fetchWorkbuddyModels({
    realm: 'global', uid: 'cat-global-user', accessToken: 'cat-g-at', refreshToken: 'cat-g-rt',
    expiresAt: FUTURE, domain: 'www.workbuddy.ai',
  });
  assert.deepEqual(fallback.map((m) => m.id), ['gpt-5.6-sol', 'max-model']);

  assert.deepEqual(wb.resolveWorkbuddyModel('cn:glm-5.4'), { realm: 'cn', model: 'glm-5.4' });
  assert.deepEqual(wb.resolveWorkbuddyModel('global:gpt-5.6-sol'), { realm: 'global', model: 'gpt-5.6-sol' });
  assert.equal(wb.resolveWorkbuddyModel('gpt-5.4'), null);
  assert.equal(wb.resolveWorkbuddyModel('provider/foo'), null);
});

// ── Chat 转发 ────────────────────────────────────────────

test('国内版 Chat 非流式：请求体归一化、SSE 聚合、用量记录', async (t) => {
  resetAccounts();
  let chatBody = null;
  let chatHeaders = null;
  const mock = await startMock((req, res) => {
    if (req.url === '/v3/config') {
      return sendJson(res, 200, {
        code: 0,
        data: {
          models: [{ id: 'glm-5.4', maxInputTokens: 131072, maxOutputTokens: 8192, reasoning: { supportedEfforts: ['low', 'high'] } }],
          agents: [{ name: 'cli', models: ['glm-5.4'] }],
        },
      });
    }
    if (req.method === 'POST' && req.url === '/v2/chat/completions') {
      chatBody = JSON.parse(req.body);
      chatHeaders = req.headers;
      return sendSSE(res, [
        { id: 'cmpl-1', model: 'glm-5.4', created: 1700000000, choices: [{ index: 0, delta: { role: 'assistant', content: '你' } }] },
        { id: 'cmpl-1', choices: [{ index: 0, delta: { content: '好' } }] },
        { id: 'cmpl-1', choices: [{ index: 0, delta: { reasoning_content: '思考' } }] },
        { id: 'cmpl-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'cmpl-1', choices: [], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);

  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'chat-cn-user', access_token: 'chat-at', refresh_token: 'chat-rt',
    expires_at: FUTURE, enterprise_id: 'ent-c', domain: 'www.codebuddy.cn',
  });
  wb.invalidateWorkbuddyModels();
  await wb.refreshWorkbuddyModels(); // 填充模型目录与 efforts 缓存

  const res = mockRes();
  const used = await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    stream: false,
    reasoning_effort: 'xhigh',
    tool_choice: { type: 'function', function: { name: 'get_weather' } },
    tools: [{ type: 'function', function: { name: 'get_weather', parameters: { type: 'object' } } }],
    messages: [
      { role: 'developer', content: '你是助手' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '旧调用', tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call-missing', content: '孤立结果' },
    ],
  }, res);

  assert.equal(used.uid, 'chat-cn-user');
  assert.equal(used.accountId, 'wb:cn:chat-cn-user');
  assert.equal(chatBody.model, 'glm-5.4');
  assert.equal(chatBody.stream, true);
  assert.deepEqual(chatBody.stream_options, { include_usage: true });
  assert.equal(chatBody.tool_choice, 'get_weather');
  assert.equal(chatBody.reasoning_effort, 'high'); // xhigh → 模型支持的最高档
  assert.equal(chatBody.messages[0].role, 'system');
  assert.equal(chatBody.messages.length, 3); // developer→system；孤儿 tool 消息被移除
  assert.equal(chatBody.messages[2].role, 'assistant');
  assert.equal(chatBody.messages[2].tool_calls, undefined); // 未配对 tool_calls 被移除
  assert.equal(chatHeaders.authorization, 'Bearer chat-at');
  assert.equal(chatHeaders['x-user-id'], 'chat-cn-user');
  assert.equal(chatHeaders['x-enterprise-id'], 'ent-c');
  assert.equal(chatHeaders['x-domain'], 'www.codebuddy.cn');
  assert.equal(chatHeaders['x-agent-purpose'], 'conversation');
  assert.equal(chatHeaders['x-ide-name'], 'WorkBuddy');
  assert.equal(chatHeaders['x-product'], 'WorkBuddy');
  assert.match(chatHeaders['x-conversation-request-id'], /^[0-9a-f]{32}$/);
  assert.equal(chatHeaders['x-codebuddy-request'], '1');

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.object, 'chat.completion');
  assert.equal(res.body.model, 'cn:glm-5.4');
  assert.equal(res.body.choices[0].message.content, '你好');
  assert.equal(res.body.choices[0].message.reasoning_content, '思考');
  assert.equal(res.body.choices[0].finish_reason, 'stop');
  assert.deepEqual(res.body.usage, { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 });
  assert.deepEqual(res.locals.gatewayUsage, { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 });
});

test('国内版 Chat 流式：工具调用合并、usage 独立帧、[DONE] 收尾', async (t) => {
  resetAccounts();
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      return sendSSE(res, [
        { id: 'cmpl-s', choices: [{ index: 0, delta: { role: 'assistant', content: '稍等' } }] },
        { id: 'cmpl-s', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'lookup', arguments: '{"q":' } }] } }] },
        { id: 'cmpl-s', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"x"}' } }] } }] },
        { id: 'cmpl-s', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        { id: 'cmpl-s', choices: [], usage: { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 } },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'stream-cn-user', access_token: 's-at', refresh_token: 's-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  const used = await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    stream: true,
    messages: [{ role: 'user', content: '查一下' }],
  }, res);
  assert.equal(used.uid, 'stream-cn-user');
  assert.equal(res.getHeader('content-type'), 'text/event-stream');
  const raw = res.chunks.join('');
  assert.match(raw, /data: \[DONE\]\n\n$/);
  const chunks = parseSSEChunks(res.chunks);
  assert.equal(chunks[0].object, 'chat.completion.chunk');
  assert.equal(chunks[0].model, 'cn:glm-5.4');
  assert.equal(chunks[0].choices[0].delta.role, 'assistant');
  assert.equal(chunks[0].choices[0].delta.content, '稍等');
  const toolChunk = chunks.find((c) => c.choices[0]?.delta?.tool_calls);
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.name, 'lookup');
  assert.equal(toolChunk.choices[0].delta.tool_calls[0].function.arguments, '{"q":');
  const finishChunk = chunks.find((c) => c.choices[0]?.finish_reason);
  assert.equal(finishChunk.choices[0].finish_reason, 'tool_calls');
  const usageChunk = chunks[chunks.length - 1];
  assert.deepEqual(usageChunk.choices, []);
  assert.deepEqual(usageChunk.usage, { prompt_tokens: 7, completion_tokens: 5, total_tokens: 12 });
});

test('非流式工具调用聚合与 length 截断丢弃残缺参数', async (t) => {
  resetAccounts();
  let call = 0;
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      call++;
      if (call === 1) {
        return sendSSE(res, [
          { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"a":' } }] } }] },
          { id: 'c1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] } }] },
          { id: 'c1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
        ]);
      }
      return sendSSE(res, [
        { id: 'c2', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_2', type: 'function', function: { name: 'lookup', arguments: '{"a":' } }] } }] },
        { id: 'c2', choices: [{ index: 0, delta: {}, finish_reason: 'length' }] },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'tool-cn-user', access_token: 't-at', refresh_token: 't-rt', expires_at: FUTURE,
  });

  const res1 = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, res1);
  assert.equal(res1.body.choices[0].finish_reason, 'tool_calls');
  assert.equal(res1.body.choices[0].message.content, null);
  assert.equal(res1.body.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
  assert.equal(res1.body.choices[0].message.tool_calls[0].id, 'call_1');

  const res2 = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, res2);
  assert.equal(res2.body.choices[0].finish_reason, 'length');
  assert.equal(res2.body.choices[0].message.tool_calls, undefined);
});

test('Responses 格式：非流式与流式事件转换', async (t) => {
  resetAccounts();
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      return sendSSE(res, [
        { id: 'cmpl-r', model: 'glm-5.4', created: 1700000001, choices: [{ index: 0, delta: { role: 'assistant', content: '答案' } }] },
        { id: 'cmpl-r', choices: [{ index: 0, delta: { content: '是 42' } }] },
        { id: 'cmpl-r', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
        { id: 'cmpl-r', choices: [], usage: { prompt_tokens: 4, completion_tokens: 6, total_tokens: 10 } },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'resp-cn-user', access_token: 'r-at', refresh_token: 'r-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    messages: [{ role: 'user', content: '问题' }],
    tools: [],
  }, res, { responseFormat: 'response' });
  assert.equal(res.body.object, 'response');
  assert.equal(res.body.model, 'cn:glm-5.4');
  assert.equal(res.body.status, 'completed');
  assert.equal(res.body.output[0].content[0].text, '答案是 42');
  assert.equal(res.body.usage.input_tokens, 4);
  assert.equal(res.body.usage.output_tokens, 6);

  const streamRes = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    stream: true,
    messages: [{ role: 'user', content: '问题' }],
  }, streamRes, { responseFormat: 'response' });
  const raw = streamRes.chunks.join('');
  assert.match(raw, /event: response.created/);
  assert.match(raw, /event: response.output_text\.delta/);
  assert.match(raw, /"delta":"答案"/);
  assert.match(raw, /event: response.completed/);
  assert.match(raw, /"text":"答案是 42"/);
});

test('401 自动刷新 Token 并重试；刷新请求头符合渠道要求', async (t) => {
  resetAccounts();
  let chatCalls = 0;
  let refreshReq = null;
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      chatCalls++;
      if (req.headers.authorization === 'Bearer old-at') {
        return sendJson(res, 401, { error: 'unauthorized' });
      }
      return sendSSE(res, [
        { id: 'c-ok', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' } }] },
        { id: 'c-ok', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    }
    if (req.url === '/v2/plugin/auth/token/refresh') {
      refreshReq = req;
      return sendJson(res, 200, {
        code: 0,
        data: { accessToken: 'new-at', refreshToken: 'new-rt', expiresIn: 3600, domain: 'www.codebuddy.cn' },
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'refresh-cn-user', access_token: 'old-at', refresh_token: 'old-rt',
    expires_at: FUTURE, enterprise_id: 'ent-r', domain: 'www.codebuddy.cn',
  });

  const res = mockRes();
  const used = await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    messages: [{ role: 'user', content: 'hi' }],
  }, res);
  assert.equal(used.uid, 'refresh-cn-user');
  assert.equal(chatCalls, 2);
  assert.ok(refreshReq);
  assert.equal(refreshReq.headers['x-refresh-token'], 'old-rt');
  assert.equal(refreshReq.headers['x-auth-refresh-source'], 'workbuddy');
  assert.equal(refreshReq.headers['x-enterprise-id'], 'ent-r');
  assert.equal(refreshReq.headers.origin, 'https://www.codebuddy.cn');
  assert.equal(res.body.choices[0].message.content, 'ok');

  const stored = accounts.loadWorkbuddyAccounts()[0];
  assert.equal(stored.accessToken, 'new-at');
  assert.equal(stored.refreshToken, 'new-rt');
  assert.ok(stored.expiresAt >= Math.floor(Date.now() / 1000) + 3500);

  // 后台定时刷新同样走 WorkBuddy 刷新接口
  const summary = await refreshAllAccounts();
  assert.equal(summary.total, 1);
  assert.equal(summary.ok, 1);
});

test('国际版 Chat：/console 404 回退 /v2、注入 system、X-Domain 与刷新来源', async (t) => {
  resetAccounts();
  let consoleHit = 0;
  let v2Body = null;
  let v2Headers = null;
  const mock = await startMock((req, res) => {
    if (req.url === '/console/chat/completions') {
      consoleHit++;
      return sendJson(res, 404, { error: 'not found' });
    }
    if (req.url === '/v2/chat/completions') {
      v2Body = JSON.parse(req.body);
      v2Headers = req.headers;
      return sendSSE(res, [
        { id: 'g-1', choices: [{ index: 0, delta: { role: 'assistant', content: 'global ok' } }] },
        { id: 'g-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setGlobalEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'global', uid: 'chat-global-user', access_token: 'g-chat-at', refresh_token: 'g-chat-rt',
    expires_at: FUTURE, domain: 'www.workbuddy.ai',
  });

  const res = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'global:gpt-5.6-sol',
    stream: false,
    messages: [{ role: 'user', content: 'hello' }],
  }, res);
  assert.equal(consoleHit, 1);
  assert.equal(v2Body.model, 'gpt-5.6-sol');
  assert.equal(v2Body.messages[0].role, 'system');
  assert.equal(v2Body.messages[0].content, 'You are a helpful assistant.');
  assert.equal(v2Body.messages[1].role, 'user');
  assert.equal(v2Headers['x-domain'], 'www.workbuddy.ai');
  assert.equal(v2Headers['x-no-enterprise-id'], '1');
  assert.equal(v2Headers['x-user-id'], 'chat-global-user');
  assert.equal(v2Headers['accept-language'], 'en-US');
  assert.equal(res.body.choices[0].message.content, 'global ok');
});

test('model_busy（14003）：返回 429 + Retry-After 并冷却该账号的该模型', async (t) => {
  resetAccounts();
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      return sendJson(res, 200, { code: 14003, msg: 'model busy', retry_after: 30 });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'busy-cn-user', access_token: 'b-at', refresh_token: 'b-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  const used = await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    messages: [{ role: 'user', content: 'hi' }],
  }, res);
  assert.equal(used, null);
  assert.equal(res.statusCode, 429);
  assert.equal(res.getHeader('retry-after'), '30');
  assert.equal(res.body.error.type, 'model_busy');
  assert.equal(res.body.error.code, 'model_busy');

  // 冷却期内同一模型无可用账号 → 仍返回 429 + Retry-After，而不是 503
  const res2 = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    messages: [{ role: 'user', content: 'hi' }],
  }, res2);
  assert.equal(res2.statusCode, 429);
  assert.equal(res2.body.error.type, 'model_busy');
  assert.ok(Number(res2.getHeader('retry-after')) > 0);

  // 不同模型不受该模型冷却影响（仍会请求上游并同样返回 14003）
  const res3 = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'cn:kimi-k2',
    messages: [{ role: 'user', content: 'hi' }],
  }, res3);
  assert.equal(res3.statusCode, 429);
});

test('渠道校验 11128：自愈重试且不给账号加冷却', async (t) => {
  resetAccounts();
  let calls = 0;
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      calls++;
      assert.ok(req.headers['x-conversation-id']);
      assert.ok(req.headers['x-conversation-request-id']);
      assert.ok(req.headers['x-conversation-message-id']);
      if (calls < 3) {
        return sendJson(res, 400, {
          code: 11128,
          msg: 'request illegal',
          displayTips: { en: 'This call failed channel verification, possibly because it was not sent from an official client' },
        });
      }
      return sendSSE(res, [
        { id: 'chatcmpl-ok', object: 'chat.completion.chunk', created: 1, model: 'glm-5.4', choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }] },
        { id: 'chatcmpl-ok', object: 'chat.completion.chunk', created: 1, model: 'glm-5.4', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } },
      ]);
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'channel-user', access_token: 'ch-at', refresh_token: 'ch-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  const used = await wb.handleWorkbuddyChat({
    model: 'cn:glm-5.4',
    messages: [{ role: 'system', content: 'You are a helpful assistant.' }, { role: 'user', content: 'hi' }],
  }, res);
  assert.equal(calls, 3);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.choices[0].message.content, 'ok');
  assert.ok(used);
  const lastBody = JSON.parse(mock.requests.filter((r) => r.url === '/v2/chat/completions')[2].body);
  assert.ok(String(lastBody.messages[1].content).startsWith('You are a helpful assistant.\n'));

  // 11128 不冷却账号：同一账号换模型仍会到达上游
  const res2 = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:kimi-k2', messages: [{ role: 'user', content: 'hi' }] }, res2);
  assert.notEqual(res2.statusCode, 503);
});

test('模型频率限制 6004：返回 429 + 重置时间，仅冷却该模型', async (t) => {
  resetAccounts();
  let calls = 0;
  const resetAt = Math.floor(Date.now() / 1000) + 3600;
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      calls++;
      return sendJson(res, 429, {
        code: 6004,
        msg: 'usage exceeds frequency limit, but don\'t worry, your usage will reset soon',
        resetAt,
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'quota-user', access_token: 'q-at', refresh_token: 'q-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:quota-model', messages: [{ role: 'user', content: 'hi' }] }, res);
  assert.equal(res.statusCode, 429);
  assert.equal(res.body.error.type, 'model_quota');
  assert.equal(res.body.error.code, 6004);
  assert.ok(Number(res.getHeader('retry-after')) > 0);
  assert.match(res.body.error.message, /重置/);

  // 同一模型冷却期内不再请求上游
  const res2 = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:quota-model', messages: [{ role: 'user', content: 'hi' }] }, res2);
  assert.equal(res2.statusCode, 429);
  assert.equal(calls, 1);

  // 其他模型不受影响
  const res3 = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:other-model', messages: [{ role: 'user', content: 'hi' }] }, res3);
  assert.equal(calls, 2);
  assert.equal(res3.statusCode, 429);
});

test('空流返回 502；无账号返回 503；参数错误（4xx）直接返回', async (t) => {
  resetAccounts();
  let mode = 'empty';
  const mock = await startMock((req, res) => {
    if (req.url === '/v2/chat/completions') {
      if (mode === 'empty') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end('data: [DONE]\n\n');
        return;
      }
      return sendJson(res, 400, { code: 11128, msg: 'invalid role' });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setCnEnv(mock.url);

  // 无账号
  const resNoAccount = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, resNoAccount);
  assert.equal(resNoAccount.statusCode, 503);

  accounts.addWorkbuddyAccount({
    realm: 'cn', uid: 'err-cn-user', access_token: 'e-at', refresh_token: 'e-rt', expires_at: FUTURE,
  });

  const resEmpty = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, resEmpty);
  assert.equal(resEmpty.statusCode, 502);
  assert.equal(resEmpty.body.error.type, 'workbuddy_error');

  mode = 'bad';
  const resBad = mockRes();
  await wb.handleWorkbuddyChat({ model: 'cn:glm-5.4', messages: [{ role: 'user', content: 'hi' }] }, resBad);
  assert.equal(resBad.statusCode, 400);
  assert.equal(resBad.body.error.type, 'channel_reject');

  // 缺少前缀
  const resNoPrefix = mockRes();
  await wb.handleWorkbuddyChat({ model: 'glm-5.4', messages: [] }, resNoPrefix);
  assert.equal(resNoPrefix.statusCode, 400);
});

test('国际版 Chat 请求体：tool_choice=none 移除 tools，upstream 忽略 stream 返回 JSON 也能解析', async (t) => {
  resetAccounts();
  let body = null;
  const mock = await startMock((req, res) => {
    if (req.url === '/console/chat/completions') {
      body = JSON.parse(req.body);
      // 忽略 stream:true 直接返回完整 JSON
      return sendJson(res, 200, {
        id: 'json-1',
        object: 'chat.completion',
        created: 1700000002,
        model: 'gpt-5.6-sol',
        choices: [{ index: 0, message: { role: 'assistant', content: '直接 JSON' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      });
    }
    return sendJson(res, 404, { code: 404 });
  });
  t.after(() => mock.close());
  setGlobalEnv(mock.url);
  accounts.addWorkbuddyAccount({
    realm: 'global', uid: 'json-global-user', access_token: 'j-at', refresh_token: 'j-rt', expires_at: FUTURE,
  });

  const res = mockRes();
  await wb.handleWorkbuddyChat({
    model: 'global:gpt-5.6-sol',
    tool_choice: 'none',
    tools: [{ type: 'function', function: { name: 'x' } }],
    messages: [{ role: 'user', content: 'hi' }],
  }, res);
  assert.equal(body.tool_choice, undefined);
  assert.equal(body.tools, undefined);
  assert.equal(res.body.choices[0].message.content, '直接 JSON');
});

test.after(() => {
  rmSync(dataDir, { recursive: true, force: true });
});
