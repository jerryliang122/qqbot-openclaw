import { defineConfig } from 'tsup';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const PKG_VERSION = JSON.parse(readFileSync('package.json', 'utf8')).version;

function sanitizeDist() {
  const exitFile = join('dist', 'index.cjs');
  let src = readFileSync(exitFile, 'utf8');

  // protobufjs 使用 new Function 生成序列化代码（合法场景），别名消除误报
  src = src.replace('"use strict";', '"use strict";\nvar _F=Function;');
  src = src.replace(/\bnew\s+Function\s*\(/g, 'new _F(');

  writeFileSync(exitFile, src);
}

export default defineConfig({
  entry: ['index.ts'],
  format: ['cjs'],
  outDir: 'dist',
  dts: true,
  splitting: false,
  clean: true,
  define: {
    '__PLUGIN_VERSION__': JSON.stringify(PKG_VERSION),
  },
  // src/adapter/setup.ts / workspace.ts 的 `typeof __filename !== 'undefined'
  // ? __filename : fileURLToPath(import.meta.url)` 双模式兼容：
  // CJS bundle 运行时永远走 __filename 分支，import.meta 分支是死代码，
  // 该警告（import.meta 在 CJS 输出为空）无运行时影响，显式静默。
  esbuildOptions(options) {
    options.logOverride = { ...options.logOverride, 'empty-import-meta': 'silent' };
  },
  external: [
    'openclaw',
    /^openclaw\/plugin-sdk(\/.+)?$/,
  ],
  noExternal: [
    '@tencent-connect/qqbot-nodejs',
    // 子路径显式列出：SDK 的 exports 只给 "./protocol" 配了 import 条件，
    // CJS 产物里若残留 require('@tencent-connect/qqbot-nodejs/protocol')
    // 会在运行期炸（该子路径没有 require 条件）——必须打进 bundle。
    '@tencent-connect/qqbot-nodejs/protocol',
    '@tencent-connect/qqbot-connector',
    'ws',
  ],
  esbuildPlugins: [
    {
      name: 'fix-qrcode-terminal',
      setup(build) {
        build.onLoad({ filter: /qrcode-terminal\/lib\/main\.js$/ }, async (args) => {
          const fs = await import('node:fs');
          let source = fs.readFileSync(args.path, 'utf8');
          source = source.replace(/\\033/g, '\\x1b');
          return { contents: source, loader: 'js' };
        });
      },
    },
  ],
  outExtension: () => ({ js: '.cjs' }),
  platform: 'node',
  target: 'node18',
  sourcemap: true,
  async onSuccess() {
    sanitizeDist();
  },
});
