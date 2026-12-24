/**
 * EdgeOne Makers Cloud Functions (Node.js) 入口
 *
 * 使用静态 import 让构建器完整打包 src/ 及其 npm 依赖（express、undici 等）。
 * serverlessEnv.js 必须放在第一行，确保其他模块读取 DATA_DIR 前已设为可写 /tmp 目录。
 */
import '../src/serverlessEnv.js';
import express from 'express';
import { hydrateFromCloud, flushPending, enabled as persistEnabled } from '../src/persist.js';
import { app as coreApp, initServerlessState } from '../src/index.js';

let initialized = false;
let initPromise = null;

async function ensureReady() {
  if (initialized) return;
  if (!initPromise) {
    initPromise = (async () => {
      await hydrateFromCloud();
      initServerlessState();
      initialized = true;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const app = express();
app.set('trust proxy', true);

app.use(async (req, res, next) => {
  try {
    await ensureReady();

    // 在 Serverless 环境中，写操作返回响应前立即 flush 到 Supabase，避免函数冻结丢数据
    if (persistEnabled && MUTATING_METHODS.has(req.method)) {
      const origEnd = res.end.bind(res);
      let flushed = false;
      res.end = (...args) => {
        if (flushed) return origEnd(...args);
        flushed = true;
        flushPending()
          .catch((e) => console.error('[edgeone] flushPending 失败:', e.message))
          .finally(() => origEnd(...args));
        return res;
      };
    }

    // SPA 页面回退：非 API 路径的 GET 请求返回 index.html（EdgeOne 静态托管会处理 /app.js /style.css 等）
    if (req.method === 'GET' && !req.accepts('html')) return next();
    if (
      /^\/(api|v1|auth|p|health|chat|responses)(\/|$)/.test(req.path) ||
      req.path.startsWith('/cloud-function/')
    ) {
      return coreApp(req, res, next);
    }
    // 返回内嵌的 index.html 模板（静态文件由 EdgeOne 托管在相同域名下）
    res.set({ 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0', 'Content-Type': 'text/html; charset=utf-8' });
    res.send(INDEX_HTML);
  } catch (e) {
    console.error('[edgeone] 请求处理失败:', e);
    return res.status(500).json({ error: '服务异常', detail: e.message });
  }
});

// 内嵌 index.html 模板（构建时从 public/index.html 复制，避免运行时文件系统依赖）
const INDEX_HTML = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CodexPro API</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<script>
window.addEventListener('error', e => console.error('[JS ERROR]', e.message, e.filename + ':' + e.lineno));
window.addEventListener('unhandledrejection', e => console.error('[PROMISE]', e.reason));
</script>
<script src="/app.js"></script>
<script defer src="/vendor/alpine.min.js"></script>
<link rel="stylesheet" href="/style.css">
</head>
<body>
<div x-data="app()">
  <div x-show="toast" x-cloak class="toast" role="status" :class="'toast-' + (toast?.type||'info')">
    <span x-text="toast?.msg"></span>
  </div>
  <div class="app-shell" :inert="showApiKeyDialog ? '' : null">
    <aside class="sidebar" :class="{'menu-open': menuOpen}" @keydown.escape="menuOpen=false; $refs.menuToggle.focus()">
      <div class="brand">
        <img class="brand-mark" src="/favicon.svg" alt="" width="30" height="30">
        <span class="brand-name">CodexPro API</span>
        <button type="button" class="menu-toggle" x-ref="menuToggle" @click="menuOpen=!menuOpen" aria-label="菜单">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="18" x2="21" y2="18"/></svg>
        </button>
      </div>
      <nav class="nav">
        <button type="button" class="nav-item" :class="section==='dashboard'&&'active'" :aria-current="section==='dashboard' ? 'page' : null" @click="navigate('dashboard')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/></svg>
          运行总览
        </button>
        <button type="button" class="nav-item" :class="section==='accounts'&&'active'" :aria-current="section==='accounts' ? 'page' : null" @click="navigate('accounts')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 21v-2a4 4 0 00-4-4H5a4 4 0 00-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 00-3-3.87M16 3.13a4 4 0 010 7.75"/></svg>
          接入管理
        </button>
        <button type="button" class="nav-item" :class="section==='models'&&'active'" :aria-current="section==='models' ? 'page' : null" @click="navigate('models')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 2L2 7l10 5 10-5-10-5z"/><path d="M2 17l10 5 10-5"/><path d="M2 12l10 5 10-5"/></svg>
          模型可用性
        </button>
        <button type="button" class="nav-item" :class="section==='apiKeys'&&'active'" :aria-current="section==='apiKeys' ? 'page' : null" @click="navigate('apiKeys')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="8" cy="15" r="4"/><path d="m11 12 8-8 2 2m-5 1 2 2" stroke-linecap="round" stroke-linejoin="round"/></svg>
          API 密钥
        </button>
        <div class="nav-heading">监控</div>
        <button type="button" class="nav-item" :class="section==='usage'&&'active'" :aria-current="section==='usage' ? 'page' : null" @click="navigate('usage')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>
          用量与配额
        </button>
        <button type="button" class="nav-item" :class="section==='logs'&&'active'" :aria-current="section==='logs' ? 'page' : null" @click="navigate('logs')">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" aria-hidden="true"><path d="M8 6h13M8 12h13M8 18h13M3 6h.5M3 12h.5M3 18h.5"/></svg>
          请求日志
        </button>
        <button type="button" class="nav-item nav-settings" :class="section==='settings'&&'active'" :aria-current="section==='settings' ? 'page' : null" @click="navigate('settings')">
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 00.33 1.82l.06.06a2 2 0 010 2.83 2 2 0 01-2.83 0l-.06-.06a1.65 1.65 0 00-1.82-.33 1.65 1.65 0 00-1 1.51V21a2 2 0 01-4 0v-.09A1.65 1.65 0 009 19.4a1.65 1.65 0 00-1.82.33l-.06.06a2 2 0 01-2.83-2.83l.06-.06A1.65 1.65 0 004.68 15a1.65 1.65 0 00-1.51-1H3a2 2 0 010-4h.09A1.65 1.65 0 004.6 9a1.65 1.65 0 00-.33-1.82l-.06-.06a2 2 0 012.83-2.83l.06.06A1.65 1.65 0 009 4.68a1.65 1.65 0 001-1.51V3a2 2 0 014 0v.09a1.65 1.65 0 001 1.51 1.65 1.65 0 001.82-.33l.06-.06a2 2 0 012.83 2.83l-.06.06A1.65 1.65 0 0019.4 9a1.65 1.65 0 001.51 1H21a2 2 0 010 4h-.09a1.65 1.65 0 00-1.51 1z"/></svg>
          系统设置
        </button>
      </nav>
      <div class="sidebar-footer">
        <span class="service-status"><span class="dot" :class="health==='ok'?'dot-ok':health===null?'dot-gray':'dot-err'"></span>
          <span x-text="health==='ok'?'服务正常':health===null?'连接中':'异常'"></span></span>
        <span class="brand-meta" x-text="'v' + version"></span>
        <div class="theme-switcher" @click.outside="themeMenuOpen = false">
          <button type="button" class="theme-btn" @click="themeMenuOpen = !themeMenuOpen" aria-label="切换主题">
            <svg x-show="theme==='light'" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="5"/><path d="M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42"/></svg>
            <svg x-show="theme==='dark'" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.79A9 9 0 1111.21 3 7 7 0 0021 12.79z"/></svg>
            <svg x-show="theme==='system'" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/></svg>
          </button>
          <div class="theme-menu" x-show="themeMenuOpen" x-cloak>
            <button type="button" :class="theme==='light'?'active':''" @click="setTheme('light')">亮色</button>
            <button type="button" :class="theme==='dark'?'active':''" @click="setTheme('dark')">暗色</button>
            <button type="button" :class="theme==='system'?'active':''" @click="setTheme('system')">跟随系统</button>
          </div>
        </div>
        <button type="button" x-show="adminConfigured && adminAuthenticated" class="admin-logout ml-auto" @click="logoutAdmin()">退出登录</button>
      </div>
    </aside>
    <main class="main-area">
      <div class="page-header">
        <h1 class="page-title" x-ref="pageHeading" tabindex="-1" x-text="{dashboard:'运行总览',accounts:'接入管理',models:'模型可用性',usage:'用量与配额',logs:'请求日志',settings:'系统设置',apiKeys:'API 密钥'}[section]"></h1>
        <div class="overview-status" x-show="page==='dashboard'">
          <time class="mono" x-text="now"></time>
          <button type="button" class="address-copy" @click="copyTxt(baseUrl + '/v1')" title="复制客户端 Base URL" :aria-label="'复制客户端 Base URL ' + baseUrl + '/v1'">
            <span>Base URL</span>
            <code class="mono" x-text="baseUrl + '/v1'"></code>
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a1 1 0 00-1-1H4a1 1 0 00-1 1v10a1 1 0 001 1h1"/></svg>
          </button>
        </div>
      </div>
      <div class="workspace-tools" x-show="section==='accounts'" x-cloak>
        <nav class="section-switch" x-show="section==='accounts'" aria-label="接入管理视图">
          <button type="button" :aria-current="page==='accounts' ? 'page' : null" @click="navigate('accounts')">Codex 账号</button>
          <button type="button" :aria-current="page==='workbuddy' ? 'page' : null" @click="navigate('workbuddy')">WorkBuddy 账号</button>
          <button type="button" :aria-current="page==='providers' ? 'page' : null" @click="navigate('providers')">上游提供商</button>
        </nav>
      </div>
      <div class="content dashboard" x-show="page==='dashboard'">
        <div class="panel-grid">
          <div class="stat-card">
            <span class="stat-label">可用模型<svg aria-hidden="true" viewBox="0 0 24 24"><path d="M2 7l10-5 10 5-10 5z M2 12l10 5 10-5M2 17l10 5 10-5"/></svg></span>
            <span class="stat-value" x-text="availableModelsCount"></span>
          </div>
          <div class="stat-card">
            <span class="stat-label">账号数量</span>
            <span class="stat-value" x-text="accounts.length"></span>
          </div>
          <div class="stat-card">
            <span class="stat-label">请求日志（24h）</span>
            <span class="stat-value" x-text="filtLogs.length"></span>
          </div>
        </div>
        <div class="endpoints-panel">
          <h2 class="panel-heading">接口端点</h2>
          <div class="records table-wrap">
            <table>
              <thead><tr><th>方法</th><th>路径</th><th>操作</th></tr></thead>
              <tbody>
                <template x-for="ep in displayedEndpoints" :key="ep.path">
                  <tr>
                    <td><span class="method-tag" :class="'method-' + ep.m" x-text="ep.m"></span></td>
                    <td><code class="mono" x-text="ep.path"></code></td>
                    <td><button type="button" class="btn-text" @click="copyTxt(baseUrl + ep.path)" aria-label="复制完整 URL">复制</button></td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="content" x-show="page==='accounts'" x-cloak>
        <div class="card">
          <div class="account-actions" style="margin-bottom:12px;">
            <button type="button" class="btn" :disabled="loading.exportAccounts" @click="exportAccounts()">导出账号</button>
            <button type="button" class="btn" :disabled="loading.importAccountsFile" @click="document.getElementById('importFile').click()">导入账号</button>
            <input type="file" id="importFile" accept=".json" hidden @change="importAccountsFile($event)">
            <button type="button" class="btn btn-primary" @click="openAdd()">添加账号</button>
          </div>
          <div class="table-wrap">
            <table class="records account-table">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>类型</th>
                  <th>代理</th>
                  <th>Token 到期</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr x-show="codexAccounts.length===0"><td colspan="6" class="empty">暂无 Codex 账号</td></tr>
                <template x-for="(acc, idx) in codexAccounts" :key="acc.index">
                  <tr>
                    <td data-label="账号">
                      <div class="flex items-center gap-2">
                        <span x-text="acc.name || ('账号 '+(acc.index+1))"></span>
                        <span x-show="getAccountUsage(acc)?.is_member" class="badge badge-info" x-text="getAccountUsage(acc)?.plan_label"></span>
                        <span x-show="acc.blocked" class="badge badge-err">已屏蔽</span>
                      </div>
                      <div class="mono text-dim text-xs" x-text="acc.accountIdMask||''"></div>
                    </td>
                    <td data-label="类型" class="mono text-xs text-muted" x-text="acc.source||'—'"></td>
                    <td data-label="代理" class="mono text-xs">
                      <span x-text="acc.proxyDisplay || '—'" :class="acc.proxyDisplay ? 'text-muted' : 'text-dim'"></span>
                    </td>
                    <td data-label="Token 到期" class="mono text-xs" x-text="acc.tokenExp ? fmtTime(acc.tokenExp, true) : '—'"></td>
                    <td data-label="状态">
                      <span x-show="accHealth[acc.accountIdMask]" class="badge" :class="accHealth[acc.accountIdMask]&&(accHealth[acc.accountIdMask].healthy?'badge-ok':'badge-err')" x-text="accHealth[acc.accountIdMask]&&(accHealth[acc.accountIdMask].healthy?'正常':accHealth[acc.accountIdMask].reason||'异常')"></span>
                      <span x-show="!accHealth[acc.accountIdMask]" class="text-dim text-xs">—</span>
                    </td>
                    <td data-label="操作">
                      <button type="button" class="btn btn-sm" @click="toggleAccountBlocked(acc)" x-text="acc.blocked ? '解除屏蔽' : '屏蔽'"></button>
                      <button type="button" class="btn btn-sm" @click="editAccount(acc)">修改账号</button>
                      <button type="button" class="btn btn-sm btn-danger" @click="delAcc(acc.index)">删除</button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="content" x-show="page==='workbuddy'" x-cloak>
        <div class="card">
          <div class="account-actions" style="margin-bottom:12px;">
            <button type="button" class="btn" @click="checkAccountsHealth()" :class="{'btn-loading':loading.health}">健康检查</button>
            <button type="button" class="btn btn-primary" @click="openWbAdd()">+ 添加 WorkBuddy 账号</button>
          </div>
          <div class="table-wrap">
            <table class="records account-table">
              <thead>
                <tr>
                  <th>账号</th>
                  <th>版本</th>
                  <th>代理</th>
                  <th>Token 到期</th>
                  <th>状态</th>
                  <th>操作</th>
                </tr>
              </thead>
              <tbody>
                <tr x-show="workbuddyAccounts.length===0"><td colspan="6" class="empty">暂无 WorkBuddy 账号</td></tr>
                <template x-for="(acc, idx) in workbuddyAccounts" :key="acc.index">
                  <tr>
                    <td data-label="账号">
                      <div class="flex items-center gap-2">
                        <span x-text="acc.name || acc.nickname || ('WorkBuddy ' + (acc.uid || '').slice(0, 8))"></span>
                        <span x-show="acc.activationPending" class="badge badge-gray">待激活</span>
                        <span x-show="acc.blocked" class="badge badge-err">已屏蔽</span>
                      </div>
                      <div class="mono text-dim text-xs" x-text="acc.uid || acc.accountIdMask || ''"></div>
                    </td>
                    <td data-label="版本">
                      <span class="badge badge-info" x-text="acc.realmLabel || (acc.realm==='global'?'WorkBuddy 国际版':'WorkBuddy 国内版')"></span>
                    </td>
                    <td data-label="代理" class="mono text-xs">
                      <span x-text="acc.proxyDisplay || '—'" :class="acc.proxyDisplay ? 'text-muted' : 'text-dim'"></span>
                    </td>
                    <td data-label="Token 到期" class="mono text-xs" x-text="acc.tokenExp ? fmtTime(acc.tokenExp, true) : '—'"></td>
                    <td data-label="状态">
                      <span x-show="accHealth[acc.accountIdMask]" class="badge" :class="accHealth[acc.accountIdMask]&&(accHealth[acc.accountIdMask].healthy?'badge-ok':'badge-err')" x-text="accHealth[acc.accountIdMask]&&(accHealth[acc.accountIdMask].healthy?'正常':accHealth[acc.accountIdMask].reason||'异常')"></span>
                      <span x-show="!accHealth[acc.accountIdMask]" class="text-dim text-xs">—</span>
                    </td>
                    <td data-label="操作">
                      <button type="button" class="btn btn-sm" @click="toggleAccountBlocked(acc)" x-text="acc.blocked ? '解除屏蔽' : '屏蔽'"></button>
                      <button type="button" class="btn btn-sm" @click="editWbAccount(acc)">修改</button>
                      <button type="button" class="btn btn-sm btn-danger" @click="delAcc(acc.index)">删除</button>
                    </td>
                  </tr>
                </template>
              </tbody>
            </table>
          </div>
        </div>
      </div>
      <div class="content" x-show="page==='models'" x-cloak>
        <div class="page-header">
          <h2 class="panel-heading">模型可用性</h2>
          <div class="account-actions">
            <button type="button" class="btn" :disabled="loading.models" @click="loadModels()">刷新</button>
            <button type="button" class="btn btn-primary" :disabled="loading.models" @click="doRefreshModels()">探测</button>
          </div>
        </div>
        <div class="records table-wrap">
          <table>
            <thead><tr><th>模型 ID</th><th>状态</th><th>来源</th><th>延迟</th></tr></thead>
            <tbody>
              <tr x-show="models.length===0"><td class="empty" colspan="4">暂无模型</td></tr>
              <template x-for="m in models" :key="m.id">
                <tr>
                  <td><code class="mono" x-text="m.id"></code></td>
                  <td><span class="badge" :class="modelStatusClass(m)" x-text="modelStatusLabel(m)"></span></td>
                  <td><span class="text-sm text-dim" x-text="m.source||'codex'"></span></td>
                  <td><span class="text-sm" x-text="m.latency ? m.latency+'ms' : '—'"></span></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
      <div class="content" x-show="page==='providers'" x-cloak>
        <div class="page-header">
          <h2 class="panel-heading">上游提供商</h2>
          <button type="button" class="btn btn-primary" @click="openProvider()">添加提供商</button>
        </div>
        <div class="records table-wrap">
          <table>
            <thead><tr><th>名称</th><th>类型</th><th>API Keys</th><th>已声明模型</th><th>操作</th></tr></thead>
            <tbody>
              <tr x-show="providers.length===0"><td class="empty" colspan="5">暂无提供商</td></tr>
              <template x-for="(p, idx) in providers" :key="p.name">
                <tr>
                  <td x-text="p.name"></td>
                  <td><span class="badge badge-gray" x-text="p.type"></span></td>
                  <td><span class="text-sm" x-text="p.api_keys?.length || 0"></span></td>
                  <td><span class="text-sm text-dim" x-text="(p.models||'').split('\\n').filter(x=>x).length || '—'"></span></td>
                  <td class="row-actions">
                    <button type="button" class="btn-text" @click="editProvider(idx)">修改</button>
                    <button type="button" class="btn-text" @click="deleteProvider(idx)">删除</button>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
      <div class="content" x-show="page==='usage'" x-cloak>
        <div class="page-header">
          <h2 class="panel-heading">用量与配额</h2>
        </div>
        <div class="records table-wrap">
          <table>
            <thead><tr><th>账号 ID</th><th>配额剩余</th><th>已用 Token</th></tr></thead>
            <tbody>
              <tr x-show="usageData.length===0"><td class="empty" colspan="3">暂无数据</td></tr>
              <template x-for="u in usageData" :key="u.accountIdMask">
                <tr>
                  <td><code class="mono" x-text="u.accountIdMask"></code></td>
                  <td><span class="text-sm" x-text="u.remaining_pct!=null ? u.remaining_pct+'%' : '—'"></span></td>
                  <td><span class="text-sm" x-text="u.used_tokens!=null ? u.used_tokens : '—'"></span></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
      <div class="content" x-show="page==='logs'" x-cloak>
        <div class="page-header">
          <h2 class="panel-heading">请求日志</h2>
          <div class="account-actions">
            <select x-model="lf"><option value="all">全部</option><option value="INFO">INFO</option><option value="WARN">WARN</option><option value="ERROR">ERROR</option></select>
            <button type="button" class="btn" @click="clearLogs()">清空</button>
          </div>
        </div>
        <div class="records table-wrap">
          <table>
            <thead><tr><th>时间</th><th>级别</th><th>消息</th></tr></thead>
            <tbody>
              <tr x-show="filtLogs.length===0"><td class="empty" colspan="3">暂无日志</td></tr>
              <template x-for="l in filtLogs" :key="l.time">
                <tr>
                  <td><time class="mono text-sm" x-text="fmtTime(l.time)"></time></td>
                  <td><span class="badge" :class="'badge-'+(l.level==='INFO'?'info':l.level==='WARN'?'warn':'err')" x-text="l.level"></span></td>
                  <td><span class="text-sm" x-text="l.message"></span></td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
      <div class="content settings-grid" x-show="page==='settings'" x-cloak>
        <div class="panel">
          <h2 class="panel-heading">系统设置</h2>
          <div class="form-row">
            <label class="form-label">默认模型</label>
            <select x-model="cfg.default_model">
              <option value="">不指定</option>
              <template x-for="m in selectableModels" :key="m.id"><option :value="m.id" x-text="m.id"></option></template>
            </select>
          </div>
          <div class="form-row">
            <label class="form-label">Token 自动刷新间隔（分钟）</label>
            <input type="number" x-model="cfg.token_refresh_interval_minutes" min="5">
          </div>
          <button type="button" class="btn btn-primary" :disabled="loading.settings" @click="saveCfg()">保存</button>
        </div>
        <div class="panel">
          <h2 class="panel-heading">Token 刷新</h2>
          <div class="text-sm text-muted mb-2">
            <span x-text="refreshStatus.active ? '启用中' : '未启用'"></span>
            <span x-show="refreshStatus.lastRun" class="ml-2">上次运行: <time x-text="fmtTime(refreshStatus.lastRun)"></time></span>
          </div>
          <button type="button" class="btn" :disabled="loading.refreshTokens" @click="doRefreshTokens()">立即刷新</button>
        </div>
      </div>
      <div class="content" x-show="page==='apiKeys'" x-cloak>
        <div class="page-header">
          <h2 class="panel-heading">API 密钥</h2>
          <button type="button" class="btn btn-primary" :disabled="apiKeysLoading || !!apiKeysError || !!revokingApiKey" @click="openApiKeyDialog()">创建密钥</button>
        </div>
        <div class="key-status" x-show="adminConfigured && !apiKeysLoading && !apiKeysError">
          <span class="badge" :class="apiKeyRequired ? 'badge-ok' : 'badge-gray'" x-text="apiKeyRequired ? '已启用 API 鉴权' : '未启用 API 鉴权'"></span>
          <span class="text-muted text-sm" x-show="apiKeyRequired && apiKeys.length && !apiKeys.some(key => key.status === 'active')">暂无有效密钥</span>
        </div>
        <p class="text-muted text-sm mt-2" x-show="adminConfigured && apiKeysLoading" role="status">正在读取密钥…</p>
        <div class="key-status" x-show="apiKeysError">
          <p class="text-err text-sm" role="alert" x-text="apiKeysError"></p>
        </div>
        <div class="table-wrap mt-3" x-show="adminConfigured && !apiKeysLoading && !apiKeysError">
          <table>
            <thead><tr><th>名称</th><th>有效期</th><th>状态</th><th>操作</th></tr></thead>
            <tbody>
              <tr x-show="apiKeys.length===0"><td class="empty" colspan="4">暂无密钥</td></tr>
              <template x-for="key in apiKeys" :key="key.id">
                <tr>
                  <td x-text="key.name"></td>
                  <td><span class="text-sm" x-text="key.lifetime ? key.lifetime+' 天' : '永不过期'"></span></td>
                  <td><span class="badge" :class="key.status==='active'?'badge-ok':'badge-err'" x-text="key.status==='active'?'有效':'已失效'"></span></td>
                  <td class="row-actions">
                    <button type="button" class="btn-text text-err" @click="revokeApiKey(key.id)" :disabled="revokingApiKey===key.id">撤销</button>
                  </td>
                </tr>
              </template>
            </tbody>
          </table>
        </div>
      </div>
    </main>
  </div>
  <div class="overlay" x-show="showApiKeyDialog" x-cloak @keydown.escape.window="if (showApiKeyDialog) closeApiKeyDialog()">
    <section class="modal modal-fill" role="dialog" aria-modal="true" aria-labelledby="key-dialog-title">
      <div class="modal-header">
        <h2 class="modal-title" id="key-dialog-title" x-text="newApiKey ? '保存密钥' : '创建密钥'"></h2>
        <button type="button" class="modal-close" aria-label="关闭" :disabled="apiKeySaving" @click="closeApiKeyDialog()">×</button>
      </div>
      <div class="modal-scroll modal-scroll-center">
      <form x-show="!newApiKey" @submit.prevent="createApiKey()">
        <div class="form-row">
          <label class="form-label" for="key-name">名称</label>
          <input id="key-name" type="text" x-ref="apiKeyName" x-model.trim="apiKeyName" maxlength="64" placeholder="如 Cursor 或家用服务器" required>
        </div>
        <div class="form-row">
          <label class="form-label" for="key-lifetime">有效期</label>
          <select id="key-lifetime" x-model="apiKeyLifetime">
            <option value="30">30 天</option><option value="90">90 天</option><option value="">永不过期</option>
          </select>
        </div>
        <p class="text-muted text-sm" x-show="!apiKeyRequired">创建后将启用 API 鉴权，现有客户端需配置密钥。</p>
        <div class="modal-footer">
          <button type="button" class="btn" :disabled="apiKeySaving" @click="closeApiKeyDialog()">取消</button>
          <button type="submit" class="btn btn-primary" :disabled="apiKeySaving || !apiKeyName" x-text="apiKeySaving ? '创建中…' : '生成密钥'"></button>
        </div>
      </form>
      <div x-show="newApiKey">
        <p class="text-muted text-sm">密钥仅显示一次，请复制保存。</p>
        <div class="input-row mt-3">
          <input type="text" class="mono" x-ref="createdApiKey" :value="newApiKey" aria-label="生成的 API Key" readonly @focus="$el.select()">
          <button type="button" class="btn" @click="copyTxt(newApiKey)">复制密钥</button>
        </div>
        <div class="input-row mt-3">
          <input type="text" class="mono" :value="baseUrl + '/v1'" readonly @focus="$el.select()" aria-label="客户端 Base URL">
          <button type="button" class="btn" @click="copyTxt(baseUrl + '/v1')">复制 Base URL</button>
        </div>
        <div class="modal-footer">
          <button type="button" class="btn btn-primary" @click="closeApiKeyDialog()">完成</button>
        </div>
      </div>
      </div>
    </section>
  </div>
  <div class="overlay" x-show="showAdd" x-cloak @keydown.escape.window="showAdd=false">
    <div class="modal modal-fill" @click.stop>
      <div class="modal-header">
        <span class="modal-title" x-text="accountEditIndex !== null ? '修改 Codex 账号' : '添加 Codex 账号'"></span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showAdd=false">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="tab-bar" x-show="accountEditIndex === null">
        <button type="button" class="tab-item" :aria-pressed="af.mode==='browser'" :class="af.mode==='browser'&&'active'" @click="af.mode='browser'">浏览器登录</button>
        <button type="button" class="tab-item" :aria-pressed="af.mode==='json'" :class="af.mode==='json'&&'active'" @click="af.mode='json'">粘贴 auth.json</button>
        <button type="button" class="tab-item" :aria-pressed="af.mode==='manual'" :class="af.mode==='manual'&&'active'" @click="af.mode='manual'">手动填写</button>
      </div>
      <div class="modal-scroll">
      <div class="form-grid" x-show="af.mode!=='browser'">
        <div class="form-row">
          <label class="form-label">账号名称 <span class="form-optional">可选</span></label>
          <input type="text" x-model="af.name" placeholder="如：账号 1">
        </div>
        <div class="form-row">
          <label class="form-label">代理 URL <span class="form-optional">可选</span></label>
          <input type="text" class="mono" x-model="af.proxy" placeholder="http://127.0.0.1:7890">
        </div>
      </div>
      <button x-show="af.mode==='browser'" type="button" class="btn btn-primary btn-block oauth-login-btn" @click="startBrowserOAuthLogin()">打开 OpenAI 授权页</button>
      <div x-show="af.mode==='json'">
        <div class="form-row">
          <label class="form-label">auth.json 内容</label>
          <textarea x-model="af.authJson" rows="6" placeholder="粘贴 auth.json 全文"></textarea>
        </div>
      </div>
      <div x-show="af.mode==='manual'">
        <div class="form-row">
          <label class="form-label">Access Token <span class="form-required">必填</span></label>
          <input type="text" class="mono" x-model="af.access_token" :placeholder="accountEditIndex !== null ? '留空保持原值' : ''">
        </div>
        <div class="form-row">
          <label class="form-label">Account ID <span class="form-required">必填</span></label>
          <input type="text" class="mono" x-model="af.account_id">
        </div>
        <div class="form-row">
          <label class="form-label">Refresh Token <span class="form-optional">可选</span></label>
          <input type="text" class="mono" x-model="af.refresh_token" :placeholder="accountEditIndex !== null ? '留空保持原值' : ''">
        </div>
      </div>
      </div>
      <div class="modal-footer" x-show="af.mode!=='browser' || accountEditIndex!==null">
        <button type="button" class="btn" @click="showAdd=false">取消</button>
        <button type="button" class="btn btn-primary" x-show="af.mode!=='browser' || accountEditIndex!==null" @click="submitAdd()" :class="{'btn-dis':loading.addAcc}">
          <svg x-show="loading.addAcc" class="spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 11-6.22-8.56"/></svg>
          <span x-text="accountEditIndex !== null ? '确认修改' : '确认添加'"></span>
        </button>
      </div>
    </div>
  </div>
  <div class="overlay" x-show="showWbAdd" x-cloak @keydown.escape.window="showWbAdd=false">
    <div class="modal modal-md" @click.stop>
      <div class="modal-header">
        <span class="modal-title">添加 WorkBuddy 账号</span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showWbAdd=false">×</button>
      </div>
      <div class="form-row">
        <label class="form-label">版本</label>
        <select x-model="wbAdd.realm">
          <option value="cn">国内版（codebuddy.cn）</option>
          <option value="global">国际版（workbuddy.ai）</option>
        </select>
      </div>
      <div class="form-row">
        <label class="form-label">代理 URL <span class="form-optional">可选</span></label>
        <input type="text" class="mono" x-model="wbAdd.proxy" placeholder="http://127.0.0.1:7890">
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" @click="showWbAdd=false">取消</button>
        <button type="button" class="btn btn-primary" :disabled="wbStarting" @click="startWorkbuddyLogin()">
          <svg x-show="wbStarting" class="spin" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 11-6.22-8.56"/></svg>
          <span x-text="wbStarting ? '启动中…' : '开始授权'"></span>
        </button>
      </div>
    </div>
  </div>
  <div class="overlay" x-show="showWbEdit" x-cloak @keydown.escape.window="showWbEdit=false">
    <div class="modal modal-md" @click.stop>
      <div class="modal-header">
        <span class="modal-title">修改 WorkBuddy 账号</span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showWbEdit=false">×</button>
      </div>
      <div class="form-grid">
        <div class="form-row">
          <label class="form-label">账号名称 <span class="form-optional">可选</span></label>
          <input type="text" x-model="wbEdit.name" placeholder="如：账号 1">
        </div>
        <div class="form-row">
          <label class="form-label">代理 URL <span class="form-optional">可选</span></label>
          <input type="text" class="mono" x-model="wbEdit.proxy" placeholder="http://127.0.0.1:7890">
        </div>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" @click="showWbEdit=false">取消</button>
        <button type="button" class="btn btn-primary" :disabled="wbEdit.saving" @click="submitWbEdit()">保存</button>
      </div>
    </div>
  </div>
  <div class="overlay" x-show="showBatchImport" x-cloak @keydown.escape.window="showBatchImport=false">
    <div class="modal modal-md" @click.stop>
      <div class="modal-header">
        <span class="modal-title">批量导入账号</span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showBatchImport=false">×</button>
      </div>
      <div class="form-row">
        <label class="form-label">Refresh Token 列表</label>
        <textarea x-model="batchImportText" rows="6" placeholder="每行一个 Refresh Token"></textarea>
      </div>
      <div x-show="batchImportResults && batchImportResults.length > 0" class="import-results">
        <div class="import-results-title">导入结果：</div>
        <template x-for="(res, idx) in batchImportResults" :key="idx">
          <div class="import-result-row">
            <span class="mono text-xs" x-text="res.token"></span>
            <span class="badge" :class="res.status === 'success' ? 'badge-ok' : 'badge-err'" x-text="res.status === 'success' ? '成功' : '失败: ' + res.error"></span>
          </div>
        </template>
      </div>
      <div class="modal-footer">
        <button type="button" class="btn" @click="showBatchImport=false">取消</button>
        <button type="button" class="btn btn-primary" :disabled="loading.batchImport" @click="submitBatchImport()">导入</button>
      </div>
    </div>
  </div>
  <div class="overlay" x-show="showProvider" x-cloak @keydown.escape.window="showProvider=false">
    <div class="modal modal-md" @click.stop>
      <div class="modal-header">
        <span class="modal-title" x-text="pf.index !== null ? '修改提供商' : '添加提供商'"></span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showProvider=false">×</button>
      </div>
      <div class="form-grid">
        <div class="form-row">
          <label class="form-label">名称</label>
          <input type="text" x-model="pf.name" placeholder="如 deepseek">
        </div>
        <div class="form-row">
          <label class="form-label">类型</label>
          <select x-model="pf.type">
            <option value="openai">OpenAI</option>
            <option value="anthropic">Anthropic</option>
            <option value="google">Google</option>
          </select>
        </div>
      </div>
      <div class="form-row">
        <label class="form-label">Base URL</label>
        <input type="text" class="mono" x-model="pf.base_url" placeholder="https://api.openai.com/v1">
      </div>
      <div class="form-row">
        <label class="form-label">API Keys</label>
        <textarea x-model="pf.api_key" rows="3" placeholder="每行一个 API Key"></textarea>
      </div>
      <div class="form-row">
        <label class="form-label">模型列表</label>
        <textarea x-model="pf.models" rows="4" placeholder="每行一个模型 ID 或 alias=upstream-id"></textarea>
      </div>
      <div class="modal-footer justify-end">
        <button type="button" class="btn" @click="showProvider=false">取消</button>
        <button type="button" class="btn" :disabled="loading.fetchModels" @click="fetchProviderModels()">从上游获取模型</button>
        <button type="button" class="btn btn-primary" :disabled="loading.saveProvider" @click="submitProvider()">保存</button>
      </div>
    </div>
  </div>
  <div class="overlay" x-show="showAdminModal" x-cloak @keydown.escape.window="showAdminModal=false">
    <div class="modal modal-sm" @click.stop>
      <div class="modal-header">
        <span class="modal-title">管理员登录</span>
        <button type="button" class="modal-close" aria-label="关闭" @click="showAdminModal=false">×</button>
      </div>
      <div class="form-row">
        <label class="form-label">密码</label>
        <input type="password" x-model="adminPwd" @keydown.enter="submitAdminLogin()">
      </div>
      <p class="text-err text-sm" x-show="adminErr" x-text="adminErr"></p>
      <div class="modal-footer">
        <button type="button" class="btn btn-primary" :disabled="adminSubmitting" @click="submitAdminLogin()">登录</button>
      </div>
    </div>
  </div>
</div>
</body>
</html>`;

export default app;
