'use strict';

/**
 * 打包 .vsix —— 零依赖实现（不装 vsce）。
 *
 * .vsix 就是一个 zip，里面三样东西：
 *   extension.vsixmanifest   扩展清单
 *   [Content_Types].xml      内容类型声明
 *   extension/**             扩展本体
 *
 * 用法：node scripts/package.js
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const ROOT = path.join(__dirname, '..');

/* ------------------------------------------------------------ 最小 zip */

/** CRC32 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

/**
 * 把若干文件打成 zip（只存 / 压缩，不加密）。
 * @param {Array<{name: string, data: Buffer}>} files
 */
function zip(files) {
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const deflated = zlib.deflateRawSync(file.data, { level: 9 });
    const useDeflate = deflated.length < file.data.length;
    const payload = useDeflate ? deflated : file.data;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(file.data);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4); /* version */
    local.writeUInt16LE(0, 6); /* flags */
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10); /* time */
    local.writeUInt16LE(0, 12); /* date */
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(payload.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, nameBuf, payload);

    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0, 8);
    dir.writeUInt16LE(method, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(0, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(payload.length, 20);
    dir.writeUInt32LE(file.data.length, 24);
    dir.writeUInt16LE(nameBuf.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(0, 38);
    dir.writeUInt32LE(offset, 42);

    central.push(dir, nameBuf);
    offset += local.length + nameBuf.length + payload.length;
  }

  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);

  return Buffer.concat([...chunks, centralBuf, end]);
}

/* ------------------------------------------------------------- 打包 */

function collect(dir, base, out) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === '.vscode') continue;
    const full = path.join(dir, name);
    const rel = base ? base + '/' + name : name;
    if (fs.statSync(full).isDirectory()) collect(full, rel, out);
    else out.push({ name: rel, data: fs.readFileSync(full) });
  }
  return out;
}

function escapeXml(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function main() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const files = [];

  /* 扩展本体：package.json / extension.js / lib / README / LICENSE */
  const keep = ['package.json', 'extension.js', 'README.md', 'CHANGELOG.md', 'LICENSE'];
  for (const name of keep) {
    const full = path.join(ROOT, name);
    if (fs.existsSync(full)) files.push({ name: 'extension/' + name, data: fs.readFileSync(full) });
  }
  for (const dir of ['lib', 'media']) {
    const full = path.join(ROOT, dir);
    if (fs.existsSync(full)) collect(full, 'extension/' + dir, files);
  }

  /* Monaco 的许可文件：media/monaco/ 是构建产物（.gitignore 忽略），
     所以在打包时直接从 node_modules/monaco-editor-core 注入，
     保证 .vsix 里带得上第三方许可声明。 */
  const MONACO_LICENSES = ['LICENSE', 'ThirdPartyNotices.txt'];
  for (const name of MONACO_LICENSES) {
    const src = path.join(ROOT, 'node_modules', 'monaco-editor-core', name);
    if (!fs.existsSync(src)) {
      console.error(`✗ 缺少 monaco-editor-core/${name}，请先 npm install`);
      process.exit(1);
    }
    files.push({
      name: 'extension/media/monaco/' + name,
      data: fs.readFileSync(src),
    });
  }

  /* KaTeX 的许可文件：media/vendor/katex/ 里的运行时是随仓库提交的，
     LICENSE（KaTeX 代码 MIT）与 ThirdPartyNotices.txt（字体 SIL OFL 1.1）
     都跟着 media/ 递归被收进包里；这里再显式确认一遍，防止有人清理 vendor
     目录时把许可声明一起清掉。 */
  const KATEX_LICENSES = ['LICENSE', 'ThirdPartyNotices.txt'];
  for (const name of KATEX_LICENSES) {
    const full = path.join(ROOT, 'media', 'vendor', 'katex', name);
    if (!fs.existsSync(full)) {
      console.error(`✗ 缺少 media/vendor/katex/${name}（KaTeX 许可声明）`);
      process.exit(1);
    }
    if (!files.some((f) => f.name === 'extension/media/vendor/katex/' + name)) {
      files.push({
        name: 'extension/media/vendor/katex/' + name,
        data: fs.readFileSync(full),
      });
    }
  }

  /* 清单 */
  const manifest = `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="zh-CN" Id="${escapeXml(pkg.name)}" Version="${escapeXml(pkg.version)}" Publisher="${escapeXml(pkg.publisher)}" />
    <DisplayName>${escapeXml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${escapeXml(pkg.description)}</Description>
    <Tags>${escapeXml((pkg.keywords || []).join(','))}</Tags>
    <Categories>${escapeXml((pkg.categories || []).join(','))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${escapeXml(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/README.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE" Addressable="true" />
  </Assets>
</PackageManifest>
`;
  files.push({ name: 'extension.vsixmanifest', data: Buffer.from(manifest, 'utf8') });

  const types = `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="json" ContentType="application/json" />
  <Default Extension="js" ContentType="application/javascript" />
  <Default Extension="mjs" ContentType="application/javascript" />
  <Default Extension="css" ContentType="text/css" />
  <Default Extension="map" ContentType="application/json" />
  <Default Extension="md" ContentType="text/markdown" />
  <Default Extension="txt" ContentType="text/plain" />
  <Default Extension="svg" ContentType="image/svg+xml" />
  <Default Extension="png" ContentType="image/png" />
  <Default Extension="woff2" ContentType="font/woff2" />
  <Default Extension="woff" ContentType="font/woff" />
  <Default Extension="ttf" ContentType="font/ttf" />
  <Default Extension="html" ContentType="text/html" />
  <Default Extension="LICENSE" ContentType="text/plain" />
  <Default Extension="vsixmanifest" ContentType="text/xml" />
</Types>
`;
  files.push({ name: '[Content_Types].xml', data: Buffer.from(types, 'utf8') });

  const out = path.join(ROOT, `${pkg.name}-${pkg.version}.vsix`);
  fs.writeFileSync(out, zip(files));
  const kb = (fs.statSync(out).size / 1024).toFixed(1);
  console.log(`✓ 打包完成：${path.basename(out)}（${files.length} 个文件，${kb} KB）`);
}

main();
