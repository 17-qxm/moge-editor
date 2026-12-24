'use strict';

/**
 * 启动 Electron 跑 webview 侧的真浏览器检查。
 *
 * 用仓库根目录里的 electron（桌面版本来就在用它），不额外装依赖。
 * 注意：ELECTRON_RUN_AS_NODE 必须清掉，否则 electron.exe 会当成普通 node 跑。
 *
 * 用法：node scripts/run-electron-check.js [--shot <png>]
 */

const path = require('path');
const fs = require('fs');
const { spawnSync } = require('child_process');

const EXT = path.join(__dirname, '..');
const electronPath = path.join(EXT, '..', 'node_modules', 'electron');

if (!fs.existsSync(electronPath)) {
  console.error('✗ 找不到 electron（在仓库根目录 npm install 一下）');
  process.exit(1);
}

let electronBin;
try {
  electronBin = require(electronPath);
} catch (e) {
  console.error('✗ 读取 electron 失败：' + e.message);
  process.exit(1);
}

const args = [path.join(EXT, 'test', 'electron-check.cjs'), ...process.argv.slice(2)];
const env = Object.assign({}, process.env);
/* Electron 只看变量是否存在；空字符串也会让它进入 Node 模式。 */
delete env.ELECTRON_RUN_AS_NODE;

const result = spawnSync(electronBin, ['--no-sandbox', '--disable-gpu', ...args], {
  stdio: 'inherit',
  env,
});
process.exit(result.status === null ? 1 : result.status);
