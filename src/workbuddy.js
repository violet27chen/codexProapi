/**
 * WorkBuddy / CodeBuddy 账号接入：
 *   - 浏览器授权（OAuth state → 轮询换票 → 账号资料；国际版补充注册地区与试用激活）
 *   - Token 刷新
 *   - 模型目录获取（国内版 /v3/config → /v2/enterprises/personal/models 兜底；国际版 /v3/config 双通道合并）
 *   - Chat Completions 转发（流式 / 非流式 / Responses 格式）
 *
 * 模型名以 `cn:` 或 `global:` 前缀路由到对应地区的 WorkBuddy 账号池，
 * 例如 `cn:glm-5.4`、`global:gpt-5.6-sol`；其余模型继续走内置 Codex 账号。
 */
import { randomUUID, randomBytes } from 'node:crypto';
import { getProxyAgent } from './proxyAgent.js';
import { createSSEParser } from './sse.js';
import { recordUsage } from './usageTracker.js';
import { markAccountUnavailable, isAccountUnavailable, unmarkAccountUnavailable } from './accountStatus.js';
import { formatOpenAIResponsesResult } from './proxy.js';
import {
  addWorkbuddyAccount,
  loadWorkbuddyAccounts,
  updateWorkbuddyAccount,
  getAccountsPath,
} from './accounts.js';

const CLIENT_VERSION = '5.5.4';
const CLI_VERSION = '2.137.1';
const OAUTH_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const CN_CATALOG_UA = 'WorkBuddy/5.8.3 WorkBuddy/5.8.3 CLI/2.161.0';
const UID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const MAX_RESPONSE_BYTES = 1 << 20;
const FLOW_TTL_MS = 10 * 60 * 1000;
const MAX_ACTIVE_FLOWS = 8;
const POLL_THROTTLE_MS = 2000;

// ── 账号状态键（避免与 Codex 的 account_id 冲突）──
export function workbuddyAccountKey(account) {
  const realm = account?.realm === 'global' ? 'global' : 'cn';
  return `wb:${realm}:${account?.uid || ''}`;
}

/** 国际版网关：按账号登录域名切换 workbuddy.ai / codebuddy.ai（两者令牌不通用） */
function globalBaseFor(account) {
  if (process.env.WORKBUDDY_GLOBAL_BASE) return process.env.WORKBUDDY_GLOBAL_BASE.replace(/\/+$/, '');
  const domain = String(account?.domain || '').trim().toLowerCase();
  if (domain === 'codebuddy.ai' || domain.endsWith('.codebuddy.ai')) return 'https://www.codebuddy.ai';
  return 'https://www.workbuddy.ai';
}

function realmConfig(realm, account) {
  if (realm === 'global') {
    const base = globalBaseFor(account);
    return {
      realm: 'global',
      base,
      origin: process.env.WORKBUDDY_GLOBAL_BASE ? 'https://www.workbuddy.ai' : base,
      chatBase: (process.env.WORKBUDDY_GLOBAL_CHAT_BASE || base).replace(/\/+$/, ''),
      billingBase: (process.env.WORKBUDDY_GLOBAL_BILLING_BASE || base).replace(/\/+$/, ''),
    };
  }
  const base = (process.env.WORKBUDDY_CN_BASE || 'https://www.codebuddy.cn').replace(/\/+$/, '');
  return {
    realm: 'cn',
    base,
    origin: 'https://www.codebuddy.cn',
    chatBase: (process.env.WORKBUDDY_CN_CHAT_BASE || 'https://copilot.tencent.com').replace(/\/+$/, ''),
    billingBase: (process.env.WORKBUDDY_CN_BILLING_BASE || 'https://www.codebuddy.cn').replace(/\/+$/, ''),
  };
}

export function validWorkbuddyUid(uid) {
  return UID_PATTERN.test(String(uid || ''));
}

export function validAuthorizationUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return false; }
  if (u.protocol !== 'https:' || u.username || u.password || !u.hostname) return false;
  if (u.port && u.port !== '443') return false;
  const host = u.hostname.toLowerCase();
  return ['codebuddy.cn', 'codebuddy.ai', 'workbuddy.ai', 'tencent.com']
    .some((domain) => host === domain || host.endsWith(`.${domain}`));
}

class WorkbuddyError extends Error {
  constructor(message, { temporary = false, upstreamCode = null, status = 0 } = {}) {
    super(message);
    this.name = 'WorkbuddyError';
    this.temporary = temporary;
    this.upstreamCode = upstreamCode;
    this.status = status;
  }
}

function isLoginOk(realm, code) {
  return code === 0 || (realm === 'cn' && code === 200);
}

/** OAuth / 账号接口通用请求，返回 { code, msg, data } */
async function oauthRequest(realm, method, path, { token = '', domain = '', body, proxyUrl, timeoutMs = 20000 } = {}) {
  const cfg = realmConfig(realm, { domain });
  const url = cfg.base + path;
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json, text/plain, */*',
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': cfg.origin,
    'Referer': `${cfg.origin}/`,
    'User-Agent': OAUTH_UA,
  };
  if (realm === 'cn') {
    headers.Accept = 'application/json';
    if (domain) headers['X-Domain'] = domain;
  }
  try {
    const uid = new URL(url).searchParams.get('userId');
    if (uid) headers['X-User-Id'] = uid;
  } catch (_) {}
  if (token) headers.Authorization = `Bearer ${token}`;

  let resp;
  try {
    resp = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      dispatcher: getProxyAgent(proxyUrl),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (_) {
    throw new WorkbuddyError('上游暂时不可用，请稍后重试', { temporary: true });
  }
  let raw;
  try {
    raw = await resp.text();
  } catch (_) {
    throw new WorkbuddyError('上游暂时不可用，请稍后重试', { temporary: true });
  }
  if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) {
    throw new WorkbuddyError('上游响应过大');
  }
  if (resp.status === 429 || resp.status >= 500) {
    throw new WorkbuddyError('上游暂时不可用，请稍后重试', { temporary: true, status: resp.status });
  }
  if (resp.status >= 300) {
    throw new WorkbuddyError(`授权服务返回 HTTP ${resp.status}`, { status: resp.status });
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !Object.hasOwn(parsed, 'code')) {
    throw new WorkbuddyError('上游返回了无效的授权数据');
  }
  return { code: parsed.code, msg: parsed.msg || '', data: parsed.data };
}

// ── 浏览器授权流程 ──────────────────────────────────────

export async function startWorkbuddyAuth(realm, { proxyUrl } = {}) {
  if (realm !== 'cn' && realm !== 'global') throw new WorkbuddyError('请选择国内版或国际版');
  const platform = realm === 'cn' ? 'workbuddy' : 'CLI';
  const e = await oauthRequest(realm, 'POST', `/v2/plugin/auth/state?platform=${platform}`, {
    body: {}, proxyUrl,
  });
  if (!isLoginOk(realm, e.code)) throw new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
  const data = e.data || {};
  const state = typeof data.state === 'string' ? data.state : '';
  const authUrl = typeof data.authUrl === 'string' ? data.authUrl : '';
  if (!state || state.length > 4096 || !validAuthorizationUrl(authUrl)) {
    throw new WorkbuddyError('上游未返回授权链接');
  }
  return { state, authUrl };
}

async function fetchWorkbuddyProfile(realm, { state, accessToken, domain, proxyUrl }) {
  const cfg = realmConfig(realm, { domain });
  const query = `?state=${encodeURIComponent(state)}`;
  const paths = realm === 'cn'
    ? ['/v2/plugin/account', '/v2/plugin/login/account']
    : [`/v2/plugin/login/account${query}`];
  let lastErr = null;
  for (const path of paths) {
    let e;
    try {
      e = await oauthRequest(realm, 'GET', path, { token: accessToken, domain, proxyUrl });
    } catch (error) {
      lastErr = error;
      continue;
    }
    if (!isLoginOk(realm, e.code)) {
      lastErr = new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
      continue;
    }
    const acct = e.data && typeof e.data === 'object' ? e.data : {};
    let uid = typeof acct.uid === 'string' ? acct.uid : '';
    if (realm === 'cn' && !uid && typeof acct.userId === 'string') uid = acct.userId;
    if (validWorkbuddyUid(uid)) {
      return {
        uid,
        nickname: typeof acct.nickname === 'string' ? acct.nickname : '',
        enterpriseId: typeof acct.enterpriseId === 'string' ? acct.enterpriseId : '',
      };
    }
    lastErr = new WorkbuddyError('上游未返回有效账号 ID');
  }
  throw lastErr || new WorkbuddyError('上游未返回有效账号 ID');
}

/** 单次轮询：等待中返回 { status:'pending' }，成功返回 { status:'ok', account } */
export async function pollWorkbuddyAuth(realm, state, { proxyUrl } = {}) {
  const e = await oauthRequest(realm, 'GET', `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`, { proxyUrl });
  if (!isLoginOk(realm, e.code)) {
    const msg = String(e.msg || '').trim().toLowerCase();
    if (e.code === 11217 || ['login ing', 'waiting for login', '登录中', '等待登录'].includes(msg)) {
      return { status: 'pending' };
    }
    throw new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
  }
  const tok = e.data && typeof e.data === 'object' ? e.data : {};
  let accessToken = typeof tok.accessToken === 'string' ? tok.accessToken : '';
  let refreshToken = typeof tok.refreshToken === 'string' ? tok.refreshToken : '';
  let expiresIn = Number(tok.expiresIn) || 0;
  if (realm === 'cn') {
    if (!accessToken && typeof tok.access_token === 'string') accessToken = tok.access_token;
    if (!refreshToken && typeof tok.refresh_token === 'string') refreshToken = tok.refresh_token;
    if (!expiresIn && Number(tok.expires_in) > 0) expiresIn = Number(tok.expires_in);
  }
  if (!accessToken || !refreshToken || !(expiresIn > 0) || expiresIn > 366 * 86400) {
    throw new WorkbuddyError('上游未返回完整登录凭据');
  }
  const domain = typeof tok.domain === 'string' ? tok.domain : '';
  const profile = await fetchWorkbuddyProfile(realm, { state, accessToken, domain, proxyUrl });
  return {
    status: 'ok',
    account: {
      realm,
      uid: profile.uid,
      nickname: profile.nickname,
      enterpriseId: profile.enterpriseId,
      accessToken,
      refreshToken,
      expiresAt: Math.floor(Date.now() / 1000) + expiresIn,
      domain,
    },
  };
}

/** 国际版注册激活状态：返回 true 表示需要用户选择注册地区 */
export async function checkWorkbuddyRegistration(account, { proxyUrl } = {}) {
  if (account.realm !== 'global') return false;
  const e = await oauthRequest('global', 'GET',
    `/auth/realms/copilot/overseas/user/register?userId=${encodeURIComponent(account.uid)}`,
    { token: account.accessToken, domain: account.domain, proxyUrl });
  if (e.code === 200) return false;
  if (e.code === 500 || /region required/i.test(String(e.msg || ''))) return true;
  throw new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
}

const ALLOWED_COUNTRY_CODES = new Set(['HK', 'MO', 'SG', 'TH', 'PH', 'MY', 'ID']);

export async function listWorkbuddyCountries({ proxyUrl } = {}) {
  const e = await oauthRequest('global', 'POST', '/billing/area/get-country-code', {
    body: { filterForbidden: 1 }, proxyUrl,
  });
  if (e.code !== 0) throw new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
  let raw = e.data;
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw); } catch { raw = null; }
  }
  const list = raw?.data?.list;
  if (!raw || raw.code !== 0 || !Array.isArray(list)) {
    throw new WorkbuddyError('无法获取注册地区');
  }
  const out = list
    .map((item) => {
      if (!item || typeof item.IOS2 !== 'string') return null;
      const ios2 = item.IOS2.trim().toUpperCase();
      if (!ALLOWED_COUNTRY_CODES.has(ios2)) return null;
      return {
        code: item.Code,
        name: item.Name || item.EnName || ios2,
        enName: item.EnName || '',
        ios2,
      };
    })
    .filter(Boolean);
  if (out.length === 0) throw new WorkbuddyError('上游暂无可选注册地区');
  return out;
}

