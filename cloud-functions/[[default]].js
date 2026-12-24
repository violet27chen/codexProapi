/**
 * EdgeOne Makers Cloud Functions (Node.js) 入口
 *
 * 复用现有 src/index.js 中的 Express 实例，不启动 HTTP 监听端口，
 * 不启动 setInterval 常驻定时器，不影响本地 / Docker / Electron 运行模式。
 *
 * 环境变量（在 EdgeOne Makers 控制台配置）：
 *   SUPABASE_URL               强烈建议配置，用于跨冷启动持久化账号与配置
 *   SUPABASE_SERVICE_ROLE_KEY  同上
 *   ADMIN_PASSWORD             建议 ≥ 16 位，保护管理后台
 *   PUBLIC_URL                 绑定自定义域名后填入（如 https://codex.example.com）
 *   CODEX_DATA_DIR             可选，默认 /tmp/codex-proapi-data
 */
import express from 'express';
import { join } from 'path';

// 必须在动态导入业务模块前设置可写临时目录（Serverless 运行时代码目录只读）
const dataDir = process.env.CODEX_DATA_DIR || '/tmp/codex-proapi-data';
process.env.CODEX_DATA_DIR = dataDir;
if (!process.env.CODEX_ACCOUNTS_FILE) {
  process.env.CODEX_ACCOUNTS_FILE = join(dataDir, 'accounts.json');
}

let cached = null;
let initPromise = null;

async function ensureReady() {
  if (cached) return cached;
  if (!initPromise) {
    initPromise = (async () => {
      const [{ hydrateFromCloud, flushPending, enabled: persistEnabled }, { app, initServerlessState }] =
        await Promise.all([import('../src/persist.js'), import('../src/index.js')]);
      await hydrateFromCloud();
      initServerlessState();
      cached = { app, flushPending, persistEnabled };
      return cached;
    })().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

const gateway = express();
gateway.set('trust proxy', true);

gateway.use(async (req, res, next) => {
  try {
    const { app, flushPending, persistEnabled } = await ensureReady();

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

    return app(req, res, next);
  } catch (e) {
    console.error('[edgeone] 初始化失败:', e);
    return res.status(500).json({ error: '服务初始化失败', detail: e.message });
  }
});

export default gateway;
