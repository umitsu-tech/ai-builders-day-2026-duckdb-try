// DuckDB Wasm のエンジンを、自分のサイトから配るための準備。
//
//   node scripts/engine.mjs copy    public/duckdb/ にエンジンと Parquet の拡張を置く（dev と build の前）
//   node scripts/engine.mjs brotli  dist-br/duckdb/ に wasm を br で圧縮したものを作る（build のあと）
//
// 置くもの:
//   duckdb/<npm の版>/duckdb-eh.wasm, duckdb-browser-eh.worker.js   … eh のバンドルだけ
//   duckdb/extensions/<DuckDB の版>/wasm_eh/parquet.duckdb_extension.wasm
//     DuckDB Wasm は Parquet を読む機能を拡張として、初めて使うときに extensions.duckdb.org から
//     取りにいく。外のサイトに頼らないよう、同じファイル（署名つき）を自分のサイトに置き、
//     custom_extension_repository でそこを指す（web/src/engine.ts）。
//
// CloudFront の自動圧縮は 10,000,000 B までのファイルだけなので、34MB ある wasm は前もって
// br で圧縮しておき、S3 に Content-Encoding: br を付けて置く（CDK の側で付ける）。
import { createRequire } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { brotliCompressSync, constants } from 'node:zlib';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkgDir = join(root, 'node_modules/@duckdb/duckdb-wasm');
const distDir = join(pkgDir, 'dist');
const npmVersion = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')).version;
const cacheDir = join(root, '.cache');
const ENGINE_FILES = ['duckdb-eh.wasm', 'duckdb-browser-eh.worker.js'];
const EXTENSIONS = ['parquet'];

// この npm の版の wasm に入っている DuckDB 本体の版（v1.4.3 など）を、Node で wasm を動かして調べる
async function coreVersion() {
  const cached = join(cacheDir, `core-version-${npmVersion}.txt`);
  if (existsSync(cached)) return readFileSync(cached, 'utf8').trim();
  const duckdb = createRequire(import.meta.url)(join(distDir, 'duckdb-node-blocking.cjs'));
  const bundles = {
    mvp: { mainModule: join(distDir, 'duckdb-mvp.wasm'), mainWorker: join(distDir, 'duckdb-node-mvp.worker.cjs') },
    eh: { mainModule: join(distDir, 'duckdb-eh.wasm'), mainWorker: join(distDir, 'duckdb-node-eh.worker.cjs') },
  };
  const db = await duckdb.createDuckDB(bundles, new duckdb.VoidLogger(), duckdb.NODE_RUNTIME);
  await db.instantiate();
  const version = db.getVersion();
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cached, version);
  return version;
}

const extensionPath = (version, name) => `extensions/${version}/wasm_eh/${name}.duckdb_extension.wasm`;

async function downloadExtension(version, name) {
  const cached = join(cacheDir, extensionPath(version, name));
  if (existsSync(cached)) return cached;
  const url = `https://extensions.duckdb.org/${version}/wasm_eh/${name}.duckdb_extension.wasm`;
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} を取れませんでした（HTTP ${res.status}）`);
  mkdirSync(dirname(cached), { recursive: true });
  writeFileSync(cached, Buffer.from(await res.arrayBuffer()));
  return cached;
}

function copyIfChanged(from, to) {
  if (existsSync(to) && statSync(to).size === statSync(from).size) return;
  mkdirSync(dirname(to), { recursive: true });
  copyFileSync(from, to);
}

async function copy() {
  for (const file of ENGINE_FILES) {
    copyIfChanged(join(distDir, file), join(root, 'public/duckdb', npmVersion, file));
  }
  const version = await coreVersion();
  for (const name of EXTENSIONS) {
    copyIfChanged(await downloadExtension(version, name), join(root, 'public/duckdb', extensionPath(version, name)));
  }
  console.log(`engine: public/duckdb/ に DuckDB Wasm ${npmVersion}（DuckDB ${version}）と拡張 ${EXTENSIONS.join(', ')} を置きました`);
}

function compress(source, target) {
  // 圧縮には 1 分ほどかかるので、同じ中身の結果は .cache/ に取っておいて使い回す
  const size = statSync(source).size;
  const cached = join(cacheDir, 'br', `${target.replaceAll('/', '_')}.${size}.br`);
  if (!existsSync(cached)) {
    const input = readFileSync(source);
    const output = brotliCompressSync(input, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_LGWIN]: constants.BROTLI_MAX_WINDOW_BITS,
        [constants.BROTLI_PARAM_SIZE_HINT]: input.length,
      },
    });
    mkdirSync(dirname(cached), { recursive: true });
    writeFileSync(cached, output);
  }
  const out = join(root, 'dist-br/duckdb', target);
  mkdirSync(dirname(out), { recursive: true });
  copyFileSync(cached, out);
  console.log(`engine: dist-br/duckdb/${target}（${size.toLocaleString()} B → br ${statSync(out).size.toLocaleString()} B）`);
}

async function brotli() {
  console.log('engine: wasm を br で圧縮しています（初回は 1 分ほどかかります）…');
  compress(join(distDir, 'duckdb-eh.wasm'), `${npmVersion}/duckdb-eh.wasm`);
  const version = await coreVersion();
  for (const name of EXTENSIONS) {
    compress(await downloadExtension(version, name), extensionPath(version, name));
  }
}

const command = process.argv[2];
if (command === 'copy') await copy();
else if (command === 'brotli') await brotli();
else {
  console.error('使い方: node scripts/engine.mjs copy|brotli');
  process.exit(1);
}