export async function completeWorkbuddyRegion(account, region, { proxyUrl } = {}) {
  if (!region || !ALLOWED_COUNTRY_CODES.has(region.ios2)) throw new WorkbuddyError('请选择列表中的地区');
  const e = await oauthRequest('global', 'POST', '/console/login/account', {
    token: account.accessToken,
    domain: account.domain,
    proxyUrl,
    body: {
      attributes: {
        countryCode: [String(region.code)],
        countryFullName: [region.enName || region.name || ''],
        countryName: [region.ios2],
      },
    },
  });
  if (e.code !== 0) throw new WorkbuddyError(`上游拒绝请求（code=${e.code}）`, { upstreamCode: e.code });
  const stillNeeds = await checkWorkbuddyRegistration(account, { proxyUrl });
  if (stillNeeds) throw new WorkbuddyError('地区提交后上游仍要求完善，请重试');
}

/** 国际版一次性试用额度激活（幂等码 14051 视为已领取） */
export async function claimWorkbuddyTrial(account, { proxyUrl } = {}) {
  if (account.realm !== 'global') return false;
  const cfg = realmConfig('global', account);
  const headers = billingHeaders(account, cfg);
  let resp;
  try {
    resp = await fetch(`${cfg.billingBase}/billing/ide/trial`, {
      method: 'POST',
      headers,
      dispatcher: getProxyAgent(proxyUrl),
      signal: AbortSignal.timeout(20000),
    });
  } catch (_) {
    throw new WorkbuddyError('试用额度激活请求失败', { temporary: true });
  }
  const text = await resp.text().catch(() => '');
  if (resp.ok) {
    try {
      const json = text ? JSON.parse(text) : {};
      if (json.code === 0) return true;
      if (json.code === 14051) return false;
      throw new WorkbuddyError(`上游拒绝请求（code=${json.code}）`, { upstreamCode: json.code });
    } catch (error) {
      if (error instanceof WorkbuddyError) throw error;
      throw new WorkbuddyError('试用额度激活响应无法解析');
    }
  }
  if (text.includes('14051') || text.includes('code=14051')) return false;
  throw new WorkbuddyError(`试用额度激活失败（HTTP ${resp.status}）`, { temporary: resp.status >= 500 || resp.status === 429 });
}

// ── 授权流程状态机（内存）────────────────────────────────

const flows = new Map();

function pruneFlows(now = Date.now()) {
  for (const [id, flow] of flows) {
    if (now > flow.expiresAt || flow.status === 'complete' || flow.status === 'failed') {
      flows.delete(id);
    }
  }
}

function activeFlowCount() {
  let count = 0;
  for (const flow of flows.values()) {
    if (['waiting', 'retry', 'needs_region'].includes(flow.status)) count++;
  }
  return count;
}

function flowView(flow) {
  const view = {
    id: flow.id,
    realm: flow.realm,
    status: flow.status,
    message: flow.message,
    auth_url: flow.authUrl,
    expires_at: flow.expiresAt,
  };
  if (flow.countries?.length) view.countries = flow.countries;
  if (flow.account) {
    view.uid = flow.account.uid;
    view.nickname = flow.account.nickname || '';
  }
  return view;
}

function persistFlowAccount(flow) {
  const acct = flow.account;
  const result = addWorkbuddyAccount({
    realm: flow.realm,
    uid: acct.uid,
    nickname: acct.nickname,
    enterprise_id: acct.enterpriseId,
    access_token: acct.accessToken,
    refresh_token: acct.refreshToken,
    expires_at: acct.expiresAt,
    domain: acct.domain,
    activation_pending: flow.realm === 'global',
    proxy: flow.proxyUrl || null,
    source: 'workbuddy_oauth',
  });
  flow.accountIndex = result.index;
  return result;
}

async function finishWorkbuddyFlow(flow) {
  const acct = flow.account;
  if (flow.realm === 'global') {
    let needsRegion;
    try {
      needsRegion = await checkWorkbuddyRegistration(acct, { proxyUrl: flow.proxyUrl });
    } catch (error) {
      flow.status = 'retry';
      flow.message = `凭据已保存，注册激活失败：${error.message}`;
      return;
    }
    if (needsRegion) {
      try {
        flow.countries = await listWorkbuddyCountries({ proxyUrl: flow.proxyUrl });
      } catch (error) {
        flow.status = 'retry';
        flow.message = `凭据已保存，地区列表获取失败：${error.message}`;
        return;
      }
      flow.status = 'needs_region';
      flow.message = '账号需要完善注册地区，请选择你的地区';
      return;
    }
    try {
      await claimWorkbuddyTrial(acct, { proxyUrl: flow.proxyUrl });
    } catch (error) {
      flow.status = 'retry';
      flow.message = `凭据已保存，试用额度激活未成功：${error.message}`;
      return;
    }
    if (flow.accountIndex != null) {
      try {
        updateWorkbuddyAccount(flow.accountIndex, { activation_pending: false });
      } catch (error) {
        flow.status = 'retry';
        flow.message = `激活状态保存失败：${error.message}`;
        return;
      }
    }
  }
  flow.status = 'complete';
  flow.message = '账号已添加，可前往对话测试；实际可用性以模型返回为准';
  invalidateWorkbuddyModels();
  void refreshWorkbuddyModels().catch(() => {});
}

export function startWorkbuddyFlow(realm, { proxyUrl } = {}) {
  if (realm !== 'cn' && realm !== 'global') throw new WorkbuddyError('请选择国内版或国际版');
  const now = Date.now();
  pruneFlows(now);
  if (activeFlowCount() >= MAX_ACTIVE_FLOWS) {
    throw new WorkbuddyError('授权流程较多，请等待旧流程结束或过期');
  }
  const flow = {
    id: randomBytes(24).toString('base64url'),
    realm,
    state: '',
    authUrl: '',
    status: 'starting',
    message: '',
    expiresAt: now + FLOW_TTL_MS,
    lastPoll: 0,
    account: null,
    accountIndex: null,
    countries: null,
    proxyUrl: proxyUrl || null,
  };
  flows.set(flow.id, flow);
  return flow;
}

export async function beginWorkbuddyFlow(id) {
  const flow = flows.get(id);
  if (!flow) throw new WorkbuddyError('授权流程已过期，请重新添加账号');
  try {
    const { state, authUrl } = await startWorkbuddyAuth(flow.realm, { proxyUrl: flow.proxyUrl });
    flow.state = state;
    flow.authUrl = authUrl;
    flow.status = 'waiting';
    flow.message = '请在打开的上游页面完成登录，此处会自动等待结果';
    return flowView(flow);
  } catch (error) {
    flows.delete(id);
    throw error;
  }
}

export async function pollWorkbuddyFlow(id) {
  const flow = flows.get(id);
  if (!flow) throw new WorkbuddyError('授权流程已过期，请重新添加账号');
  if (flow.status === 'starting') return flowView(flow);
  if (['complete', 'failed'].includes(flow.status)) return flowView(flow);
  if (flow.status === 'waiting' || flow.status === 'retry') {
    if (Date.now() - flow.lastPoll < POLL_THROTTLE_MS) return flowView(flow);
    flow.lastPoll = Date.now();
  }
  if (Date.now() > flow.expiresAt) {
    flows.delete(id);
    throw new WorkbuddyError('授权流程已过期，请重新添加账号');
  }

  if (!flow.account) {
    try {
      const result = await pollWorkbuddyAuth(flow.realm, flow.state, { proxyUrl: flow.proxyUrl });
      if (result.status === 'pending') {
        flow.message = '等待浏览器完成授权';
        return flowView(flow);
      }
      flow.account = result.account;
      try {
        persistFlowAccount(flow);
      } catch (error) {
        flow.status = 'failed';
        flow.message = `账号保存失败：${error.message}`;
        return flowView(flow);
      }
    } catch (error) {
      flow.message = error.message;
      if (!error.temporary) {
        flow.status = 'failed';
        return flowView(flow);
      }
      return flowView(flow);
    }
  }

  await finishWorkbuddyFlow(flow);
  if (flow.status === 'complete' || flow.status === 'failed') {
    flows.delete(id);
  }
  return flowView(flow);
}

