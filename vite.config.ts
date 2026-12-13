import { existsSync, readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

const root = fileURLToPath(new URL('.', import.meta.url));
const duckdbDir = `${root}node_modules/@duckdb/duckdb-wasm`;
const duckdbVersion: string = JSON.parse(readFileSync(`${duckdbDir}/package.json`, 'utf8')).version;
const catalog = JSON.parse(readFileSync(`${root}shared/queries.json`, 'utf8')) as {
  datasets: { file: string }[];
};

// 「50MB のうち 2MB を読んだ」と出すために、Parquet の大きさをビルドのときに埋め込む
const dataSizes = Object.fromEntries(
  catalog.datasets.map(({ file }) => {
    const path = `${root}public/data/${file}`;
    return [file, existsSync(path) ? statSync(path).size : 0];
  }),
);

export default defineConfig({
  root: 'web',
  publicDir: '../public',
  build: {
    outDir: '../dist',
    emptyOutDir: true,
    target: 'es2022',
    // ページは 2 つ。お試しのページと、ログ調査のエージェントのページ（/agent/、Issue #6）
    rolldownOptions: {
      input: { main: `${root}web/index.html`, agent: `${root}web/agent/index.html` },
    },
  },
  define: {
    __DUCKDB_WASM_VERSION__: JSON.stringify(duckdbVersion),
    // br で配ると読み込みの進み具合は「展開後のバイト数」で届くので、展開後の大きさで割る
    __DUCKDB_WASM_SIZE__: JSON.stringify(statSync(`${duckdbDir}/dist/duckdb-eh.wasm`).size),
    __DATA_SIZES__: JSON.stringify(dataSizes),
  },
  server: {
    // 軽量モードの API は、手元では lambda/handler.py の小さなサーバーへ転送する
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
  preview: {
    proxy: { '/api': 'http://127.0.0.1:8787' },
  },
});
