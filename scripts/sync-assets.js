'use strict';

/**
 * 准备 webview 需要的运行时资源：
 *   media/monaco/*   —— 打过补丁的 Monaco（满行两端对齐就是这里的补丁）
 *   lib/count-words.js、media/count-words.js —— 统一字数算法
 *
 * 两条路：
 *   1. 旁边有 writer 仓库（../public/vendor/monaco）→ 直接复制成品；
 *   2. 没有 → 现场从 monaco-editor 源码构建（scripts/monaco-build.js + monaco-patch.js）。
 *
 * 用法：node scripts/sync-assets.js
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const EXT = path.join(__dirname, '..');
const WRITER_ROOT = path.join(EXT, '..');
const SRC_MONACO = path.join(WRITER_ROOT, 'public', 'vendor', 'monaco');
const DST_MONACO = path.join(EXT, 'media', 'monaco');
const SRC_COUNT = path.join(WRITER_ROOT, 'public', 'count-words.js');

const FILES = ['monaco.esm.js', 'monaco.esm.css', 'editor.worker.js'];

function copyFile(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.copyFileSync(src, dst);
  const kb = (fs.statSync(dst).size / 1024).toFixed(0);
  console.log(`  ${path.relative(EXT, dst)}  ${kb} KB`);
}

function copyDir(src, dst) {
  if (!fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true });
  for (const name of fs.readdirSync(src)) {
    const s = path.join(src, name);
    const d = path.join(dst, name);
    if (fs.statSync(s).isDirectory()) copyDir(s, d);
    else copyFile(s, d);
  }
}

/** 从 monaco-editor-core 源码现场构建补丁版 */
function buildFromSource() {
  const esm = path.join(EXT, 'node_modules', 'monaco-editor-core', 'esm');
  if (!fs.existsSync(esm)) {
    console.error('✗ 缺少 monaco-editor-core。先跑：npm install');
    process.exit(1);
  }
  console.log('从源码构建补丁版 Monaco（打补丁 → 打包）……');
  const patch = spawnSync(process.execPath, [path.join(EXT, 'scripts', 'monaco-patch.js')], {
    stdio: 'inherit',
    cwd: EXT,
  });
  if (patch.status !== 0) {
    console.error('✗ 打补丁失败');
    process.exit(patch.status || 1);
  }
  const build = spawnSync(process.execPath, [path.join(EXT, 'scripts', 'monaco-build.js')], {
    stdio: 'inherit',
    cwd: EXT,
  });
  if (build.status !== 0) {
    console.error('✗ 打包失败');
    process.exit(build.status || 1);
  }
}

function main() {
  /* 1. Monaco：优先从 monaco-editor-core 现场构建；不行才去隔壁 writer 仓库拿成品 */
  const canBuild =
    fs.existsSync(path.join(EXT, 'node_modules', 'monaco-editor-core', 'esm')) &&
    fs.existsSync(path.join(EXT, 'node_modules', 'esbuild'));
  if (canBuild) {
    buildFromSource();
  } else if (fs.existsSync(path.join(SRC_MONACO, 'monaco.esm.js'))) {
    console.log('从隔壁 writer 仓库复制 Monaco 成品：');
    for (const f of FILES) {
      const src = path.join(SRC_MONACO, f);
      if (!fs.existsSync(src)) {
        console.error('✗ 缺少 ' + f + '，请在 writer 仓库跑 npm run build:monaco');
        process.exit(1);
      }
      copyFile(src, path.join(DST_MONACO, f));
    }
    copyDir(path.join(SRC_MONACO, 'assets'), path.join(DST_MONACO, 'assets'));
  } else {
    buildFromSource();
  }

  /* 2. 字数算法 */
  console.log('同步字数算法：');
  if (fs.existsSync(SRC_COUNT)) {
    copyFile(SRC_COUNT, path.join(EXT, 'lib', 'count-words.js'));
    copyFile(SRC_COUNT, path.join(EXT, 'media', 'count-words.js'));
  } else {
    /* 独立仓库里没有 writer 仓库：本地留一份（内容一致，见 README） */
    const local = path.join(EXT, 'lib', 'count-words.js');
    if (!fs.existsSync(local)) {
      console.error('✗ 找不到字数算法（lib/count-words.js 与 public/count-words.js 都没有）');
      process.exit(1);
    }
    copyFile(local, path.join(EXT, 'media', 'count-words.js'));
  }

  /* 3. 自检：补丁选项必须真的在主包里 */
  const bundlePath = path.join(DST_MONACO, 'monaco.esm.js');
  if (!fs.existsSync(bundlePath)) {
    console.error('✗ 没拿到 monaco.esm.js');
    process.exit(1);
  }
  const bundle = fs.readFileSync(bundlePath, 'utf8');
  if (!bundle.includes('justifyWrappedLines')) {
    console.error('✗ monaco.esm.js 里没有 justifyWrappedLines —— 这不是打过补丁的版本！');
    process.exit(1);
  }
  console.log('✓ 补丁自检通过（justifyWrappedLines 在位）');
}

main();