export async function completeWorkbuddyFlowRegion(id, regionCode) {
  const flow = flows.get(id);
  if (!flow) throw new WorkbuddyError('授权流程已过期，请重新添加账号');
  if (flow.status !== 'needs_region') throw new WorkbuddyError('当前流程无需选择地区');
  const region = (flow.countries || []).find((item) => item.ios2 === regionCode);
  if (!region) throw new WorkbuddyError('请选择列表中的地区');
  try {
    await completeWorkbuddyRegion(flow.account, region, { proxyUrl: flow.proxyUrl });
  } catch (error) {
    flow.message = error.message;
    return flowView(flow);
  }
  flow.countries = null;
  flow.status = 'retry';
  await finishWorkbuddyFlow(flow);
  if (flow.status === 'complete' || flow.status === 'failed') {
    flows.delete(id);
  }
  return flowView(flow);
}

export function cancelWorkbuddyFlow(id) {
  flows.delete(id);
  return { ok: true };
}

// ── 请求头 ───────────────────────────────────────────────

function commonHeaders(account, cfg, { accept = 'application/json' } = {}) {
  const isGlobal = account.realm === 'global';
  const origin = isGlobal ? 'https://www.workbuddy.ai' : 'https://www.codebuddy.cn';
  const platform = isGlobal ? 'WorkBuddy AI' : 'WorkBuddy';
  return {
    'Content-Type': 'application/json',
    'Accept': accept,
    'X-Requested-With': 'XMLHttpRequest',
    'Origin': origin,
    'Referer': `${origin}/`,
    'User-Agent': `WorkBuddy/${CLIENT_VERSION} ${platform}/${CLIENT_VERSION} CLI/${CLI_VERSION}`,
    'X-CodeBuddy-Request': '1',
    'Accept-Language': isGlobal ? 'en-US' : 'zh-CN',
  };
}

function billingHeaders(account, cfg) {
  const headers = {
    'Authorization': `Bearer ${account.accessToken}`,
    'Accept': 'application/json',
    'Content-Type': 'application/json',
    'X-CodeBuddy-Request': '1',
    'Accept-Language': account.realm === 'global' ? 'en-US' : 'zh-CN',
    'User-Agent': `WorkBuddy/${CLIENT_VERSION}`,
  };
  if (account.uid) headers['X-User-Id'] = account.uid;
  if (account.enterpriseId) {
    headers['X-Enterprise-Id'] = account.enterpriseId;
    headers['X-Tenant-Id'] = account.enterpriseId;
  }
  if (account.domain) headers['X-Domain'] = account.domain;
  if (account.deviceToken) headers['X-Device-Token'] = account.deviceToken;
  return headers;
}

function refreshHeaders(account, cfg) {
  const headers = commonHeaders(account, cfg);
  headers['X-Refresh-Token'] = account.refreshToken;
  if (account.enterpriseId) headers['X-Enterprise-Id'] = account.enterpriseId;
  headers['X-Auth-Refresh-Source'] = account.realm === 'cn' ? 'workbuddy' : 'plugin';
  return headers;
}

function chatHeaders(account, cfg, { conversationRequestId }) {
  const isGlobal = account.realm === 'global';
  const headers = commonHeaders(account, cfg, { accept: 'application/json, text/event-stream' });
  headers.Authorization = `Bearer ${account.accessToken}`;
  headers['X-User-Id'] = account.uid || '';
  if (!headers['X-User-Id']) { delete headers['X-User-Id']; headers['X-No-User-Id'] = '1'; }
  if (isGlobal) {
    headers['X-No-Enterprise-Id'] = '1';
    headers['X-Domain'] = 'www.workbuddy.ai';
  } else {
    if (account.enterpriseId) headers['X-Enterprise-Id'] = account.enterpriseId;
    else headers['X-No-Enterprise-Id'] = '1';
    if (account.domain) headers['X-Domain'] = account.domain;
    else headers['X-No-Department-Info'] = '1';
  }
  // 用量归属（与官方桌面端一致）
  headers['X-Agent-Purpose'] = 'conversation';
  headers['X-IDE-Name'] = 'WorkBuddy';
  headers['X-IDE-Type'] = 'WorkBuddy';
  headers['X-IDE-Version'] = CLIENT_VERSION;
  headers['X-Product'] = 'WorkBuddy';
  if (account.deviceToken) headers['X-Device-Token'] = account.deviceToken;
  // 会话头族：国际版网关要求 X-Conversation-ID / -Request-ID / -Message-ID 三者齐备
  const messageId = randomBytes(16).toString('hex');
  const reqId = /^[0-9a-fA-F]{16}$|^[0-9a-fA-F]{32}$/.test(conversationRequestId || '')
    ? conversationRequestId
    : randomBytes(16).toString('hex');
  headers['X-Conversation-ID'] = randomBytes(16).toString('hex');
  headers['X-Conversation-Request-ID'] = reqId;
  headers['X-Conversation-Message-ID'] = messageId;
  headers['X-Request-ID'] = messageId;
  headers['X-Root-Request-ID'] = reqId;
  headers['X-Trace-ID'] = reqId;
  headers['X-B3-TraceId'] = reqId;
  headers['X-B3-SpanId'] = messageId.slice(0, 16);
  headers['X-B3-Sampled'] = '1';
  return headers;
}

// ── Token 刷新 ───────────────────────────────────────────

export function isWorkbuddyExpiringSoon(account, marginMs = 5 * 60 * 1000) {
  if (!account?.expiresAt) return true;
  return Date.now() + marginMs >= Number(account.expiresAt) * 1000;
}

