// ビルドしたページ（dist/）を、本番の CloudFront に近い形で手元から配る小さなサーバー。
//
//   npm run preview    http://localhost:4173/
//
// - wasm は dist-br/ の br で圧縮したものを Content-Encoding: br で返す（本番の S3 と同じ）
// - Range のリクエストに 206 で答える（DuckDB が Parquet の必要な部分だけを読むため）
// - /api/ は軽量モードの手元のサーバー（npm run api、ポート 8787）へ転送する
//
// vite preview は Range のリクエストにも gzip で丸ごと返すことがあり、Parquet を全部読んで
// しまうので、手元で確かめるときはこちらを使う。
import { createReadStream, existsSync, statSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const dist = join(root, 'dist');
const distBr = join(root, 'dist-br');
const port = Number(process.env.PORT ?? 4173);
const apiPort = Number(process.env.API_PORT ?? 8787);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.parquet': 'application/vnd.apache.parquet',
};

function resolve(base, pathname) {
  const path = normalize(join(base, decodeURIComponent(pathname)));
  return path.startsWith(base + sep) || path === base ? path : null;
}

function serveFile(req, res, path, headers) {
  const size = statSync(path).size;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && !headers['content-encoding']) {
    const start = range[1] === '' ? Math.max(0, size - Number(range[2])) : Number(range[1]);
    const end = range[1] !== '' && range[2] !== '' ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': end - start + 1,
    });
    if (req.method === 'HEAD') res.end();
    else createReadStream(path, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'accept-ranges': 'bytes', 'content-length': size });
  if (req.method === 'HEAD') res.end();
  else createReadStream(path).pipe(res);
}

createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (url.pathname.startsWith('/api/')) {
    const proxy = request({ port: apiPort, path: req.url, method: req.method, headers: req.headers }, (upstream) => {
      res.writeHead(upstream.statusCode ?? 502, upstream.headers);
      upstream.pipe(res);
    });
    proxy.on('error', () => res.writeHead(502).end('api server is not running (npm run api)'));
    req.pipe(proxy);
    return;
  }
  const pathname = url.pathname.endsWith('/') ? `${url.pathname}index.html` : url.pathname;
  const headers = { 'content-type': TYPES[extname(pathname)] ?? 'application/octet-stream', 'cache-control': 'no-cache' };
  const br = resolve(distBr, pathname);
  if (br && existsSync(br) && /\bbr\b/.test(req.headers['accept-encoding'] ?? '')) {
    serveFile(req, res, br, { ...headers, 'content-encoding': 'br' });
    return;
  }
  const path = resolve(dist, pathname);
  if (!path || !existsSync(path) || statSync(path).isDirectory()) {
    res.writeHead(404).end('not found');
    return;
  }
  serveFile(req, res, path, headers);
}).listen(port, () => {
  console.log(`http://localhost:${port}/ で dist/ を配っています（/api/ は ${apiPort} 番へ転送）`);
});
