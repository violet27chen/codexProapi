/* CodexPro API — Alpine.js application */
/* globals Alpine */

function app() {
    return {
        /* ── state ── */
        page: 'dashboard',
        menuOpen: false,
        themeMenuOpen: false,
        theme: 'system', // 'light' | 'dark' | 'system'
        activityHours: 24,
        exampleApi: 'chat',
        exampleLang: 'curl',
        version: '...',
        health: null,
        now: '',
        accounts: [],
        accHealth: {},
        usageData: [],
        gatewayUsage: null,
        gatewayPeriod: 'day',
        gatewayDate: '',
        gatewayKey: '',
        gatewayRequest: 0,
        gatewayUsageLoading: false,
        gatewayUsageError: '',
        models: [],
        modelsLastProbed: 0,
        modelsCatalogError: '',
        providerCatalogErrors: [],
        workbuddyCatalogErrors: [],
        modelsInProgress: false,
        logs: [],
        cfg: { default_model: '', token_refresh_interval_minutes: 60 },
        refreshStatus: { active: false, intervalMinutes: 60, lastRun: 0, lastSummary: null, isRefreshing: false },
        apiKeys: [],
        apiKeyRequired: false,
        apiKeysLoading: false,
        apiKeysError: '',
        showApiKeyDialog: false,
        apiKeyName: '',
        apiKeyLifetime: '30',
        newApiKey: '',
        apiKeySaving: false,
        revokingApiKey: null,
        showAdd: false,
        accountEditIndex: null,
        localCodexLoginStatus: { status: 'idle', message: '', output: '' },
        af: { mode: 'json', name: '', authJson: '', access_token: '', account_id: '', refresh_token: '', proxy: '' },
        wbLogin: { active: false, flowId: '', realm: 'cn', status: 'idle', message: '', auth_url: '', uid: '', nickname: '', countries: [], region: '', saving: false },
        wbStarting: false,
        wbTimer: null,
        showWbAdd: false,
        wbAdd: { realm: 'cn', proxy: '' },
        showWbEdit: false,
        wbEdit: { index: null, name: '', proxy: '', saving: false },
        showBatchImport: false,
        batchImportText: '',
        batchImportResults: null,
        lf: 'all',
        loading: { usage: false, logs: false, models: false, health: false, addAcc: false, localCodexLogin: false, settings: false, refreshTokens: false, batchImport: false, exportAccounts: false, importAccountsFile: false, saveProvider: false, fetchModels: false },
        toast: null,
        _tt: null,
        // admin auth
        adminConfigured: false,
        adminAuthenticated: false,
        showAdminModal: false,
        adminPwd: '',
        adminErr: '',
        adminSubmitting: false,
        deviceLogin: { status: 'none', message: '', user_code: '', verification_uri: '' },
        providers: [],
        providerPresets: [],
        showProvider: false,
        pf: { index: null, preset: '', name: '', type: 'openai', base_url: '', api_key: '', models: '' },
        endpoints: [
            { m: 'POST', path: '/v1/chat/completions', desc: '对话补全' },
            { m: 'POST', path: '/v1/responses', desc: 'OpenAI Responses API' },
            { m: 'POST', path: '/v1/messages', desc: 'Claude 请求，OpenAI 响应' },
            { m: 'GET',  path: '/v1/models',            desc: '模型列表' },
            { m: 'GET',  path: '/health',               desc: '健康检查' },
            { m: 'POST', path: '/api/accounts/batch-import', desc: '批量导入账号' },
        ],

        /* ── computed ── */
        get section() {
            if (this.page === 'providers' || this.page === 'workbuddy') return 'accounts';
            return this.page;
        },
        get codexAccounts() {
            return this.accounts.filter(acc => acc.type !== 'workbuddy');
        },
        get workbuddyAccounts() {
            return this.accounts.filter(acc => acc.type === 'workbuddy');
        },
        get filtLogs() {
            return this.lf === 'all' ? this.logs : this.logs.filter(l => l.level === this.lf);
        },
        get availableModelsCount() {
            return this.models.filter(model => this.modelAvailability(model) === true).length;
        },
        get unavailableModelsCount() {
            return this.models.filter(model => this.modelAvailability(model) === false).length;
        },
        get unknownModelsCount() {
            return this.models.filter(model => this.modelAvailability(model) == null).length;
        },
        get selectableModels() {
            return this.models.filter(m => m.type === 'text' && m.available !== false);
        },
        get imageModels() {
            return this.models.filter(m => m.type === 'image' && m.available !== false);
        },
        get imageModelsAvailable() {
            return this.imageModels.length > 0;
        },
        get displayedEndpoints() {
            if (!this.imageModelsAvailable) return this.endpoints;
            return [
                ...this.endpoints.slice(0, 3),
                { m: 'POST', path: '/v1/images/generations', desc: '图片生成' },
                ...this.endpoints.slice(3),
            ];
        },
        get activeExample() {
            const python = this.exampleLang === 'python';
            switch (this.exampleApi) {
                case 'responses': return python ? this.responsesPythonExample : this.responsesCurlExample;
                case 'messages': return python ? this.messagesPythonExample : this.claudeCurlExample;
                case 'images': return python ? this.imagePythonExample : this.imageCurlExample;
                default: return python ? this.chatPythonExample : this.curlExample;
            }
        },
        get requestActivity() {
            const hourMs = 3600000;
            const end = Date.now();
            const start = end - this.activityHours * hourMs;
            const hours = Array.from({ length: this.activityHours }, (_, index) => {
                const time = start + index * hourMs;
                const label = new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
                return { time, label, count: 0 };
            });
            let total = 0;
            for (const log of this.logs) {
                if (log.type !== 'request') continue;
                const time = Date.parse(log.time);
                if (time >= start && time <= end) {
                    const bucket = Math.min(Math.floor((time - start) / hourMs), hours.length - 1);
                    hours[bucket].count++;
                    total++;
                }
            }
            const peak = Math.max(1, ...hours.map(hour => hour.count));
            const step = Math.ceil(peak / 4);
            return {
                total,
                ticks: [4, 3, 2, 1, 0].map(i => i * step),
                hours: hours.map(hour => ({ ...hour, height: hour.count / (4 * step) * 100 })),
            };
        },
        get recentRequests() {
            return this.logs.filter(log => log.type === 'request').slice(0, 5);
        },
        get todayReqs() {
            const midnight = new Date().setHours(0, 0, 0, 0);
            return this.logs.filter(log => log.type === 'request' && Date.parse(log.time) >= midnight).length;
        },
        get totalTokens() {
            return this.usageData.reduce((s, u) => s + (u.used_tokens || 0), 0);
        },
        get baseUrl() {
            try { return location.origin.replace(/\/+$/, ''); } catch { return ''; }
        },
        get curlExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            const body = { model, messages: [{ role: 'user', content: '你好' }], stream: false };
            return `curl -sS ${this.baseUrl}/v1/chat/completions \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <API_KEY>" \\
  -d '${JSON.stringify(body)}'`;
        },
        get claudeCurlExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            const body = {
                model,
                max_tokens: 1024,
                system: 'You are a helpful assistant.',
                messages: [{ role: 'user', content: '你好' }],
                stream: false,
            };
            return `curl -sS ${this.baseUrl}/v1/messages \\
  -H "Content-Type: application/json" \\
  -H "x-api-key: <API_KEY>" \\
  -d '${JSON.stringify(body)}'`;
        },
        get responsesCurlExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            const body = { model, input: '你好', stream: false };
            return `curl -sS ${this.baseUrl}/v1/responses \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <API_KEY>" \\
  -d '${JSON.stringify(body)}'`;
        },
        get imageCurlExample() {
            const imageModel = this.models.find(m => m.type === 'image' && m.available !== false)?.id;
            const body = { prompt: '一只橘猫坐在窗边', n: 1, size: '1024x1024', ...(imageModel ? { model: imageModel } : {}) };
            return `curl -sS ${this.baseUrl}/v1/images/generations \\
  -H "Content-Type: application/json" \\
  -H "Authorization: Bearer <API_KEY>" \\
  -d '${JSON.stringify(body)}'`;
        },
        get chatPythonExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            return `from openai import OpenAI

client = OpenAI(api_key="<API_KEY>", base_url="${this.baseUrl}/v1")

completion = client.chat.completions.create(
    model="${model}",
    messages=[{"role": "user", "content": "你好"}],
)
print(completion.choices[0].message.content)`;
        },
        get responsesPythonExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            return `from openai import OpenAI

client = OpenAI(api_key="<API_KEY>", base_url="${this.baseUrl}/v1")

response = client.responses.create(
    model="${model}",
    input="你好",
)
print(response.output_text)`;
        },
        get messagesPythonExample() {
            const model = this.cfg.default_model || this.selectableModels[0]?.id || '<MODEL>';
            return `import requests

resp = requests.post(
    "${this.baseUrl}/v1/messages",
    headers={
        "Content-Type": "application/json",
        "x-api-key": "<API_KEY>",
    },
    json={
        "model": "${model}",
        "max_tokens": 1024,
        "system": "You are a helpful assistant.",
        "messages": [{"role": "user", "content": "你好"}],
    },
    timeout=120,
)
resp.raise_for_status()
print(resp.json())`;
        },
        get imagePythonExample() {
            const imageModel = this.models.find(m => m.type === 'image' && m.available !== false)?.id;
            const modelLine = imageModel ? `    model="${imageModel}",\n` : '';
            return `from openai import OpenAI

client = OpenAI(api_key="<API_KEY>", base_url="${this.baseUrl}/v1")

result = client.images.generate(
${modelLine}    prompt="一只橘猫坐在窗边",
    n=1,
    size="1024x1024",
)
print(result.data[0].url)`;
        },
        highlightPython(code) {
            const src = String(code);
            const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
            const kw = new Set(['import','from','as','def','return','if','elif','else','for','while','in','not','and','or','with','class','try','except','finally','lambda','pass','break','continue','async','await','raise','yield','global','nonlocal','assert','del','is']);
            const bools = new Set(['True','False','None']);
            const re = /(#[^\n]*)|("[^"\n]*"|'[^'\n]*')|(\b\d[\d_]*\.?\d*\b)|([A-Za-z_]\w*)/g;
            let out = '';
            let last = 0;
            let m;
            while ((m = re.exec(src))) {
                out += esc(src.slice(last, m.index));
                const tok = m[0];
                if (m[1]) out += `<span class="py-com">${esc(tok)}</span>`;
                else if (m[2]) out += `<span class="py-str">${esc(tok)}</span>`;
                else if (m[3]) out += `<span class="py-num">${esc(tok)}</span>`;
                else if (bools.has(tok)) out += `<span class="py-bool">${esc(tok)}</span>`;
                else if (kw.has(tok)) out += `<span class="py-kw">${esc(tok)}</span>`;
                else if (/^\s*\(/.test(src.slice(re.lastIndex))) out += `<span class="py-fn">${esc(tok)}</span>`;
                else out += esc(tok);
                last = re.lastIndex;
            }
            out += esc(src.slice(last));
            return out;
        },
        highlightShellCommand(command) {
            return String(command).split('\n').map((line) => {
                const escaped = line
                .replace(/&/g, '&amp;')
                .replace(/</g, '&lt;')
                .replace(/>/g, '&gt;');
                if (/^\s*curl\b/.test(line)) {
                    return escaped
                        .replace(/\bcurl\b/, '<span class="shell-command">curl</span>')
                        .replace(/(https?:\/\/[^\s\\]+)/, '<span class="shell-url">$1</span>');
                }
                if (/^\s*-(H|d)\b/.test(line)) {
                    return escaped.replace(/^(\s*)(-[Hd])(\s+)(.+?)(\s*\\?)$/,
                        '$1<span class="shell-option">$2</span>$3<span class="shell-json">$4</span>$5');
                }
                return escaped;
            }).join('\n');
        },

        /* ── init ── */
        initTheme() {
            const saved = localStorage.getItem('theme');
            if (saved === 'light' || saved === 'dark' || saved === 'system') {
                this.theme = saved;
            }
            this.applyTheme();
            window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => this.applyTheme());
        },
        applyTheme() {
            const effective = this.theme === 'system'
                ? (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light')
                : this.theme;
            document.documentElement.setAttribute('data-theme', effective);
        },
        setTheme(t) {
            this.theme = t;
            localStorage.setItem('theme', t);
            this.applyTheme();
        },
        pageFromPath() {
            const seg = location.pathname.replace(/^\/+|\/+$/g, '');
            if (!seg) return 'dashboard';
            const map = { 'api-keys': 'apiKeys' };
            const page = map[seg] || seg;
            return ['dashboard', 'accounts', 'workbuddy', 'providers', 'models', 'usage', 'logs', 'apiKeys', 'settings'].includes(page) ? page : null;
        },
        pagePath(page) {
            if (page === 'dashboard') return '/';
            if (page === 'apiKeys') return '/api-keys';
            return '/' + page;
        },
        navigate(page) {
            this.page = page;
            this.menuOpen = false;
            const path = this.pagePath(page);
            if (location.pathname !== path) history.pushState({}, '', path);
            if (page === 'accounts' || page === 'workbuddy') { this.loadAccounts(); this.loadUsage(); }
            if (page === 'models' || page === 'settings') this.loadModels();
            if (page === 'providers') this.loadProviders();
            if (page === 'usage') {
                this.loadUsage();
                this.loadGatewayUsage();
            }
            if (page === 'logs') this.loadLogs();
            if (page === 'apiKeys') this.loadApiKeys();
            if (page === 'settings') this.loadSettings();
            this.$nextTick(() => {
                window.scrollTo(0, 0);
                this.$refs.pageHeading.focus({ preventScroll: true });
            });
        },
        async init() {
            this.initTheme();
            this.$watch('imageModelsAvailable', available => {
                if (!available && this.exampleApi === 'images') this.exampleApi = 'chat';
            });
            this.updateClock();
            setInterval(() => this.updateClock(), 1000);

            // 先检查 admin 状态
            try {
                const s = await (await fetch('/api/admin/status')).json();
                this.adminConfigured = !!s.configured;
                this.adminAuthenticated = !!s.authenticated;
            } catch {}

            // 如果配置了密码但没登录，弹模态框并阻塞后续 API
            if (this.adminConfigured && !this.adminAuthenticated) {
                this.showAdminModal = true;
                await this.waitAdminLogin();
            }

            // 深链接：刷新后停留在当前页
            const initialPage = this.pageFromPath();
            if (initialPage && initialPage !== this.page) this.navigate(initialPage);
            window.addEventListener('popstate', () => {
                const p = this.pageFromPath();
                if (p && p !== this.page) this.navigate(p);
            });

            await Promise.all([
                this.loadVer(),
                this.checkHealth(),
                this.loadAccounts(),
                this.loadUsage(),
                this.loadLogs(),
                this.loadSettings(),
                this.loadModels(),
            ]);
            this.handleOAuth();
            this.checkDeviceAuth();
            setInterval(() => this.checkDeviceAuth(), 5000);
            this.loadRefreshStatus();
            setInterval(() => {
                if (this.page === 'logs' || this.page === 'dashboard') this.loadLogs();
            }, 10000);
            setInterval(() => {
                if (this.page === 'models' && !this.loading.models) this.loadModels();
            }, 60000);
            setInterval(() => this.checkHealth(), 30000);
            setInterval(() => {
                if (this.page === 'settings') this.loadRefreshStatus();
            }, 30000);
        },

        /* ── admin auth methods ── */
        waitAdminLogin() {
            return new Promise((resolve) => {
                const check = () => {
                    if (this.adminAuthenticated) return resolve();
                    setTimeout(check, 200);
                };
                check();
            });
        },
        async submitAdminLogin() {
            if (!this.adminPwd) { this.adminErr = '请输入密码'; return; }
            this.adminSubmitting = true;
            this.adminErr = '';
            try {
                const r = await fetch('/api/admin/login', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ password: this.adminPwd }),
                });
                if (r.ok) {
                    this.adminAuthenticated = true;
                    this.showAdminModal = false;
                    this.adminPwd = '';
                } else {
                    const d = await r.json().catch(() => ({}));
                    this.adminErr = d.error || '密码错误';
                }
            } catch (e) {
                this.adminErr = '请求失败：' + e.message;
            } finally {
                this.adminSubmitting = false;
            }
        },
        async logoutAdmin() {
            try { await fetch('/api/admin/logout', { method: 'POST' }); } catch {}
            this.adminAuthenticated = false;
            this.showAdminModal = true;
        },

        updateClock() {
            this.now = new Date().toLocaleString('zh-CN', {
                year: 'numeric', month: '2-digit', day: '2-digit',
                hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
            }).replace(/\//g, '-');
        },

        async handleOAuth() {
            const p = new URLSearchParams(location.search);
            const o = p.get('oauth');
            if (o === 'success') {
                this.toast2('OAuth 登录成功，账号已添加', 'success');
                await this.loadAccounts();
                this.navigate('accounts');
                history.replaceState({}, '', '/accounts');
            } else if (o === 'error') {
                this.toast2('OAuth 错误：' + (p.get('msg') || '未知'), 'error');
                history.replaceState({}, '', '/');
            }
        },

        /* ── data loaders ── */
        async loadVer() {
            try { this.version = (await (await fetch('/api/version')).json()).version || '?'; } catch { this.version = '?'; }
        },
        async checkHealth() {
            try { this.health = (await (await fetch('/health')).json()).status === 'ok' ? 'ok' : 'error'; } catch { this.health = 'error'; }
        },
        async loadAccounts() {
            try { this.accounts = (await (await fetch('/api/accounts')).json()).accounts || []; } catch {}
        },
        async loadUsage() {
            this.loading.usage = true;
            try {
                const r = await fetch('/api/usage');
                const d = await r.json();
                if (!r.ok) throw new Error(d.error || '读取用量失败');
                this.usageData = d.accounts || [];
            } catch (e) {
                this.toast2('读取配额失败：' + e.message, 'error');
            } finally { this.loading.usage = false; }
        },
        async loadLogs() {
            this.loading.logs = true;
            try { this.logs = (await (await fetch('/api/logs')).json()).logs || []; } catch {} finally { this.loading.logs = false; }
        },
        async loadModels() {
            if (this.loading.models) return;
            this.loading.models = true;
            try {
                const response = await fetch('/api/models');
                if (response.ok) this.applyModelStatus(await response.json());
            } catch {} finally { this.loading.models = false; }
        },
        applyModelStatus(status) {
            this.models = status.models || [];
            this.modelsLastProbed = status.lastProbed || 0;
            this.modelsCatalogError = status.catalogError || '';
            this.providerCatalogErrors = status.providerCatalogErrors || [];
            this.workbuddyCatalogErrors = status.workbuddyCatalogErrors || [];
            this.modelsInProgress = status.inProgress === true;
        },
        async doRefreshModels(showToast = true) {
            if (this.loading.models) return;
            this.loading.models = true;
            this.modelsInProgress = true;
            try {
                const r = await fetch('/api/models/refresh', { method: 'POST' });
                const d = await r.json();
                if (r.ok) {
                    this.applyModelStatus(d);
                    if (showToast) {
                        const partial = this.modelsCatalogError || this.providerCatalogErrors.length > 0 || this.workbuddyCatalogErrors.length > 0;
                        const summary = `可用 ${this.availableModelsCount}，不可用 ${this.unavailableModelsCount}，待确认 ${this.unknownModelsCount}`;
                        this.toast2(partial ? '部分目录读取失败。' + summary : '探测完成。' + summary, partial ? 'info' : 'success');
                    }
                } else if (showToast) {
                    this.toast2('探测失败：' + (d.error || ''), 'error');
                }
            } catch (e) { if (showToast) this.toast2('探测失败：' + e.message, 'error'); } finally { this.loading.models = false; this.modelsInProgress = false; }
        },
        async clearLogs() {
            if (!confirm('确定清空所有日志？')) return;
            try {
                await fetch('/api/logs', { method: 'DELETE' });
                this.logs = [];
                this.toast2('日志已清空', 'success');
            } catch { this.toast2('清空失败', 'error'); }
        },
        async loadSettings() {
            try { this.cfg = await (await fetch('/api/settings')).json(); } catch {}
        },
        async saveCfg() {
            this.loading.settings = true;
            try {
                const r = await fetch('/api/settings', {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(this.cfg),
                });
                const d = await r.json();
                if (d.ok) {
                    this.cfg = {
                        default_model: d.default_model || '',
                        token_refresh_interval_minutes: d.token_refresh_interval_minutes || 60,
                    };
                    this.toast2('设置已保存', 'success');
                    this.loadRefreshStatus();
                } else {
                    this.toast2('保存失败', 'error');
                }
            } catch (e) { this.toast2('保存失败：' + e.message, 'error'); } finally { this.loading.settings = false; }
        },

        changeGatewayPeriod() {
            if (this.gatewayDate) {
                this.gatewayDate = this.gatewayPeriod === 'month' ? this.gatewayDate.slice(0, 7) : this.gatewayDate + '-01';
            }
            this.loadGatewayUsage();
        },
        async loadGatewayUsage() {
            const request = ++this.gatewayRequest;
            this.gatewayUsageLoading = true;
            this.gatewayUsageError = '';
            try {
                const params = new URLSearchParams({ period: this.gatewayPeriod, key: this.gatewayKey });
                if (this.gatewayDate) params.set('date', this.gatewayDate);
                const response = await fetch('/api/usage/gateway?' + params);
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || '读取网关用量失败');
                if (request !== this.gatewayRequest) return;
                this.gatewayUsage = data;
                this.gatewayDate = data.date;
            } catch (error) {
                if (request === this.gatewayRequest) this.gatewayUsageError = error.message;
            } finally {
                if (request === this.gatewayRequest) this.gatewayUsageLoading = false;
            }
        },
        async loadApiKeys() {
            if (!this.adminConfigured || this.apiKeysLoading) return;
            this.apiKeysLoading = true;
            this.apiKeysError = '';
            try {
                const response = await fetch('/api/api-keys');
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || '读取密钥失败');
                this.apiKeys = data.keys;
                this.apiKeyRequired = data.required;
            } catch (error) {
                this.apiKeysError = error.message;
            } finally {
                this.apiKeysLoading = false;
            }
        },
        openApiKeyDialog() {
            this.apiKeyName = '';
            this.apiKeyLifetime = '30';
            this.newApiKey = '';
            this.showApiKeyDialog = true;
            this.$nextTick(() => this.$refs.apiKeyName.focus());
        },
        closeApiKeyDialog() {
            if (this.apiKeySaving) return;
            this.showApiKeyDialog = false;
            this.newApiKey = '';
            this.$nextTick(() => this.$refs.createApiKeyButton.focus());
        },
        async createApiKey() {
            if (this.apiKeySaving || this.newApiKey) return;
            this.apiKeySaving = true;
            try {
                const response = await fetch('/api/api-keys', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        name: this.apiKeyName,
                        expires_in_days: this.apiKeyLifetime ? Number(this.apiKeyLifetime) : null,
                    }),
                });
                const data = await response.json();
                if (!response.ok) throw new Error(data.error || '创建密钥失败');
                this.newApiKey = data.token;
                this.apiKeys = [data.key, ...this.apiKeys];
                this.apiKeyRequired = true;
                this.$nextTick(() => this.$refs.createdApiKey.focus());
            } catch (error) {
                this.toast2(error.message, 'error');
            } finally {
                this.apiKeySaving = false;
            }
        },
        async revokeApiKey(key) {
            if (this.revokingApiKey || !confirm('撤销「' + key.name + '」后，使用此 Key 的客户端将无法继续请求。确定撤销？')) return;
            this.revokingApiKey = key.id;
            try {
                const response = await fetch('/api/api-keys/' + encodeURIComponent(key.id), { method: 'DELETE' });
                if (!response.ok) throw new Error((await response.json()).error || '撤销密钥失败');
                await this.loadApiKeys();
                this.toast2('密钥已撤销', 'success');
            } catch (error) {
                this.toast2(error.message, 'error');
            } finally {
                this.revokingApiKey = null;
            }
        },
        formatKeyDate(value) {
            return new Date(value).toLocaleString('zh-CN', {
                year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
            });
        },

        /* ── accounts ── */
        resetAddForm() {
            this.accountEditIndex = null;
            this.af = { mode: 'json', name: '', authJson: '', access_token: '', account_id: '', refresh_token: '', proxy: '' };
        },
        startBrowserOAuthLogin() {
            // 在用户手势内同步开一个空白新标签页，避免被弹窗拦截；拿到授权 URL 后再赋址
            const win = window.open('', '_blank');
            (async () => {
                try {
                    const r = await fetch('/auth/login');
                    const d = await r.json();
                    if (d.ok) {
                        const url = d.verification_url || (d.verification_uri + '?user_code=' + encodeURIComponent(d.user_code));
                        if (win) win.location.href = url; else window.open(url, '_blank', 'noopener');
                        this.deviceLogin = { status: 'pending', message: d.message || '请在新标签页完成授权', user_code: d.user_code, verification_uri: d.verification_uri };
                        this.showAdd = false;
                        this.navigate('accounts');
                        this.toast2('已在新标签页打开授权页，验证码：' + d.user_code, 'info');
                    } else {
                        if (win) win.close();
                        this.toast2('打开授权页失败：' + (d.message || '未知'), 'error');
                    }
                } catch (e) {
                    if (win) win.close();
                    this.toast2('打开授权页失败：' + e.message, 'error');
                }
            })();
        },
        async checkDeviceAuth() {
            try {
                const d = await (await fetch('/api/accounts/device-auth/status')).json();
                const prev = this.deviceLogin.status;
                this.deviceLogin = d || { status: 'none' };
                if (d.status === 'success' && prev !== 'success') {
                    this.toast2(d.message || 'Codex 登录成功，账号已添加', 'success');
                    this.showAdd = false;
                    await this.loadAccounts();
                } else if ((d.status === 'error' || d.status === 'expired') && prev === 'pending') {
                    this.toast2('Codex 设备登录失败：' + (d.message || '未知'), 'error');
                }
            } catch (_) {}
        },
        /* ── WorkBuddy 账号授权（浏览器登录，独立于 Codex 账号）── */
        openWbAdd() {
            this.wbAdd = { realm: 'cn', proxy: '' };
            this.showWbAdd = true;
        },
        editWbAccount(acc) {
            this.wbEdit = { index: acc.index, name: acc.name || '', proxy: acc.proxy || '', saving: false };
            this.showWbEdit = true;
        },
        async submitWbEdit() {
            if (this.wbEdit.saving) return;
            this.wbEdit.saving = true;
            try {
                const r = await fetch('/api/accounts/' + this.wbEdit.index, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ name: this.wbEdit.name, proxy: this.wbEdit.proxy }),
                });
                const d = await r.json();
                if (!r.ok || d.error) { this.toast2('保存失败：' + (d.error || r.status), 'error'); return; }
                this.toast2('WorkBuddy 账号已更新', 'success');
                this.showWbEdit = false;
                await this.loadAccounts();
            } catch (e) {
                this.toast2('保存失败：' + e.message, 'error');
            } finally {
                this.wbEdit.saving = false;
            }
        },
        startWorkbuddyLogin() {
            // 在用户手势内同步开空白标签页，拿到授权链接后再赋址，避免被弹窗拦截
            const win = window.open('', '_blank');
            this.wbStarting = true;
            (async () => {
                try {
                    const r = await fetch('/api/workbuddy/oauth', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ realm: this.wbAdd.realm || 'cn', proxy: this.wbAdd.proxy || undefined }),
                    });
                    const d = await r.json();
                    if (!r.ok || !d.ok) {
                        if (win) win.close();
                        this.toast2('发起 WorkBuddy 授权失败：' + (d.error || r.status), 'error');
                        return;
                    }
                    const flow = d.flow || {};
                    this.wbLogin = {
                        active: true,
                        flowId: flow.id,
                        realm: flow.realm || this.wbAdd.realm || 'cn',
                        status: flow.status || 'waiting',
                        message: flow.message || '',
                        auth_url: flow.auth_url || '',
                        uid: flow.uid || '',
                        nickname: flow.nickname || '',
                        countries: flow.countries || [],
                        region: '',
                        saving: false,
                    };
                    if (flow.auth_url) {
                        if (win) win.location.href = flow.auth_url;
                        else window.open(flow.auth_url, '_blank', 'noopener');
                    } else if (win) win.close();
                    this.showWbAdd = false;
                    this.navigate('workbuddy');
                    this.toast2('已在新标签页打开 WorkBuddy 授权页', 'info');
                    this.scheduleWbPoll();
                } catch (e) {
                    if (win) win.close();
                    this.toast2('发起 WorkBuddy 授权失败：' + e.message, 'error');
                } finally {
                    this.wbStarting = false;
                }
            })();
        },
        scheduleWbPoll(delay = 2500) {
            if (this.wbTimer) clearTimeout(this.wbTimer);
            this.wbTimer = setTimeout(() => { this.wbTimer = null; this.pollWbFlow(); }, delay);
        },
        async pollWbFlow() {
            const id = this.wbLogin.flowId;
            if (!id || !this.wbLogin.active) return;
            if (!['waiting', 'retry', 'starting'].includes(this.wbLogin.status)) return;
            try {
                const r = await fetch('/api/workbuddy/oauth/' + encodeURIComponent(id));
                const d = await r.json();
                if (id !== this.wbLogin.flowId) return;
                if (!r.ok || !d.ok) {
                    this.wbLogin.status = 'failed';
                    this.wbLogin.message = d.error || '授权状态读取失败';
                    this.toast2('WorkBuddy 授权失败：' + this.wbLogin.message, 'error');
                    return;
                }
                this.applyWbFlow(d.flow || {});
            } catch (e) {
                this.scheduleWbPoll(5000);
            }
        },
        applyWbFlow(flow) {
            const prev = this.wbLogin.status;
            this.wbLogin.status = flow.status || this.wbLogin.status;
            this.wbLogin.message = flow.message || '';
            if (flow.auth_url) this.wbLogin.auth_url = flow.auth_url;
            if (flow.uid) this.wbLogin.uid = flow.uid;
            if (flow.nickname) this.wbLogin.nickname = flow.nickname;
            if (flow.countries) this.wbLogin.countries = flow.countries;
            if (flow.status === 'complete') {
                if (prev !== 'complete') {
                    this.toast2(flow.message || 'WorkBuddy 账号已添加', 'success');
                    this.wbLogin.active = false;
                    this.wbLogin.countries = [];
                    this.loadAccounts();
                    this.loadModels();
                }
                return;
            }
            if (flow.status === 'failed') {
                this.toast2('WorkBuddy 授权失败：' + (flow.message || '未知'), 'error');
                return;
            }
            if (flow.status === 'needs_region') return;
            this.scheduleWbPoll(flow.status === 'retry' ? 4000 : 2500);
        },
        reopenWbAuth() {
            if (this.wbLogin.auth_url) window.open(this.wbLogin.auth_url, '_blank', 'noopener');
        },
        async submitWbRegion() {
            if (this.wbLogin.saving) return;
            if (!this.wbLogin.region) { this.toast2('请选择注册地区', 'error'); return; }
            const id = this.wbLogin.flowId;
            this.wbLogin.saving = true;
            try {
                const r = await fetch('/api/workbuddy/oauth/' + encodeURIComponent(id) + '/region', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ region: this.wbLogin.region }),
                });
                const d = await r.json();
                if (!r.ok || !d.ok) {
                    this.toast2('提交地区失败：' + (d.error || r.status), 'error');
                    return;
                }
                this.applyWbFlow(d.flow || {});
            } catch (e) {
                this.toast2('提交地区失败：' + e.message, 'error');
            } finally {
                this.wbLogin.saving = false;
            }
        },
        retryWbFlow() {
            if (this.wbTimer) { clearTimeout(this.wbTimer); this.wbTimer = null; }
            this.pollWbFlow();
        },
        async cancelWbLogin() {
            const id = this.wbLogin.flowId;
            if (this.wbTimer) { clearTimeout(this.wbTimer); this.wbTimer = null; }
            this.wbLogin = { active: false, flowId: '', realm: 'cn', status: 'idle', message: '', auth_url: '', uid: '', nickname: '', countries: [], region: '', saving: false };
            if (id) { try { await fetch('/api/workbuddy/oauth/' + encodeURIComponent(id), { method: 'DELETE' }); } catch {} }
        },
        async loadProviders() {
            try { const d = await (await fetch('/api/providers')).json(); this.providers = (d.providers || []).map((p, i) => ({ ...p, index: i })); } catch (_) {}
            if (!this.providerPresets.length) {
                try { const pd = await (await fetch('/api/providers/presets')).json(); this.providerPresets = pd.presets || []; } catch (_) {}
            }
        },
        openProviderForm() {
            this.pf = { index: null, preset: '', name: '', type: 'openai', base_url: '', api_key: '', models: '' };
            this.showProvider = true;
        },
        editProvider(p) {
            this.pf = { index: p.index, preset: '', name: p.name, type: p.type, base_url: p.base_url, api_key: '', models: (p.models || []).join(', ') };
            this.showProvider = true;
        },
        applyProviderPreset() {
            const ps = this.providerPresets.find((x) => x.key === this.pf.preset);
            if (!ps) return;
            this.pf.type = ps.type;
            this.pf.base_url = ps.base_url;
            if (this.pf.index == null && !this.pf.name) this.pf.name = ps.key;
        },
        async fetchProviderModelsLive() {
            if (!this.pf.base_url) { this.toast2('请先填 Base URL', 'error'); return; }
            this.loading.fetchModels = true;
            try {
                const d = await (await fetch('/api/providers/fetch-models', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ type: this.pf.type, base_url: this.pf.base_url, api_key: this.pf.api_key }),
                })).json();
                if (!d.ok) {
                    const notFound = /404|not found/i.test(d.error || '');
                    this.toast2(notFound
                        ? '上游未提供模型列表，请手动填写'
                        : ('获取失败：' + (d.error || '')), notFound ? 'info' : 'error');
                    return;
                }
                this.pf.models = (d.models || []).join(', ');
                this.toast2('已获取 ' + (d.models || []).length + ' 个模型', 'success');
            } catch (e) { this.toast2('获取失败：' + e.message, 'error'); } finally { this.loading.fetchModels = false; }
        },
        async saveProvider() {
            this.loading.saveProvider = true;
            try {
                const body = {
                    name: this.pf.name, type: this.pf.type, base_url: this.pf.base_url, api_key: this.pf.api_key,
                    models: String(this.pf.models || '').split(/[,\n]+/).map((s) => s.trim()).filter(Boolean),
                };
                const isNew = this.pf.index == null;
                const url = isNew ? '/api/providers' : ('/api/providers/' + this.pf.index);
                const r = await fetch(url, { method: isNew ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
                const d = await r.json();
                if (!r.ok || d.error) { this.toast2('保存失败：' + (d.error || r.status), 'error'); return; }
                this.toast2(isNew ? '已添加提供商' : '已更新提供商', 'success');
                this.showProvider = false;
                await this.loadProviders();
            } catch (e) { this.toast2('保存失败：' + e.message, 'error'); } finally { this.loading.saveProvider = false; }
        },
        async delProvider(index) {
            if (!confirm('删除该提供商？')) return;
            try {
                const d = await (await fetch('/api/providers/' + index, { method: 'DELETE' })).json();
                if (d.error) { this.toast2('删除失败：' + d.error, 'error'); return; }
                this.toast2('已删除', 'success'); await this.loadProviders();
            } catch (e) { this.toast2('删除失败：' + e.message, 'error'); }
        },
        async toggleProvider(p) {
            try {
                await fetch('/api/providers/' + p.index + '/enabled', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: !p.enabled }) });
                await this.loadProviders();
            } catch (e) { this.toast2('操作失败：' + e.message, 'error'); }
        },
        async testProvider(index) {
            this.loading['providerTest' + index] = true;
            try {
                const d = await (await fetch('/api/providers/' + index + '/test', { method: 'POST' })).json();
                const prov = this.providers.find((p) => p.index === index);
                if (prov) prov._test = d;
                this.toast2(d.ok ? ('连通成功：' + (d.sample || '')) : ('失败：' + (d.error || d.sample || d.status)), d.ok ? 'success' : 'error');
            } catch (e) { this.toast2('测试失败：' + e.message, 'error'); } finally { this.loading['providerTest' + index] = false; }
        },
        editAccount(acc) {
            this.accountEditIndex = acc.index;
            this.af = {
                mode: 'manual',
                name: acc.name || '',
                authJson: '',
                access_token: '',
                account_id: acc.accountId || '',
                refresh_token: '',
                proxy: acc.proxy || '',
            };
            this.showAdd = true;
        },
        async submitAdd() {
            this.loading.addAcc = true;
            try {
                let body;
                if (this.accountEditIndex !== null) {
                    body = {
                        name: this.af.name,
                        access_token: this.af.access_token || undefined,
                        account_id: this.af.account_id,
                        refresh_token: this.af.refresh_token || undefined,
                        proxy: this.af.proxy,
                    };
                } else if (this.af.mode === 'json') {
                    if (!this.af.authJson.trim()) { this.toast2('请粘贴 auth.json 内容', 'error'); return; }
                    body = { name: this.af.name || undefined, authJson: this.af.authJson, proxy: this.af.proxy || undefined };
                } else {
                    if (!this.af.access_token || !this.af.account_id) { this.toast2('请填写 Access Token 和 Account ID', 'error'); return; }
                    body = { name: this.af.name || undefined, access_token: this.af.access_token, account_id: this.af.account_id, refresh_token: this.af.refresh_token || undefined, proxy: this.af.proxy || undefined };
                }
                const editing = this.accountEditIndex !== null;
                const r = await fetch(editing ? `/api/accounts/${this.accountEditIndex}` : '/api/accounts', {
                    method: editing ? 'PUT' : 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify(body),
                });
                const d = await r.json();
                if (r.ok && d.ok) {
                    this.toast2(editing ? '账号修改成功' : (d.updated ? '账号已存在，信息已更新' : '账号添加成功'), 'success');
                    this.showAdd = false;
                    await this.loadAccounts();
                } else this.toast2((editing ? '修改' : '添加') + '失败：' + (d.error || '未知'), 'error');
            } catch (e) { this.toast2('账号保存失败：' + e.message, 'error'); } finally { this.loading.addAcc = false; }
        },
        async startLocalCodexLogin() {
            this.loading.localCodexLogin = true;
            try {
                let r = await fetch('/api/accounts/local-login', { method: 'POST' });
                let status = await r.json();
                if (!r.ok) {
                    this.localCodexLoginStatus = { ...status, status: 'error' };
                    this.toast2('无法启动登录：' + (status.message || status.error || '未知'), 'error');
                    return;
                }

                this.localCodexLoginStatus = status;
                while (status.status === 'starting' || status.status === 'running' || status.status === 'importing') {
                    await new Promise(resolve => setTimeout(resolve, 1000));
                    r = await fetch('/api/accounts/local-login');
                    status = await r.json();
                    if (!r.ok) throw new Error(status.error || '读取登录状态失败');
                    this.localCodexLoginStatus = status;
                }

                if (status.status === 'complete') {
                    this.toast2(status.message || 'Codex 账号添加成功', 'success');
                    await this.loadAccounts();
                } else {
                    this.toast2(status.message || 'Codex 登录失败', 'error');
                }
            } catch (e) {
                this.localCodexLoginStatus = {
                    ...this.localCodexLoginStatus,
                    status: 'error',
                    message: e.message,
                };
                this.toast2('Codex 登录失败：' + e.message, 'error');
            } finally {
                this.loading.localCodexLogin = false;
            }
        },
        async checkAccountsHealth() {
            this.loading.health = true;
            try {
                const r = await fetch('/api/accounts/health');
                const d = await r.json();
                if (r.ok && d.accounts) {
                    const map = {};
                    for (const a of d.accounts) {
                        const mask = a.accountId ? a.accountId.slice(0, 8) + '…' : '—';
                        map[mask] = a;
                    }
                    this.accHealth = map;
                    const ok = d.accounts.filter(a => a.healthy).length;
                    const fail = d.accounts.length - ok;
                    this.toast2(`检查完成：${ok} 正常${fail > 0 ? '、' + fail + ' 失效' : ''}`, fail > 0 ? 'error' : 'success');
                }
            } catch (e) { this.toast2('检查失败：' + e.message, 'error'); } finally { this.loading.health = false; }
        },
        async delAcc(idx) {
            if (!confirm(`确定删除账号 #${idx + 1}？`)) return;
            try {
                const r = await fetch(`/api/accounts/${idx}`, { method: 'DELETE' });
                const d = await r.json();
                d.ok ? (this.toast2('账号已删除', 'success'), await this.loadAccounts()) : this.toast2('删除失败', 'error');
            } catch { this.toast2('删除失败', 'error'); }
        },
        async toggleAccountBlocked(account) {
            const blocked = !account.blocked;
            try {
                const r = await fetch(`/api/accounts/${account.index}/blocked`, {
                    method: 'PUT',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ blocked }),
                });
                const d = await r.json();
                if (!r.ok || !d.ok) throw new Error(d.error || '更新屏蔽状态失败');
                this.toast2(blocked ? '账号已屏蔽，不会再用于请求' : '账号已解除屏蔽', 'success');
                await this.loadAccounts();
                await this.loadModels();
            } catch (e) {
                this.toast2('更新账号状态失败：' + e.message, 'error');
            }
        },
        /* ── token refresh ── */
        async loadRefreshStatus() {
            try {
                const r = await fetch('/api/accounts/refresh-status');
                if (r.ok) this.refreshStatus = await r.json();
            } catch {}
        },
        async manualRefreshTokens() {
            this.loading.refreshTokens = true;
            this.toast2('正在刷新所有账号 token…', 'info');
            try {
                const r = await fetch('/api/accounts/refresh-tokens', { method: 'POST' });
                const d = await r.json();
                if (r.ok && d.ok) {
                    const s = d.summary;
                    this.toast2(`刷新完成：${s.ok} 成功、${s.fail} 失败、${s.skipped} 跳过`, s.fail > 0 ? 'error' : 'success');
                    await this.loadRefreshStatus();
                    await this.loadAccounts();
                } else {
                    this.toast2('刷新失败：' + (d.error || ''), 'error');
                }
            } catch (e) { this.toast2('刷新失败：' + e.message, 'error'); } finally { this.loading.refreshTokens = false; }
        },

        /* ── batch import ── */
        async submitBatchImport() {
            const tokens = this.batchImportText
                .split('\n')
                .map(line => line.trim())
                .filter(Boolean);
            if (tokens.length === 0) {
                this.toast2('请输入或上传 Refresh Tokens', 'error');
                return;
            }
            this.loading.batchImport = true;
            this.batchImportResults = null;
            try {
                const r = await fetch('/api/accounts/batch-import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refreshTokens: tokens }),
                });
                const d = await r.json();
                if (r.ok && d.ok) {
                    this.toast2(`成功导入：新增 ${d.imported} 个，更新 ${d.updated || 0} 个，共 ${d.total} 个`, 'success');
                    this.batchImportResults = d.results;
                    this.batchImportText = '';
                    await this.loadAccounts();
                } else {
                    this.toast2('导入失败：' + (d.error || '未知'), 'error');
                }
            } catch (e) {
                this.toast2('导入失败：' + e.message, 'error');
            } finally {
                this.loading.batchImport = false;
            }
        },
        handleBatchImportFile(event) {
            const file = event.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = (e) => {
                const text = e.target.result;
                this.batchImportText = text;
                this.toast2('文本读取成功，已填充至输入框', 'success');
            };
            reader.readAsText(file);
        },
        async exportAccounts() {
            this.loading.exportAccounts = true;
            try {
                const r = await fetch('/api/accounts/export');
                if (!r.ok) {
                    const d = await r.json().catch(() => ({}));
                    this.toast2('导出失败：' + (d.error || '未知'), 'error');
                    return;
                }
                const text = await r.text();
                const stamp = new Date().toISOString().slice(0, 10);
                const blob = new Blob([text], { type: 'text/plain' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = `codex-accounts-${stamp}.txt`;
                document.body.appendChild(a);
                a.click();
                a.remove();
                URL.revokeObjectURL(url);
                const n = text.split(/\r?\n/).filter(Boolean).length;
                this.toast2(`已导出 ${n} 个 Refresh Token`, 'success');
            } catch (e) {
                this.toast2('导出失败：' + e.message, 'error');
            } finally {
                this.loading.exportAccounts = false;
            }
        },
        async importAccountsFile(event) {
            const input = event.target;
            const file = input.files && input.files[0];
            input.value = '';
            if (!file) return;
            this.loading.importAccountsFile = true;
            try {
                const text = await file.text();
                const tokens = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
                if (tokens.length === 0) { this.toast2('文件为空或没有有效的 Refresh Token', 'error'); return; }
                const r = await fetch('/api/accounts/batch-import', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refreshTokens: tokens }),
                });
                const d = await r.json();
                if (r.ok && d.ok) {
                    const failed = (d.results || []).filter(x => x.status === 'error').length;
                    this.toast2(`导入完成：新增 ${d.imported} 个，更新 ${d.updated || 0} 个` + (failed ? `，失败 ${failed} 个` : ''), 'success');
                    await this.loadAccounts();
                } else {
                    this.toast2('导入失败：' + (d.error || '未知'), 'error');
                }
            } catch (e) {
                this.toast2('导入失败：' + e.message, 'error');
            } finally {
                this.loading.importAccountsFile = false;
            }
        },

        /* ── utils ── */
        getAccName(idx) {
            const a = this.accounts.find(x => x.index === idx);
            return a ? (a.name || `账号 ${idx + 1}`) : `账号 ${idx + 1}`;
        },
        getAccountUsage(account) {
            return this.usageData.find(u => u.accountIdMask && u.accountIdMask === account.accountIdMask);
        },
        quotaResetLabel(timestamp) {
            if (!timestamp) return '';
            const value = typeof timestamp === 'number' && timestamp < 1e12 ? timestamp * 1000 : timestamp;
            const date = new Date(value);
            return Number.isNaN(date.getTime())
                ? ''
                : '重置 ' + date.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
        },
        modelStatusLabel(model) {
            const available = this.modelAvailability(model);
            if (available === true) return '可用';
            if (available === false) return '不可用';
            return this.modelsInProgress ? '探测中' : '待确认';
        },
        modelStatusClass(model) {
            const available = this.modelAvailability(model);
            if (available === false) return 'badge-err';
            if (available === true) return 'badge-ok';
            return 'badge-gray';
        },
        modelAvailability(model) {
            return this.modelQuotaIsEmpty(model) ? false : model.available;
        },
        modelQuotaIsEmpty(model) {
            if (model.source === 'provider' || model.source === 'workbuddy') return false;
            const quotaEntries = [];
            for (const usage of this.usageData) {
                for (const quota of usage.model_quotas || []) {
                    if (quota.model === model.id) quotaEntries.push(quota);
                }
            }
            return quotaEntries.length > 0
                && quotaEntries.every((quota) => Number(quota.remaining_pct) <= 0);
        },
        modelReasonLabel(reason, model) {
            if (model && this.modelQuotaIsEmpty(model)) return '模型配额已用尽';
            const labels = {
                model_not_found: '模型不存在或不支持',
                model_empty_response: '模型无返回内容',
                auth_failed: '认证失败',
                token_invalidated: 'Token 已失效',
                timeout: '探测超时',
                network_error: '网络错误',
                no_healthy_account: '没有可用账号',
                not_probed: '尚未探测',
                provider_rate_limited: '上游限流或额度不足',
                provider_catalog_only: '声明后可探测',
                provider_catalog_unsupported: '无模型目录，需手动声明',
                provider_catalog_empty: '模型目录为空',
            };
            return reason ? (labels[reason] || reason) : '—';
        },
        formatTok(n) {
            if (!n) return '0';
            if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M';
            if (n >= 1e3) return (n / 1e3).toFixed(1) + 'K';
            return String(n);
        },
        fmtTime(iso, full = false) {
            if (!iso) return '—';
            const d = new Date(iso);
            if (isNaN(d)) return '—';
            const diff = (Date.now() - d) / 1000;
            if (full) return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
            if (diff < 60) return Math.round(diff) + '秒前';
            if (diff < 3600) return Math.round(diff / 60) + '分钟前';
            if (diff < 86400) return Math.round(diff / 3600) + '小时前';
            return d.toLocaleDateString('zh-CN');
        },
        fmtLogTokens(l) {
            const t = l && l.tokens;
            if (!t) return '';
            const parts = [];
            if (t.in != null) parts.push('入 ' + t.in);
            if (t.out != null) parts.push('出 ' + t.out);
            if (t.total != null) parts.push('总 ' + t.total);
            return parts.join(' / ');
        },
        endpointUrl(ep) {
            return `${this.baseUrl}${ep.path}`;
        },
        async copyTxt(txt) {
            try { await navigator.clipboard.writeText(txt); this.toast2('已复制', 'success'); } catch { this.toast2('复制失败', 'error'); }
        },

        toast2(msg, type = 'info') {
            this.toast = { msg, type };
            if (this._tt) clearTimeout(this._tt);
            this._tt = setTimeout(() => { this.toast = null; }, 3000);
        },
    };
}