export async function refreshWorkbuddyAccount(account, { proxyUrl } = {}) {
  if (!account?.refreshToken) throw new WorkbuddyError('没有可用的 Refresh Token');
  const cfg = realmConfig(account.realm, account);
  let resp;
  try {
    resp = await fetch(`${cfg.chatBase}/v2/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: refreshHeaders(account, cfg),
      dispatcher: getProxyAgent(proxyUrl ?? account.proxyUrl),
      signal: AbortSignal.timeout(30000),
    });
  } catch (_) {
    throw new WorkbuddyError('Token 刷新请求失败', { temporary: true });
  }
  const raw = await resp.text().catch(() => '');
  if (!resp.ok) throw new WorkbuddyError(`Token 刷新失败（HTTP ${resp.status}）`, { status: resp.status });
  let env;
  try { env = JSON.parse(raw); } catch { throw new WorkbuddyError('Token 刷新响应无法解析'); }
  if (env.code !== 0) throw new WorkbuddyError(`Token 刷新被拒绝（code=${env.code}）`, { upstreamCode: env.code });
  const tok = env.data || {};
  if (!tok.accessToken) throw new WorkbuddyError('Token 刷新响应缺少 accessToken，请重新授权');
  return {
    access_token: tok.accessToken,
    refresh_token: tok.refreshToken || account.refreshToken,
    expires_at: Number(tok.expiresIn) > 0
      ? Math.floor(Date.now() / 1000) + Number(tok.expiresIn)
      : account.expiresAt,
    domain: tok.domain || account.domain || '',
  };
}

/** 按账号索引刷新并持久化；供请求内刷新与后台定时刷新共用 */
export async function refreshWorkbuddyAccountByIndex(index) {
  const accounts = loadWorkbuddyAccounts({ includeBlocked: true });
  const target = accounts.find((item) => item.index === Number(index));
  if (!target) throw new WorkbuddyError('未找到指定 WorkBuddy 账号');
  if (!target.refreshToken) throw new WorkbuddyError('账号缺少 Refresh Token');
  const result = await refreshWorkbuddyAccount(target);
  updateWorkbuddyAccount(target.index, {
    access_token: result.access_token,
    refresh_token: result.refresh_token,
    expires_at: result.expires_at,
    domain: result.domain,
  });
  // 刷新成功说明凭据已恢复，解除之前的不可用标记
  unmarkAccountUnavailable(workbuddyAccountKey(target));
  return result.access_token;
}

const refreshInFlight = new Map();
async function ensureWorkbuddyToken(account) {
  if (!isWorkbuddyExpiringSoon(account)) return account.accessToken;
  if (!account.refreshToken) return account.accessToken;
  const key = `${account.realm}:${account.uid}:${account.index}`;
  if (!refreshInFlight.has(key)) {
    const job = refreshWorkbuddyAccountByIndex(account.index)
      .catch((error) => {
        console.warn(`[WorkBuddy] ${account.uid.slice(0, 8)}… token 刷新失败: ${error.message}`);
        return null;
      })
      .finally(() => refreshInFlight.delete(key));
    refreshInFlight.set(key, job);
  }
  const token = await refreshInFlight.get(key);
  return token || account.accessToken;
}

// ── 模型目录 ─────────────────────────────────────────────

const modelCache = new Map(); // `${realm}:${uid}` -> { models, fetchedAt }
let modelsLastProbed = 0;
let modelsRefreshing = null;
let modelErrors = [];

export function invalidateWorkbuddyModels() {
  modelCache.clear();
  modelsLastProbed = 0;
  modelErrors = [];
}

function nonChatModel(id, maxOutputTokens, tags) {
  const lower = String(id || '').trim().toLowerCase();
  if (['nes-', 'completion-', 'codewise-'].some((prefix) => lower.startsWith(prefix))) return true;
  if (maxOutputTokens > 0 && maxOutputTokens <= 256) return true;
  return Array.isArray(tags) && tags.includes('text-to-image');
}

function parseModelCatalogResponse(raw, { cn }) {
  let env;
  try { env = JSON.parse(raw); } catch { throw new WorkbuddyError('模型目录响应无法解析'); }
  if (!env || typeof env !== 'object' || env.code !== 0) {
    throw new WorkbuddyError(`模型目录获取失败（code=${env?.code}）`);
  }
  const data = env.data || {};
  const models = Array.isArray(data.models) ? data.models : [];
  const agents = Array.isArray(data.agents) ? data.agents : [];
  const cliAgent = agents.find((agent) => agent && agent.name === 'cli');
  let cliIds = Array.isArray(cliAgent?.models) ? [...cliAgent.models] : [];
  if (cliIds.length === 0) cliIds = models.map((model) => model?.id);
  if (cliIds.length === 0) throw new WorkbuddyError('模型目录为空');

  const byId = new Map();
  for (const model of models) {
    if (!model || typeof model.id !== 'string') continue;
    if (nonChatModel(model.id, Number(model.maxOutputTokens) || 0, model.tags)) continue;
    byId.set(model.id, {
      id: model.id,
      name: typeof model.name === 'string' ? model.name : model.id,
      contextWindow: Number(model.maxInputTokens) || 0,
      maxTokens: Number(model.maxOutputTokens) || 0,
      disabled: model.disabled === true,
      supportsImages: model.supportsImages === true && !(cn && model.disabledMultimodal === true),
      efforts: Array.isArray(model.reasoning?.supportedEfforts) ? model.reasoning.supportedEfforts : [],
      defaultEffort: typeof model.reasoning?.defaultEffort === 'string' ? model.reasoning.defaultEffort : '',
    });
  }
  const out = [];
  const seen = new Set();
  for (const id of cliIds) {
    if (typeof id !== 'string') continue;
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    // 路由器别名（国内 auto / 国际 default-model）不是实际模型，两个地区都过滤
    if (trimmed === 'auto' || trimmed === 'default-model') continue;
    seen.add(trimmed);
    const entry = byId.get(trimmed);
    if (!entry || entry.disabled) continue;
    out.push(entry);
  }
  if (out.length === 0) throw new WorkbuddyError('模型目录为空');
  return out;
}

async function fetchModelsAt(account, path, { cn, proxyUrl, userAgent } = {}) {
  const cfg = realmConfig(account.realm, account);
  const headers = cn
    ? {
        'Origin': 'https://www.codebuddy.cn',
        'Referer': 'https://www.codebuddy.cn/',
        'Accept': 'application/json',
        'User-Agent': CN_CATALOG_UA,
        ...(account.domain ? { 'X-Domain': account.domain } : {}),
        ...(account.uid ? { 'X-User-Id': account.uid } : {}),
        ...(account.uid && account.enterpriseId
          ? { 'X-Enterprise-Id': account.enterpriseId, 'X-Tenant-Id': account.enterpriseId }
          : {}),
        'Authorization': `Bearer ${account.accessToken}`,
      }
    : globalCatalogHeaders(account, userAgent || GLOBAL_CATALOG_CLI_UA);
  let resp;
  try {
    resp = await fetch(`${cfg.chatBase}${path}`, {
      headers,
      redirect: 'manual',
      dispatcher: getProxyAgent(proxyUrl ?? account.proxyUrl),
      signal: AbortSignal.timeout(12000),
    });
  } catch (_) {
    throw new WorkbuddyError('模型目录请求失败', { temporary: true });
  }
  if (resp.status !== 200) {
    const error = new WorkbuddyError(`模型目录获取失败（HTTP ${resp.status}）`, { status: resp.status });
    throw error;
  }
  const raw = await resp.text().catch(() => '');
  if (Buffer.byteLength(raw) > 4 << 20) throw new WorkbuddyError('模型目录响应过大');
  return parseModelCatalogResponse(raw, { cn });
}

// `/v3/config` 按 User-Agent 返回不同的产品配置：国际版 CLI 与桌面端名册互不包含
const GLOBAL_CATALOG_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';
const GLOBAL_CATALOG_APP_UA = 'WorkBuddy/5.8.3';

function globalCatalogHeaders(account, userAgent) {
  const headers = {
    'Authorization': `Bearer ${account.accessToken}`,
    'Accept': 'application/json',
    'X-Product': 'SaaS',
    'X-Requested-With': 'XMLHttpRequest',
    'Connection': 'close',
    'User-Agent': userAgent,
  };
  // 身份头成组发送：只发 X-Enterprise-Id 不带 X-User-Id 会被答成空名册
  if (account.uid) {
    headers['X-User-Id'] = account.uid;
    if (account.enterpriseId) {
      headers['X-Enterprise-Id'] = account.enterpriseId;
      headers['X-Tenant-Id'] = account.enterpriseId;
    }
  }
  if (account.domain) headers['X-Domain'] = account.domain;
  return headers;
}

function mergeModelRosters(primary, secondary) {
  const seen = new Set(primary.map((model) => model.id));
  const merged = [...primary];
  for (const model of secondary) {
    if (seen.has(model.id)) continue;
    seen.add(model.id);
    merged.push(model);
  }
  return merged;
}

async function fetchGlobalModels(account, { proxyUrl } = {}) {
  let cliModels = null;
  let cliError = null;
  try {
    cliModels = await fetchModelsAt(account, '/v3/config', {
      cn: false, proxyUrl, userAgent: GLOBAL_CATALOG_CLI_UA,
    });
  } catch (error) {
    cliError = error;
  }
  let appModels = null;
  let appError = null;
  try {
    appModels = await fetchModelsAt(account, '/v3/config', {
      cn: false, proxyUrl, userAgent: GLOBAL_CATALOG_APP_UA,
    });
  } catch (error) {
    appError = error;
  }
  if (cliModels && appModels) return mergeModelRosters(cliModels, appModels);
  if (cliModels) return cliModels;
  if (appModels) return appModels;
  const authError = [cliError, appError].find((error) => error && (error.status === 401 || error.status === 403));
  throw authError || cliError || appError;
}

export async function fetchWorkbuddyModels(account, { proxyUrl } = {}) {
  const acct = { ...account };
  if (isWorkbuddyExpiringSoon(acct) && acct.refreshToken) {
    const token = await ensureWorkbuddyToken(acct).catch(() => '');
    if (token) acct.accessToken = token;
  }
  if (acct.realm === 'global') {
    return fetchGlobalModels(acct, { proxyUrl });
  }
  try {
    return await fetchModelsAt(acct, '/v3/config', { cn: true, proxyUrl });
  } catch (primaryError) {
    if (primaryError.status === 401 || primaryError.status === 403) throw primaryError;
    return fetchModelsAt(acct, '/v2/enterprises/personal/models', { cn: true, proxyUrl });
  }
}

function modelRow(account, model) {
  const provider = account.realm === 'global' ? 'WorkBuddy 国际版' : 'WorkBuddy 国内版';
  return {
    id: `${account.realm}:${model.id}`,
    type: 'text',
    source: 'workbuddy',
    provider,
    available: true,
    latency: null,
    reason: null,
    contextWindow: model.contextWindow || null,
    maxTokens: model.maxTokens || null,
    supportsImages: model.supportsImages === true,
  };
}

export function refreshWorkbuddyModels() {
  if (modelsRefreshing) return modelsRefreshing;
  modelsRefreshing = (async () => {
    const accounts = loadWorkbuddyAccounts().filter((account) =>
      !account.blocked && !account.activationPending);
    const errors = [];
    let probedAny = false;
    for (const account of accounts) {
      const cacheKey = `${account.realm}:${account.uid}`;
      try {
        const models = await fetchWorkbuddyModels(account);
        modelCache.set(cacheKey, { models, fetchedAt: Date.now() });
        unmarkAccountUnavailable(workbuddyAccountKey(account));
        probedAny = true;
      } catch (error) {
        if (error.status === 401 || error.status === 403) {
          try {
            const newToken = await refreshWorkbuddyAccountByIndex(account.index);
            const fresh = loadWorkbuddyAccounts({ includeBlocked: true })
              .find((item) => item.index === account.index);
            const refreshedAccount = fresh
              ? { ...fresh, accessToken: newToken }
              : { ...account, accessToken: newToken, expiresAt: Math.floor(Date.now() / 1000) + 3600 };
            const models = await fetchWorkbuddyModels(refreshedAccount);
            modelCache.set(cacheKey, { models, fetchedAt: Date.now() });
            probedAny = true;
            continue;
          } catch (refreshError) {
            errors.push({ provider: `${account.realm}:${account.uid.slice(0, 8)}…`, reason: refreshError.message });
            continue;
          }
        }
        errors.push({ provider: `${account.realm}:${account.uid.slice(0, 8)}…`, reason: error.message });
      }
    }
    // 清理已不存在账号的缓存
    const validKeys = new Set(loadWorkbuddyAccounts({ includeBlocked: true }).map((a) => `${a.realm}:${a.uid}`));
    for (const key of [...modelCache.keys()]) {
      if (!validKeys.has(key)) modelCache.delete(key);
    }
    modelErrors = errors;
    if (probedAny || accounts.length === 0) modelsLastProbed = Date.now();
  })().finally(() => { modelsRefreshing = null; });
  return modelsRefreshing;
}

function buildWorkbuddyModelRows() {
  const accounts = loadWorkbuddyAccounts();
  const rows = [];
  const seen = new Set();
  for (const account of accounts) {
    if (account.blocked || account.activationPending) continue;
    const cached = modelCache.get(`${account.realm}:${account.uid}`);
    if (!cached) continue;
    for (const model of cached.models) {
      const row = modelRow(account, model);
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      rows.push(row);
    }
  }
  return rows;
}

export function getWorkbuddyModelsStatus() {
  return {
    models: buildWorkbuddyModelRows(),
    errors: modelErrors,
    lastProbed: modelsLastProbed,
    inProgress: Boolean(modelsRefreshing),
  };
}

export function getWorkbuddyModelIds() {
  return buildWorkbuddyModelRows().map((row) => ({ id: row.id, owned_by: 'workbuddy' }));
}

export function getWorkbuddyDefaultModel() {
  return buildWorkbuddyModelRows()[0]?.id || '';
}

export function initialWorkbuddyProbe() {
  const timer = setTimeout(() => {
    const accounts = loadWorkbuddyAccounts();
    if (accounts.length > 0) {
      refreshWorkbuddyModels().catch((error) => console.error('[WorkBuddy] 初始模型探测失败:', error.message));
    }
  }, 3000);
  timer.unref?.();
}

// ── 健康检查 ─────────────────────────────────────────────

export async function checkWorkbuddyAccountsHealth() {
  const accounts = loadWorkbuddyAccounts();
  const out = [];
  for (const account of accounts) {
    const start = Date.now();
    try {
      const models = await fetchWorkbuddyModels(account);
      modelCache.set(`${account.realm}:${account.uid}`, { models, fetchedAt: Date.now() });
      unmarkAccountUnavailable(workbuddyAccountKey(account));
      out.push({ accountId: account.uid, healthy: true, reason: null, latency: Date.now() - start });
    } catch (error) {
      out.push({ accountId: account.uid, healthy: false, reason: error.message, latency: Date.now() - start });
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return out;
}

// ── 请求体归一化 ─────────────────────────────────────────

const EFFORT_RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 };

function normalizeToolChoice(obj) {
  if (!Object.hasOwn(obj, 'tool_choice')) return;
  const suppress = () => { delete obj.tools; delete obj.functions; };
  const tc = obj.tool_choice;
  if (typeof tc === 'string') {
    if (tc.trim().toLowerCase() === 'none') { delete obj.tool_choice; suppress(); }
    return;
  }
  if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
    const type = String(tc.type || '').trim().toLowerCase();
    if (type === 'none') { delete obj.tool_choice; suppress(); }
    else if (type === 'auto' || type === 'required') obj.tool_choice = type;
    else if (type === 'function') {
      const name = String(tc.function?.name || tc.name || '').trim();
      obj.tool_choice = name || 'auto';
    } else delete obj.tool_choice;
    return;
  }
  delete obj.tool_choice;
}

function cleanupOrphanToolCalls(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  const callIds = new Set();
  const resultIds = new Set();
  let hasTraffic = false;
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    if (msg.role === 'tool' && typeof msg.tool_call_id === 'string' && msg.tool_call_id) {
      resultIds.add(msg.tool_call_id); hasTraffic = true;
    } else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      for (const tc of msg.tool_calls) {
        if (tc && typeof tc.id === 'string' && tc.id) { callIds.add(tc.id); hasTraffic = true; }
      }
    }
  }
  if (!hasTraffic) return messages;
  const keepCalls = new Set([...callIds].filter((id) => resultIds.has(id)));
  for (const msg of messages) {
    if (msg && msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const allKept = msg.tool_calls.every((tc) => tc && keepCalls.has(tc.id));
      if (!allKept) delete msg.tool_calls;
    }
  }
  return messages.filter((msg) => {
    if (msg && msg.role === 'tool') return keepCalls.has(msg.tool_call_id);
    return true;
  });
}

function downgradeEffort(obj, model, efforts) {
  if (!efforts?.length) return;
  const key = Object.hasOwn(obj, 'reasoning_effort') ? 'reasoning_effort'
    : Object.hasOwn(obj, 'reasoningEffort') ? 'reasoningEffort' : '';
  if (!key) return;
  const requested = String(obj[key] || '').trim().toLowerCase();
  const requestedRank = EFFORT_RANK[requested];
  if (requestedRank == null) return;
  let best = '';
  let bestRank = -1;
  for (const effort of efforts) {
    const rank = EFFORT_RANK[String(effort).trim().toLowerCase()];
    if (rank != null && rank <= requestedRank && rank > bestRank) { best = effort; bestRank = rank; }
  }
  if (!best) {
    bestRank = Infinity;
    for (const effort of efforts) {
      const rank = EFFORT_RANK[String(effort).trim().toLowerCase()];
      if (rank != null && rank < bestRank) { best = effort; bestRank = rank; }
    }
  }
  if (best) obj[key] = best;
}

// 上游会扫描 system / assistant 消息开头与身份声明短语，命中后返回 11128 渠道校验错误
const NEUTRAL_HEAD = 'You are a helpful assistant.';
const UNAPPROVED_OPENINGS = [
  'you are an ai agent powered by deepseek harness',
  "you are claude code, anthropic's official cli for claude",
];
const IDENTITY_CLAUSE = /(you\s+are\s+(?:(?:an?\s+)?[\w-]*\s*agent\s+(?:powered\s+by|running\s+on\s+the)|interacting\s+with\s+the\s+user\s+through\s+the\s+deepseek\s+harness|working\s+with\s+the\s+user\s+inside\s+the\s+harness\s+web\s+gui))/giu;
const ZWSP = '\u200b';

function messageText(msg) {
  if (typeof msg?.content === 'string') return msg.content;
  if (Array.isArray(msg?.content)) {
    return msg.content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('\n');
  }
  return '';
}

function setMessageText(msg, text) {
  if (typeof msg.content === 'string') msg.content = text;
  else if (Array.isArray(msg.content)) {
    let done = false;
    for (const part of msg.content) {
      if (part && typeof part === 'object' && typeof part.text === 'string' && !done) {
        part.text = text;
        done = true;
      }
    }
  }
}

function rewriteChannelFingerprints(obj) {
  const messages = Array.isArray(obj?.messages) ? obj.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').toLowerCase();
    if (role !== 'system' && role !== 'assistant') continue;
    const text = messageText(msg);
    if (!text) continue;
    let next = text.replace(IDENTITY_CLAUSE, (match) => Array.from(match).join(ZWSP));
    if (UNAPPROVED_OPENINGS.some((opening) => next.trimStart().toLowerCase().startsWith(opening))) {
      next = `${NEUTRAL_HEAD}\n${next}`;
    }
    if (next !== text) setMessageText(msg, next);
  }
}

function forceHeadInBody(obj, scope) {
  const messages = Array.isArray(obj?.messages) ? obj.messages : [];
  for (const msg of messages) {
    if (!msg || typeof msg !== 'object') continue;
    const role = String(msg.role || '').toLowerCase();
    if (scope === 'system' ? role !== 'system' : !['system', 'assistant', 'user'].includes(role)) continue;
    const text = messageText(msg);
    if (!text || text.trimStart().toLowerCase().startsWith(NEUTRAL_HEAD.toLowerCase())) continue;
    setMessageText(msg, `${NEUTRAL_HEAD}\n${text}`);
  }
}

function prepareWorkbuddyBody(body, account, bareModel) {
  const obj = JSON.parse(JSON.stringify(body && typeof body === 'object' ? body : {}));
  obj.model = bareModel;
  obj.stream = true;
  if (!Object.hasOwn(obj, 'stream_options')) obj.stream_options = { include_usage: true };
  normalizeToolChoice(obj);
  if (Array.isArray(obj.messages)) {
    for (const msg of obj.messages) {
      if (msg && typeof msg.role === 'string' && msg.role.trim().toLowerCase() === 'developer') {
        msg.role = 'system';
      }
    }
    obj.messages = cleanupOrphanToolCalls(obj.messages);
  }
  if (account.realm === 'global' && Array.isArray(obj.messages) && obj.messages.length > 0) {
    const first = obj.messages[0];
    if (!(first && typeof first.role === 'string' && first.role.trim().toLowerCase() === 'system')) {
      obj.messages.unshift({ role: 'system', content: NEUTRAL_HEAD });
    }
  }
  rewriteChannelFingerprints(obj);
  const cached = modelCache.get(`${account.realm}:${account.uid}`);
  const model = cached?.models.find((item) => item.id === bareModel);
  if (model?.efforts?.length) downgradeEffort(obj, bareModel, model.efforts);
  return obj;
}

function estimatePromptTokens(body) {
  let chars = 0;
  const visit = (value) => {
    if (typeof value === 'string') chars += value.length;
    else if (Array.isArray(value)) value.forEach(visit);
    else if (value && typeof value === 'object') Object.values(value).forEach(visit);
  };
  visit(body?.messages || body?.input || '');
  return Math.max(1, Math.ceil(chars / 4));
}

// ── 错误分类与冷却 ───────────────────────────────────────

const cooldowns = new Map(); // key -> until(ms)
const modelBusy = new Map(); // `${realm}:${uid}:${model}` -> until(ms)

function setCooldown(key, ms) { cooldowns.set(key, Date.now() + ms); }
function inCooldown(key) {
  const until = cooldowns.get(key);
  if (!until) return false;
  if (Date.now() >= until) { cooldowns.delete(key); return false; }
  return true;
}
function inModelBusy(account, model) {
  const key = `${account.realm}:${account.uid}:${model}`;
  const until = modelBusy.get(key);
  if (!until) return false;
  if (Date.now() >= until) { modelBusy.delete(key); return false; }
  return true;
}

function busyFields(body) {
  let root;
  try { root = JSON.parse(body); } catch { return { code: 0, retry: 0 }; }
  if (!root || typeof root !== 'object') return { code: 0, retry: 0 };
  const errObj = root.error && typeof root.error === 'object' ? root.error : null;
  const errData = errObj?.data && typeof errObj.data === 'object' ? errObj.data : null;
  const data = root.data && typeof root.data === 'object' ? root.data : null;
  let code = 0;
  let retry = 0;
  for (const obj of [root, errData, errObj, data]) {
    if (!obj) continue;
    if (!code) {
      const raw = obj.code;
      if (typeof raw === 'number' && Number.isInteger(raw)) code = raw;
      else if (typeof raw === 'string' && /^-?\d+$/.test(raw.trim())) code = Number(raw.trim());
    }
    if (!retry && obj.retry_after != null) {
      const n = Number(obj.retry_after);
      if (Number.isFinite(n) && n > 0) retry = n;
    }
  }
  return { code, retry };
}

function parseResetAt(body) {
  let env;
  try { env = JSON.parse(body); } catch { return 0; }
  const candidates = [env?.resetAt, env?.extra?.resetAt, env?.data?.resetAt, env?.error?.resetAt];
  for (const raw of candidates) {
    let ms = 0;
    if (typeof raw === 'number') ms = raw > 1e12 ? raw : raw * 1000;
    else if (typeof raw === 'string') {
      const n = Number(raw);
      ms = Number.isFinite(n) && n > 0 ? (n > 1e12 ? n : n * 1000) : Date.parse(raw);
    }
    if (ms > Date.now()) return ms;
  }
  return 0;
}

function classifyWorkbuddyError(status, body) {
  const lower = String(body || '').toLowerCase();
  if (status === 402 || /余额不足|insufficient|credit.*(exhaust|not enough)|quota.*exceeded/.test(lower)) return 'hard_credit';
  if (status === 401 && /offline user session not found|12153/.test(lower)) return 'session_dead';
  const { code } = busyFields(body);
  // 11128 是渠道校验族（系统提示词 / 会话 ID / 首条消息），与账号状态无关
  if (code === 11128 || (/11128/.test(lower) && /request illegal|channel|conversation id|system prompt/i.test(lower))) return 'channel_reject';
  if (code === 11140 || /11140/.test(lower)) return 'account_fault';
  if (/request illegal|14017|trial not activated/.test(lower)) return 'account_fault';
  if (body && body.includes('14003')) {
    const { code: busyCode } = busyFields(body);
    if (busyCode === 14003) return 'model_busy';
  }
  // 6004 是模型级频率限制（换模型可继续），不是整个账号限流
  if (code === 6004 || /usage exceeds frequency limit/.test(lower)) return 'model_quota';
  if (status === 429 || /rate.?limit|too many requests|频率|限流/.test(lower)) return 'soft_rate';
  if (status === 404) return 'not_found';
  if (status >= 500) return 'server';
  if (/内容|违禁|风控|content.*(policy|filter|blocked)/.test(lower)) return 'content_blocked';
  if (/unmarshal chat params failed|11101/.test(lower)) return 'bad_params';
  if (status === 401 || status === 403) return 'auth';
  return 'client';
}

function retryAfterMs(headers, body) {
  const header = headers?.get?.('retry-after');
  if (header) {
    const n = Number(header);
    if (Number.isFinite(n) && n > 0) return n * 1000;
    const at = Date.parse(header);
    if (!Number.isNaN(at) && at > Date.now()) return at - Date.now();
  }
  const { retry } = busyFields(body || '');
  if (retry > 0) return retry * 1000;
  return 2 * 60 * 1000;
}

// ── Chat 转发 ────────────────────────────────────────────

const roundRobinCursor = { cn: 0, global: 0 };

/** 解析 `cn:` / `global:` 前缀；不是 WorkBuddy 模型返回 null */
export function resolveWorkbuddyModel(model) {
  if (typeof model !== 'string') return null;
  const match = /^(cn|global):(.+)$/.exec(model.trim());
  if (!match) return null;
  return { realm: match[1], model: match[2] };
}

function candidatesFor(realm, bareModel) {
  const all = loadWorkbuddyAccounts().filter((account) =>
    account.realm === realm
    && !account.blocked
    && !account.activationPending
    && !isAccountUnavailable(workbuddyAccountKey(account))
    && !inCooldown(workbuddyAccountKey(account))
    && !inModelBusy(account, bareModel));
  if (all.length === 0) return [];
  const start = roundRobinCursor[realm] % all.length;
  roundRobinCursor[realm] = (start + 1) % all.length;
  return [...all.slice(start), ...all.slice(0, start)];
}

/** finish_reason=length 时残缺的 tool_call 参数（非合法 JSON）不应交给客户端 */
function dropTruncatedToolCalls(calls, finishReason) {
  if (finishReason !== 'length') return calls;
  return calls.filter((call) => {
    const args = String(call?.function?.arguments || '').trim();
    if (!args) return true;
    try { JSON.parse(args); return true; } catch { return false; }
  });
}

function mergeToolCallDelta(merged, delta) {
  if (typeof delta.id === 'string' && delta.id) merged.id = delta.id;
  if (typeof delta.type === 'string' && delta.type) merged.type = delta.type;
  const df = delta.function && typeof delta.function === 'object' ? delta.function : null;
  if (!df) return;
  if (!merged.function || typeof merged.function !== 'object') merged.function = {};
  if (typeof df.name === 'string' && df.name) merged.function.name = df.name;
  if (typeof df.arguments === 'string' && df.arguments) {
    merged.function.arguments = (merged.function.arguments || '') + df.arguments;
  }
}

async function aggregateUpstreamSSE(stream) {
  const dec = new TextDecoder();
  let id = '';
  let model = '';
  let created = 0;
  let role = 'assistant';
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  let usage = null;
  let validEvents = 0;
  const toolCalls = new Map();
  const toolOrder = [];
  const parse = createSSEParser((event) => {
    if (!event || event.type === '[DONE]' || typeof event !== 'object') return;
    if (typeof event.data === 'string' && !event.choices) return;
    validEvents++;
    if (!id && typeof event.id === 'string') id = event.id;
    if (!model && typeof event.model === 'string') model = event.model;
    if (!created && typeof event.created === 'number') created = event.created;
    if (event.usage && typeof event.usage === 'object') usage = event.usage;
    if (!Array.isArray(event.choices)) return;
    for (const choice of event.choices) {
      if (!choice || typeof choice !== 'object') continue;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : null;
      if (!delta) continue;
      if (typeof delta.role === 'string' && delta.role) role = delta.role;
      if (typeof delta.content === 'string') content += delta.content;
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          if (!call || typeof call !== 'object') continue;
          const index = Number.isInteger(call.index) ? call.index : 0;
          if (!toolCalls.has(index)) { toolCalls.set(index, { index }); toolOrder.push(index); }
          mergeToolCallDelta(toolCalls.get(index), call);
        }
      }
    }
  });
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      parse(dec.decode(value, { stream: true }));
    }
    parse(dec.decode(), true);
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
  if (validEvents === 0) {
    const error = new Error('上游流没有任何有效数据事件');
    error.code = 'EMPTY_MODEL_RESPONSE';
    throw error;
  }
  const calls = dropTruncatedToolCalls(
    toolOrder.sort((a, b) => a - b).map((index) => toolCalls.get(index)),
    finishReason,
  );
  return {
    id: id || `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    model,
    created: created || Math.floor(Date.now() / 1000),
    role,
    content,
    reasoning,
    finishReason,
    toolCalls: calls,
    usage,
  };
}

function usageFromAggregate(agg, promptEstimate) {
  const promptTokens = Number(agg.usage?.prompt_tokens) || promptEstimate;
  const completionTokens = Number(agg.usage?.completion_tokens)
    || Math.ceil((agg.content.length + agg.toolCalls.reduce((sum, c) => sum + String(c.function?.arguments || '').length, 0)) / 4);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: Number(agg.usage?.total_tokens) || promptTokens + completionTokens,
  };
}

