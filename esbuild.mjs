import { build, context } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');

/** 拡張機能本体（Node 上で動く / vscode モジュールは VS Code が供給する） */
const extensionConfig = {
  entryPoints: ['src/extension.ts'],
  bundle: true,
  outfile: 'dist/extension.js',
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** WebView 側スクリプト（ブラウザ環境で動く） */
const webviewConfig = {
  entryPoints: ['src/webview/main.ts'],
  bundle: true,
  outfile: 'media/webview.js',
  platform: 'browser',
  format: 'iife',
  target: 'es2020',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

function copyAssets() {
  mkdirSync('media', { recursive: true });
  cpSync('src/webview/preview.css', 'media/preview.css');
  // コードのシンタックスハイライト配色は highlight.js 同梱のものを流用する
  cpSync('node_modules/highlight.js/styles/github.css', 'media/highlight-light.css');
  cpSync('node_modules/highlight.js/styles/github-dark.css', 'media/highlight-dark.css');
}

copyAssets();

if (watch) {
  const ctxs = await Promise.all([context(extensionConfig), context(webviewConfig)]);
  await Promise.all(ctxs.map((c) => c.watch()));
  console.log('[watch] started');
} else {
  await Promise.all([build(extensionConfig), build(webviewConfig)]);
}
