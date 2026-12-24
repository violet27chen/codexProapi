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
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

let initialized = false;
let initPromise = null;
let indexHtml = null;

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

    // SPA 页面回退：非 API 路径的 GET 请求返回 index.html
    if (req.method === 'GET' && !req.accepts('html')) return next();
    if (
      /^\/(api|v1|auth|p|health|chat|responses)(\/|$)/.test(req.path) ||
      req.path.startsWith('/cloud-function/')
    ) {
      return coreApp(req, res, next);
    }
    if (!indexHtml) {
      try {
        indexHtml = readFileSync(join(__dirname, '..', 'public', 'index.html'), 'utf8');
      } catch (e) {
        console.error('[edgeone] 读取 index.html 失败:', e.message);
        return res.status(500).json({ error: '静态文件加载失败' });
      }
    }
    res.set({ 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache', 'Expires': '0' });
    res.send(indexHtml);
  } catch (e) {
    console.error('[edgeone] 请求处理失败:', e);
    return res.status(500).json({ error: '服务异常', detail: e.message });
  }
});

export default app;