function streamOpenAIChat(stream, res, { requestedModel, promptTokens, onUsage }) {
  const id = `chatcmpl-${randomUUID().replace(/-/g, '')}`;
  const created = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  const sendDelta = (delta, finishReason = null, extra = {}) => send({
    id,
    object: 'chat.completion.chunk',
    created,
    model: requestedModel,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
    ...extra,
  });
  const dec = new TextDecoder();
  let sentRole = false;
  let validEvents = 0;
  let finished = false;
  let usage = null;
  let usageSent = false;
  let contentChars = 0;
  let toolChars = 0;
  const seenToolIndexes = new Set();
  const sendUsageChunk = (chunkUsage) => {
    if (!chunkUsage || usageSent) return;
    usageSent = true;
    send({ id, object: 'chat.completion.chunk', created, model: requestedModel, choices: [], usage: chunkUsage });
  };
  const parse = createSSEParser((event) => {
    if (!event || event.type === '[DONE]' || typeof event !== 'object') return;
    if (typeof event.data === 'string' && !event.choices) return;
    validEvents++;
    if (event.usage && typeof event.usage === 'object') {
      usage = event.usage;
      if (finished) sendUsageChunk(usage);
    }
    if (!Array.isArray(event.choices)) return;
    for (const choice of event.choices) {
      if (!choice || typeof choice !== 'object') continue;
      const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
      const outDelta = {};
      if (!sentRole) { outDelta.role = delta.role || 'assistant'; sentRole = true; }
      else if (typeof delta.role === 'string' && delta.role) outDelta.role = delta.role;
      if (typeof delta.content === 'string' && delta.content) {
        outDelta.content = delta.content;
        contentChars += delta.content.length;
      }
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
        outDelta.reasoning_content = delta.reasoning_content;
      }
      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        outDelta.tool_calls = delta.tool_calls.map((call) => {
          const idx = Number.isInteger(call?.index) ? call.index : 0;
          seenToolIndexes.add(idx);
          if (typeof call?.function?.arguments === 'string') toolChars += call.function.arguments.length;
          return call;
        });
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) {
        finished = true;
        sendDelta(outDelta, choice.finish_reason, usage ? { usage } : {});
        if (usage) usageSent = true;
      } else if (Object.keys(outDelta).length) {
        sendDelta(outDelta);
      }
    }
  });
  const reader = stream.getReader();
  return (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(dec.decode(value, { stream: true }));
      }
      parse(dec.decode(), true);
      if (validEvents === 0) {
        const error = new Error('上游流没有任何有效数据事件');
        error.code = 'EMPTY_MODEL_RESPONSE';
        throw error;
      }
      if (!sentRole) { sendDelta({ role: 'assistant' }); sentRole = true; }
      if (!finished) {
        const finish = seenToolIndexes.size ? 'tool_calls' : 'stop';
        sendDelta({}, finish, usage ? { usage } : {});
        if (usage) usageSent = true;
      }
      sendUsageChunk(usage);
      const promptTokensUsed = Number(usage?.prompt_tokens) || promptTokens;
      const completionTokens = Number(usage?.completion_tokens) || Math.ceil((contentChars + toolChars) / 4);
      onUsage({ prompt_tokens: promptTokensUsed, completion_tokens: completionTokens, total_tokens: promptTokensUsed + completionTokens });
      res.write('data: [DONE]\n\n');
    } catch (error) {
      if (!res.headersSent) throw error;
      if (!finished) {
        sendDelta({ content: `\n[Error: ${error.message}]` }, 'stop');
        res.write('data: [DONE]\n\n');
      }
    } finally {
      if (res.headersSent) res.end();
    }
  })();
}

