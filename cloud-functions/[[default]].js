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

    return coreApp(req, res, next);
  } catch (e) {
    console.error('[edgeone] 初始化失败:', e);
    return res.status(500).json({ error: '服务初始化失败', detail: e.message });
  }
});

export default app;
