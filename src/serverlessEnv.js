import { join } from 'path';

// 必须在其他业务模块评估前执行（通过静态 import 放在入口文件第一行）
// 确保 Serverless 运行时使用可写的 /tmp 目录
const dataDir = process.env.CODEX_DATA_DIR || '/tmp/codex-proapi-data';
process.env.CODEX_DATA_DIR = dataDir;
if (!process.env.CODEX_ACCOUNTS_FILE) {
  process.env.CODEX_ACCOUNTS_FILE = join(dataDir, 'accounts.json');
}