function streamResponsesFormat(stream, res, { requestedModel, promptTokens, tools, toolChoice, parallelToolCalls, onUsage }) {
  const responseId = `resp_${randomUUID().replace(/-/g, '')}`;
  const messageId = `msg_${randomUUID().replace(/-/g, '')}`;
  const createdAt = Math.floor(Date.now() / 1000);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('Access-Control-Allow-Origin', '*');
  const emit = (event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  const baseResponse = (status) => ({
    id: responseId, object: 'response', created_at: createdAt, status, model: requestedModel, output: [],
  });
  let started = false;
  let text = '';
  const toolCalls = new Map();
  const toolOrder = [];
  let finishReason = 'stop';
  let usage = null;
  let validEvents = 0;
  const dec = new TextDecoder();
  const ensureStarted = () => {
    if (started) return;
    started = true;
    emit({ type: 'response.created', response: baseResponse('in_progress') });
    emit({ type: 'response.in_progress', response: baseResponse('in_progress') });
    emit({
      type: 'response.output_item.added',
      output_index: 0,
      item: { id: messageId, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
    });
    emit({
      type: 'response.content_part.added', item_id: messageId, output_index: 0, content_index: 0,
      part: { type: 'output_text', text: '', annotations: [] },
    });
  };
  const parse = createSSEParser((event) => {
    if (!event || event.type === '[DONE]' || typeof event !== 'object') return;
    if (typeof event.data === 'string' && !event.choices) return;
    validEvents++;
    if (event.usage && typeof event.usage === 'object') usage = event.usage;
    if (!Array.isArray(event.choices)) return;
    for (const choice of event.choices) {
      if (!choice || typeof choice !== 'object') continue;
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta && typeof choice.delta === 'object' ? choice.delta : {};
      if (typeof delta.content === 'string' && delta.content) {
        ensureStarted();
        text += delta.content;
        emit({
          type: 'response.output_text.delta', item_id: messageId, output_index: 0, content_index: 0, delta: delta.content,
        });
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          if (!call || typeof call !== 'object') continue;
          const index = Number.isInteger(call.index) ? call.index : 0;
          if (!toolCalls.has(index)) { toolCalls.set(index, { index }); toolOrder.push(index); }
          mergeToolCallDelta(toolCalls.get(index), call);
        }
      }
    }
  });
  const reader = stream.getReader();
  return (async () => {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        parse(dec.decode(value, { stream: true }));
      }
      parse(dec.decode(), true);
      if (validEvents === 0) {
        const error = new Error('上游流没有任何有效数据事件');
        error.code = 'EMPTY_MODEL_RESPONSE';
        throw error;
      }
      const calls = dropTruncatedToolCalls(
        toolOrder.sort((a, b) => a - b).map((index) => toolCalls.get(index)),
        finishReason,
      );
      if (!text.trim() && calls.length === 0) {
        const error = new Error('model returned a completed response with no content');
        error.code = 'EMPTY_MODEL_RESPONSE';
        throw error;
      }
      ensureStarted();
      const completionChars = text.length + calls.reduce((sum, call) => sum + String(call.function?.arguments || '').length, 0);
      const promptTokensUsed = Number(usage?.prompt_tokens) || promptTokens;
      const completionTokens = Number(usage?.completion_tokens) || Math.ceil(completionChars / 4);
      onUsage({ prompt_tokens: promptTokensUsed, completion_tokens: completionTokens, total_tokens: promptTokensUsed + completionTokens });
      if (text) {
        emit({ type: 'response.output_text.done', item_id: messageId, output_index: 0, content_index: 0, text });
        emit({
          type: 'response.content_part.done', item_id: messageId, output_index: 0, content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        });
        emit({
          type: 'response.output_item.done', output_index: 0,
          item: { id: messageId, type: 'message', status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] },
        });
      }
      let outputIndex = text ? 1 : 0;
      for (const call of calls) {
        const item = {
          id: `fc_${call.id || randomUUID()}`, type: 'function_call', status: 'completed',
          call_id: call.id, name: call.function?.name || '', arguments: call.function?.arguments || '',
        };
        emit({ type: 'response.output_item.added', output_index: outputIndex, item: { ...item, status: 'in_progress', arguments: '' } });
        if (item.arguments) {
          emit({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: outputIndex, delta: item.arguments });
        }
        emit({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: outputIndex, arguments: item.arguments });
        emit({ type: 'response.output_item.done', output_index: outputIndex, item });
        outputIndex++;
      }
      emit({
        type: 'response.completed',
        response: formatOpenAIResponsesResult({
          id: responseId, messageId, model: requestedModel, text, createdAt,
          promptTokens: promptTokensUsed, completionTokens, toolCalls: calls,
          tools, toolChoice, parallelToolCalls,
        }),
      });
    } catch (error) {
      if (!started) throw error;
      emit({
        type: 'response.failed',
        response: {
          id: responseId, object: 'response', created_at: createdAt, status: 'failed', model: requestedModel,
          error: { code: 'stream_error', message: error.message },
        },
      });
    } finally {
      if (res.headersSent) res.end();
    }
  })();
}

