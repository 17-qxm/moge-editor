'use strict';

/**
 * 把「打过补丁的」monaco-editor ESM 源码打包成浏览器可直接加载的单文件。
 *
 * 产物（public/vendor/monaco/）：
 *   monaco.esm.js     主包（ES module）
 *   monaco.esm.css    样式（esbuild 从 import '*.css' 抽出）
 *   editor.worker.js  核心 worker（module worker）
 *   entry.js          浏览器入口：import 主包
 *
 * 说明：
 *   · 入口放在 ESM 树内部（虚拟文件 esm/vs/editor/moge.entry.js），
 *     这样 editor.main.js 的相对 import 路径才成立；
 *   · 语言服务（json/css/html/typescript，12MB）用空模块替代，
 *     纯文本编辑器用不到；语言定义（90 种，680KB）保留；
 *   · 补丁由 scripts/patch-monaco.js 的 esbuild 插件注入。
 *
 * 用法：node scripts/build-monaco.js
 */

const path = require('path');
const fs = require('fs');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'media', 'monaco');
const ESM = path.join(ROOT, 'node_modules', 'monaco-editor-core', 'esm');
const ESM_VS = path.join(ESM, 'vs');
const VIRTUAL_ENTRY = path.join(ESM_VS, 'editor', 'moge.entry.js');

const { monacoPatchPlugin } = require('./monaco-patch.js');

/** 虚拟入口：官方 editor.main.js + 中文 nls + 全局挂载 */
function buildEntrySource() {
  const main = fs.readFileSync(path.join(ESM_VS, 'editor', 'editor.main.js'), 'utf8');
  return `import '../../nls.messages.zh-cn.js';
${main}

globalThis.MonacoEnvironment = {
  getWorkerUrl: () => './monaco/editor.worker.js'
};
globalThis.dispatchEvent(new Event('monaco-ready'));
`;
}

/** 语言服务 / lsp 客户端用空模块替代 */
function stubPlugin() {
  const isFeature = /[\\/]esm[\\/]vs[\\/]languages[\\/]features[\\/]/;
  const isLsp = /[\\/]monaco-lsp-client[\\/]/;
  return {
    name: 'moge-monaco-stub',
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.path === VIRTUAL_ENTRY) {
          return { path: VIRTUAL_ENTRY, namespace: 'moge-entry' };
        }
        return null;
      });
      build.onLoad({ filter: /.*/, namespace: 'moge-entry' }, () => ({
        contents: buildEntrySource(),
        loader: 'js',
        resolveDir: path.join(ESM_VS, 'editor'),
      }));
      build.onLoad({ filter: /.*/ }, async (args) => {
        const p = args.path.replace(/\\/g, '/');
        if (isFeature.test(p) || isLsp.test(p)) {
          return {
            contents: 'export const register = () => {};\nexport default {};\n',
            loader: 'js',
          };
        }
        return null;
      });
    },
  };
}

async function main() {
  let esbuild;
  try {
    esbuild = require('esbuild');
  } catch (e) {
    console.error('✗ 缺少 esbuild。请先执行：npm i -D esbuild');
    process.exit(1);
  }

  fs.mkdirSync(OUT, { recursive: true });

  /** @type {import('esbuild').BuildOptions} */
  const common = {
    bundle: true,
    format: 'esm',
    target: 'es2020',
    platform: 'browser',
    absWorkingDir: ROOT,
    loader: { '.ttf': 'file' },
    assetNames: 'assets/[name]-[hash]',
    logLevel: 'warning',
  };

  const minify = !process.argv.includes('--no-minify');

  // 1) 主包
  await esbuild.build({
    ...common,
    entryPoints: [VIRTUAL_ENTRY],
    outfile: path.join(OUT, 'monaco.esm.js'),
    minify,
    plugins: [stubPlugin(), monacoPatchPlugin()],
  });

  // 2) 核心 worker
  await esbuild.build({
    ...common,
    entryPoints: [path.join(ESM_VS, 'editor', 'editor.worker.start.js')],
    outfile: path.join(OUT, 'editor.worker.js'),
    minify: true,
  });

  // 2.5) 语言定义（VS Code 自带的语法高亮数据：Monarch tokenizer + 语言配置）
  //      只挑常用的一批，避免把 90 种语言全都塞进来。
  const LANG_IDS = [
    'javascript', 'typescript', 'css', 'scss', 'less', 'html', 'xml',
    'python', 'shell', 'powershell', 'bat', 'cpp', 'csharp', 'java',
    'go', 'rust', 'yaml', 'sql', 'php', 'ruby', 'lua', 'dockerfile', 'ini',
  ];
  const langDefDir = path.join(ROOT, 'node_modules', 'monaco-editor', 'esm', 'vs', 'languages', 'definitions');
  if (fs.existsSync(langDefDir)) {
    const lines = LANG_IDS.map(
      (id) => `export { conf as ${id}_conf, language as ${id}_lang } from './${id}/${id}.js';`
    );
    lines.push(`export const languageIds = ${JSON.stringify(LANG_IDS)};`);
    await esbuild.build({
      ...common,
      stdin: { contents: lines.join('\n'), resolveDir: langDefDir, loader: 'js' },
      outfile: path.join(OUT, 'monaco-langs.js'),
      minify: true,
    });
  } else {
    console.warn('⚠ 没有 monaco-editor 的语言定义，跳过 monaco-langs.js 构建');
  }

  // CSS 名字归一
  const css = path.join(OUT, 'monaco.esm.css');
  if (!fs.existsSync(css)) {
    const alt = fs.readdirSync(OUT).find((f) => f.endsWith('.css'));
    if (alt) fs.renameSync(path.join(OUT, alt), css);
  }

  // 3) 浏览器入口（带版本戳，避免浏览器缓存住旧 bundle）
  const stamp = Date.now().toString(36);
  fs.writeFileSync(path.join(OUT, 'entry.js'), `import './monaco.esm.js?v=${stamp}';\n`, 'utf8');

  const files = fs
    .readdirSync(OUT, { recursive: true, encoding: 'utf8' })
    .filter((f) => fs.statSync(path.join(OUT, f)).isFile())
    .map((f) => `  ${f}  ${(fs.statSync(path.join(OUT, f)).size / 1024).toFixed(0)} KB`)
    .join('\n');
  console.log('✓ monaco 补丁版构建完成：\n' + files);
}

main().catch((e) => {
  console.error('构建失败：', e);
  process.exit(1);
});