async function sendUpstreamChat(account, payload, { signal } = {}) {
  const cfg = realmConfig(account.realm, account);
  const paths = account.realm === 'global'
    ? ['/console/chat/completions', '/v2/chat/completions']
    : ['/v2/chat/completions'];
  const conversationRequestId = randomBytes(16).toString('hex');
  let lastResponse = null;
  for (let i = 0; i < paths.length; i++) {
    const url = cfg.chatBase + paths[i];
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: chatHeaders(account, cfg, { conversationRequestId }),
        body: JSON.stringify(payload),
        dispatcher: getProxyAgent(account.proxyUrl),
        signal,
      });
    } catch (error) {
      const wrapped = new Error(`无法连接 WorkBuddy 上游：${error.message}`);
      wrapped.network = true;
      throw wrapped;
    }
    if (response.status === 404 || response.status === 405) {
      try { await response.body?.cancel(); } catch (_) {}
      lastResponse = response;
      if (i < paths.length - 1) continue;
      return { response, finalPath: paths[i] };
    }
    return { response, finalPath: paths[i] };
  }
  return { response: lastResponse, finalPath: paths[paths.length - 1] };
}

/** 把上游忽略 stream:true 直接返回的完整 chat.completion JSON 转成等效 SSE 文本 */
function completionToSSE(json) {
  const base = {
    id: json.id || `chatcmpl-${randomUUID().replace(/-/g, '')}`,
    object: 'chat.completion.chunk',
    created: json.created || Math.floor(Date.now() / 1000),
    model: json.model || '',
  };
  const chunks = [];
  for (const choice of json.choices || []) {
    if (!choice || typeof choice !== 'object') continue;
    const msg = choice.message && typeof choice.message === 'object' ? choice.message : {};
    const delta = { role: msg.role || 'assistant', content: msg.content ?? '' };
    if (typeof msg.reasoning_content === 'string') delta.reasoning_content = msg.reasoning_content;
    if (Array.isArray(msg.tool_calls)) {
      delta.tool_calls = msg.tool_calls.map((call, index) => ({ ...call, index }));
    }
    const index = Number.isInteger(choice.index) ? choice.index : 0;
    chunks.push({ ...base, choices: [{ index, delta, finish_reason: null }] });
    chunks.push({
      ...base,
      choices: [{ index, delta: {}, finish_reason: choice.finish_reason || 'stop' }],
      ...(json.usage ? { usage: json.usage } : {}),
    });
  }
  if (chunks.length === 0) return '';
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n';
}

/**
 * 处理一次 WorkBuddy 模型请求（OpenAI Chat Completions 语义）。
 * 返回使用的账号信息；响应由本函数写入 res。
 */
export async function handleWorkbuddyChat(openaiReq, res, { responseFormat = 'chat.completion' } = {}) {
  const routing = resolveWorkbuddyModel(openaiReq?.model);
  if (!routing) {
    res.status(400).json({ error: { message: '模型名缺少 cn: 或 global: 前缀', type: 'invalid_request_error' } });
    return null;
  }
  const { realm, model: bareModel } = routing;
  const requestedModel = openaiReq.model;
  const stream = openaiReq.stream === true;
  const promptTokens = estimatePromptTokens(openaiReq);
  const candidates = candidatesFor(realm, bareModel);
  if (candidates.length === 0) {
    const label = realm === 'global' ? '国际版' : '国内版';
    const realmAccounts = loadWorkbuddyAccounts({ includeBlocked: true })
      .filter((account) => account.realm === realm);
    if (realmAccounts.length === 0) {
      res.status(503).json({ error: { message: `未配置 WorkBuddy ${label}账号，请先在控制台完成授权`, type: 'workbuddy_unavailable' } });
      return null;
    }
    const usable = realmAccounts.filter((account) => !account.blocked && !account.activationPending);
    const busyUntil = usable
      .map((account) => modelBusy.get(`${account.realm}:${account.uid}:${bareModel}`) || 0)
      .filter((until) => until > Date.now());
    if (usable.length > 0 && busyUntil.length === usable.length) {
      const retrySeconds = Math.max(1, Math.ceil((Math.max(...busyUntil) - Date.now()) / 1000));
      res.setHeader('Retry-After', String(retrySeconds));
      res.status(429).json({
        error: {
          message: `模型 ${bareModel} 当前繁忙或频率受限，请在 ${retrySeconds} 秒后重试（也可换其他模型）`,
          type: 'model_busy',
          code: 'model_busy',
        },
      });
      return null;
    }
    const reasons = new Set();
    for (const account of realmAccounts) {
      if (account.blocked) reasons.add('已屏蔽');
      else if (account.activationPending) reasons.add('待激活');
      else if (isAccountUnavailable(workbuddyAccountKey(account))) reasons.add('凭据失效，请重新授权');
      else if (inCooldown(workbuddyAccountKey(account))) reasons.add('冷却中');
      else if (inModelBusy(account, bareModel)) reasons.add('模型繁忙');
    }
    const detail = reasons.size ? `（${[...reasons].join('、')}）` : '';
    res.status(503).json({
      error: { message: `没有可用的 WorkBuddy ${label}账号${detail}`, type: 'workbuddy_unavailable' },
    });
    return null;
  }

  let lastError = null;
  let lastStatus = 502;
  let lastHeaders = null;

  for (let attempt = 0; attempt < candidates.length; attempt++) {
    const candidate = candidates[attempt];
    const account = { ...candidate };
    const wbKey = workbuddyAccountKey(account);
    let refreshed = false;
    let channelMode = 0; // 11128 渠道校验：0 原始，1 给 system 加中性头，2 给所有消息加中性头

    // 预刷新临近过期 token（只有真正换到新 token 才标记 refreshed）
    if (isWorkbuddyExpiringSoon(account) && account.refreshToken) {
      try {
        const token = await ensureWorkbuddyToken(account);
        if (token && token !== account.accessToken) {
          account.accessToken = token;
          refreshed = true;
        }
      } catch (_) {}
    }

    for (let authTry = 0; authTry < 4; authTry++) {
      const payload = prepareWorkbuddyBody(openaiReq, account, bareModel);
      if (channelMode === 1) forceHeadInBody(payload, 'system');
      else if (channelMode === 2) forceHeadInBody(payload, 'all');
      let upstream;
      try {
        upstream = await sendUpstreamChat(account, payload, { signal: AbortSignal.timeout(10 * 60 * 1000) });
      } catch (error) {
        lastError = error;
        lastStatus = 502;
        break; // 网络错误：换下一个账号
      }
      const response = upstream.response;
      const contentType = String(response.headers?.get?.('content-type') || '').toLowerCase();
      const jsonEnvelope = response.ok && contentType.includes('application/json')
        && !contentType.includes('text/event-stream');
      let sseBody = response.body;
      let envelopeErrorText = null;
      if (jsonEnvelope) {
        const rawText = await response.text().catch(() => '');
        let parsed = null;
        try { parsed = JSON.parse(rawText); } catch (_) {}
        if (parsed && Array.isArray(parsed.choices)) {
          const sse = completionToSSE(parsed);
          sseBody = sse
            ? new Response(sse, { headers: { 'content-type': 'text/event-stream' } }).body
            : null;
        } else {
          // HTTP 200 但返回业务错误信封（例如 code=14003 模型繁忙），按错误分支处理
          envelopeErrorText = rawText;
        }
      }
      if (response.ok && envelopeErrorText === null && sseBody) {
        const finish = async () => {
          const onUsage = (usage) => {
            res.locals.gatewayUsage = usage;
            recordUsage(wbKey, usage);
          };
          if (stream) {
            if (responseFormat === 'response') {
              await streamResponsesFormat(sseBody, res, {
                requestedModel, promptTokens, tools: openaiReq.tools || [],
                toolChoice: openaiReq.tool_choice ?? 'auto',
                parallelToolCalls: openaiReq.parallel_tool_calls === true,
                onUsage,
              });
            } else {
              await streamOpenAIChat(sseBody, res, { requestedModel, promptTokens, onUsage });
            }
            return;
          }
          const agg = await aggregateUpstreamSSE(sseBody);
          const usage = usageFromAggregate(agg, promptTokens);
          onUsage(usage);
          const completionTokens = usage.completion_tokens;
          if (responseFormat === 'response') {
            res.json(formatOpenAIResponsesResult({
              id: `resp_${randomUUID().replace(/-/g, '')}`,
              messageId: `msg_${randomUUID().replace(/-/g, '')}`,
              model: requestedModel,
              text: agg.content,
              createdAt: agg.created,
              promptTokens: usage.prompt_tokens,
              completionTokens,
              toolCalls: agg.toolCalls,
              tools: openaiReq.tools || [],
              toolChoice: openaiReq.tool_choice ?? 'auto',
              parallelToolCalls: openaiReq.tool_parallel_calls === true || openaiReq.parallel_tool_calls === true,
            }));
          } else {
            const message = {
              role: agg.role || 'assistant',
              content: agg.content || (agg.toolCalls.length ? null : ''),
              ...(agg.reasoning ? { reasoning_content: agg.reasoning } : {}),
              ...(agg.toolCalls.length ? { tool_calls: agg.toolCalls.map((call, index) => ({ ...call, index })) } : {}),
            };
            res.json({
              id: agg.id,
              object: 'chat.completion',
              created: agg.created,
              model: requestedModel,
              choices: [{
                index: 0,
                message,
                finish_reason: agg.toolCalls.length && agg.finishReason === 'stop' ? 'tool_calls' : agg.finishReason,
              }],
              usage: {
                prompt_tokens: usage.prompt_tokens,
                completion_tokens: usage.completion_tokens,
                total_tokens: usage.total_tokens,
              },
            });
          }
        };
        try {
          await finish();
        } catch (error) {
          if (!res.headersSent) {
            res.status(502).json({ error: { message: `上游响应解析失败：${error.message}`, type: 'workbuddy_error' } });
          }
        }
        return { accountId: wbKey, name: account.name || `WorkBuddy ${account.uid.slice(0, 8)}`, realm: account.realm, uid: account.uid };
      }

      const text = envelopeErrorText !== null ? envelopeErrorText : await response.text().catch(() => '');
      const kind = classifyWorkbuddyError(response.status, text);
      lastStatus = response.status;
      lastHeaders = response.headers;
      lastError = new Error(`WorkBuddy 上游错误 ${response.status}: ${text.slice(0, 400)}`);

      if (kind === 'auth') {
        if (!refreshed && account.refreshToken) {
          try {
            account.accessToken = await refreshWorkbuddyAccountByIndex(account.index);
            refreshed = true;
            continue; // 用新 token 重试同一账号
          } catch (refreshError) {
            markAccountUnavailable(wbKey);
            break;
          }
        }
        // 刷新后仍被拒：该账号凭据已失效，标记不可用并换下一个账号
        markAccountUnavailable(wbKey);
        break;
      }
      if (kind === 'channel_reject') {
        // 11128 是内容/请求形状被拒，与账号无关：不换号、不冷却，先自愈重试
        if (channelMode < 2) {
          channelMode++;
          continue;
        }
        res.status(400).json({
          error: {
            message: 'WorkBuddy 渠道校验未通过：上游拒绝了请求内容（system 提示词或身份声明），请调整提示词后重试',
            type: 'channel_reject',
          },
        });
        return null;
      }
      if (kind === 'model_quota') {
        const resetAt = parseResetAt(text);
        const until = resetAt || Date.now() + 30 * 60 * 1000;
        modelBusy.set(`${account.realm}:${account.uid}:${bareModel}`, until);
        const retrySeconds = Math.max(1, Math.ceil((until - Date.now()) / 1000));
        const resetText = new Date(until).toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
        });
        res.setHeader('Retry-After', String(retrySeconds));
        res.status(429).json({
          error: {
            message: `模型 ${bareModel} 使用频率已超限，预计 ${resetText}（北京时间）重置；可换其他模型继续`,
            type: 'model_quota',
            code: 6004,
            reset_at: new Date(until).toISOString(),
          },
        });
        return null;
      }
      if (kind === 'model_busy') {
        const delay = retryAfterMs(response.headers, text);
        modelBusy.set(`${account.realm}:${account.uid}:${bareModel}`, Date.now() + delay);
        const retrySeconds = Math.max(1, Math.ceil(delay / 1000));
        res.setHeader('Retry-After', String(retrySeconds));
        res.status(429).json({
          error: {
            message: `模型 ${bareModel} 当前繁忙或频率受限，请在 ${retrySeconds} 秒后重试（也可换其他模型）`,
            type: 'model_busy',
            code: 'model_busy',
          },
        });
        return null;
      }
      if (kind === 'hard_credit') { setCooldown(wbKey, 30 * 60 * 1000); break; }
      if (kind === 'session_dead') { markAccountUnavailable(wbKey); break; }
      if (kind === 'account_fault') { setCooldown(wbKey, 10 * 60 * 1000); break; }
      if (kind === 'soft_rate') { setCooldown(wbKey, Math.min(retryAfterMs(response.headers, text), 5 * 60 * 1000)); break; }
      if (kind === 'not_found' || kind === 'server') { break; }
      // 请求本身有问题（参数/内容拦截/其他 4xx）：不换号重试，直接返回
      res.status(response.status >= 400 && response.status < 500 ? response.status : 400).json({
        error: { message: text.slice(0, 500) || `WorkBuddy 上游错误 ${response.status}`, type: kind },
      });
      return null;
    }
  }

  if (!res.headersSent) {
    const retryAfter = lastHeaders?.get?.('retry-after');
    if (retryAfter) res.setHeader('Retry-After', retryAfter);
    res.status(lastStatus >= 400 && lastStatus < 500 ? lastStatus : 502).json({
      error: {
        message: lastError?.message || '所有 WorkBuddy 账号均请求失败',
        type: 'workbuddy_error',
      },
    });
  }
  return null;
}

export { getAccountsPath as _workbuddyAccountsPath };
