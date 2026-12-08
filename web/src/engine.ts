// ブラウザの中で動く DuckDB（DuckDB Wasm）。main.ts からページの表示のあとに読み込む。
//
// - wasm と worker は自分のサイトから配る（/duckdb/<版>/）。eh のバンドルだけを使う
// - Parquet は registerFileURL でファイル名（'ais.parquet' など）に結び付け、
//   SQL からはそのファイル名で読む。DuckDB は HTTP の Range で必要な部分だけを取りにいく
// - クエリが読んだ量を出すため、worker の中の XMLHttpRequest を包んで、受け取ったバイト数を
//   BroadcastChannel でこちらに知らせる（DuckDB Wasm は worker の中で同期の XHR で読む）
import * as duckdb from '@duckdb/duckdb-wasm';
import { formatNumber } from './format';
import { datasets } from './queries';
import { SHOWN_ROWS, type Cell, type ResultSet } from './table';
import { displayType } from './format';

const IO_CHANNEL = 'duckdb-io';

// worker の先頭に足すコード。DuckDB の worker を読み込む前に XMLHttpRequest を包む
const IO_COUNTER = `
(() => {
  if (typeof BroadcastChannel !== 'function') return;
  const channel = new BroadcastChannel(${JSON.stringify(IO_CHANNEL)});
  const proto = XMLHttpRequest.prototype;
  const open = proto.open;
  const send = proto.send;
  proto.open = function (method, url, ...rest) {
    this.__ioUrl = String(url);
    return open.call(this, method, url, ...rest);
  };
  proto.send = function (...args) {
    const result = send.apply(this, args);
    try {
      const bytes = this.response && this.response.byteLength;
      if (bytes) channel.postMessage({ url: this.__ioUrl, bytes });
    } catch (e) {}
    return result;
  };
})();
`;

let conn: duckdb.AsyncDuckDBConnection | null = null;
const bytesRead = new Map<string, number>(); // ファイル名 → 今のクエリで読んだバイト数

function fileOf(url: string): string {
  return new URL(url, location.href).pathname.split('/').pop() ?? url;
}

/** 準備の段階。本体（wasm）を読み込む → 起動する → Parquet を読む拡張を読み込む */
export type LoadStep = 'download' | 'start' | 'extension';

/** エンジンを読み込む。onProgress には、今の段階と、その段階の進み具合（0〜1）が届く */
export async function load(onProgress: (step: LoadStep, ratio: number) => void): Promise<string> {
  const features = await duckdb.getPlatformFeatures();
  if (!features.wasmExceptions) {
    throw new Error('このブラウザは WebAssembly の例外処理に対応していません');
  }
  const base = new URL(`/duckdb/${__DUCKDB_WASM_VERSION__}/`, location.href);
  const workerUrl = new URL('duckdb-browser-eh.worker.js', base).href;
  const blobUrl = URL.createObjectURL(
    new Blob([IO_COUNTER, `importScripts(${JSON.stringify(workerUrl)});`], { type: 'text/javascript' }),
  );
  if (typeof BroadcastChannel === 'function') {
    new BroadcastChannel(IO_CHANNEL).onmessage = (e: MessageEvent<{ url: string; bytes: number }>) => {
      const file = fileOf(e.data.url);
      bytesRead.set(file, (bytesRead.get(file) ?? 0) + e.data.bytes);
    };
  }
  try {
    const db = new duckdb.AsyncDuckDB(new duckdb.VoidLogger(), new Worker(blobUrl));
    await db.instantiate(new URL('duckdb-eh.wasm', base).href, null, (p) =>
      onProgress('download', Math.min(1, p.bytesLoaded / __DUCKDB_WASM_SIZE__)),
    );
    onProgress('start', 0);
    await db.open({
      query: { castDecimalToDouble: true },
      // 既定のままだと HTTP のファイルを丸ごと読みにいくことがあった（78MB の Parquet で確認）。
      // サーバー（CloudFront + S3）は Range に答えるので、Range で必要な部分だけを読ませる
      filesystem: { reliableHeadRequests: true, allowFullHTTPReads: true, forceFullHTTPReads: false },
    });
    for (const { file } of datasets) {
      const url = new URL(`/data/${file}`, location.href).href;
      await db.registerFileURL(file, url, duckdb.DuckDBDataProtocol.HTTP, false);
    }
    conn = await db.connect();
    onProgress('extension', 0);
    // Parquet を読む拡張も自分のサイトから取る（既定では extensions.duckdb.org から取りにいく）。
    // 最初のクエリで待たせないよう、ここで読み込んでおく
    const repository = new URL('/duckdb/extensions', location.href).href;
    await conn.query(`SET custom_extension_repository = '${repository}'`);
    await conn.query('LOAD parquet');
    return await db.getVersion();
  } finally {
    URL.revokeObjectURL(blobUrl);
  }
}

// Apache Arrow の型の番号（Arrow の仕様の Type で決まっている）
const ARROW = { Int: 2, Float: 3, Binary: 4, Utf8: 5, Bool: 6, Decimal: 7, Date: 8, Time: 9, Timestamp: 10, Interval: 11, List: 12, Struct: 13, LargeUtf8: 20 };

// DuckDB Wasm は結果を Arrow で返すので、Arrow の型から DuckDB の SQL の型名を作る
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function sqlTypeOf(type: any): string {
  switch (type.typeId) {
    case ARROW.Int: {
      const name = ({ 8: 'TINYINT', 16: 'SMALLINT', 32: 'INTEGER', 64: 'BIGINT' } as Record<number, string>)[type.bitWidth];
      return type.isSigned ? name : `U${name}`;
    }
    case ARROW.Float:
      return type.precision === 2 ? 'DOUBLE' : 'FLOAT';
    case ARROW.Utf8:
    case ARROW.LargeUtf8:
      return 'VARCHAR';
    case ARROW.Bool:
      return 'BOOLEAN';
    case ARROW.Date:
      return 'DATE';
    case ARROW.Time:
      return 'TIME';
    case ARROW.Timestamp:
      return type.timezone ? 'TIMESTAMP WITH TIME ZONE' : 'TIMESTAMP';
    case ARROW.Decimal:
      return `DECIMAL(${type.precision},${type.scale})`;
    case ARROW.Interval:
      return 'INTERVAL';
    case ARROW.Binary:
      return 'BLOB';
    case ARROW.List:
      return `${sqlTypeOf(type.children[0].type)}[]`;
    case ARROW.Struct:
      return `STRUCT(${type.children.map((f: { name: string; type: unknown }) => `${f.name} ${sqlTypeOf(f.type)}`).join(', ')})`;
    default:
      return String(type);
  }
}

function formatTimestamp(ms: number, dateOnly: boolean): string {
  const iso = new Date(ms).toISOString(); // 2026-12-04T22:55:00.000Z
  const [date, time] = iso.split('T');
  return dateOnly ? date : `${date} ${time.replace('Z', '').replace(/\.000$/, '')}`;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function formatArrow(value: any, type: any): Cell {
  if (value === null || value === undefined) return null;
  switch (type.typeId) {
    case ARROW.Timestamp:
      return formatTimestamp(Number(value), false);
    case ARROW.Date:
      return formatTimestamp(Number(value), true);
    case ARROW.Float:
      return formatNumber(Number(value), displayType(sqlTypeOf(type)));
    case ARROW.Bool:
      return value ? 'true' : 'false';
    case ARROW.List: {
      const child = type.children[0].type;
      return `[${Array.from(value as Iterable<unknown>, (v) => formatArrow(v, child) ?? 'NULL').join(', ')}]`;
    }
    case ARROW.Struct:
      return `{${type.children
        .map((f: { name: string; type: unknown }) => `'${f.name}': ${formatArrow(value[f.name], f.type) ?? 'NULL'}`)
        .join(', ')}}`;
    default:
      return String(value);
  }
}

export interface EngineResult {
  result: ResultSet;
  ms: number;
  bytesRead: Map<string, number>;
}

// これより多い行を返すクエリは、数えるのを途中で止める（スマホのメモリと時間を守る）
const MAX_COUNTED_ROWS = 100_000;

type Batch = { numRows: number; schema: { fields: { type: unknown }[] }; getChildAt(i: number): { get(r: number): unknown } | null };

function formatRow(batch: Batch, r: number): Cell[] {
  return batch.schema.fields.map((f, i) => formatArrow(batch.getChildAt(i)!.get(r), f.type));
}

export async function run(sql: string): Promise<EngineResult> {
  if (!conn) throw new Error('エンジンの準備ができていません');
  bytesRead.clear();
  const started = performance.now();

  // 結果を一度に全部受け取らず、まとまり（RecordBatch）ごとに受け取る。
  // 表に出すのは先頭と末尾の 20 行ずつなので、先頭の 40 行と、末尾を含む最近のまとまりだけを持つ
  const reader = await conn.send(sql, true);
  // reader は開く前の状態で返ってくるので、開いて列の情報を取っておく
  // （読み終えると reader が閉じて schema が空になる）
  await reader.open();
  const fields = (reader.schema?.fields ?? []) as { name: string; type: unknown }[];
  const head: Cell[][] = [];
  let recent: Batch[] = [];
  let total = 0;
  let partial = false;
  for await (const batch of reader as AsyncIterable<Batch>) {
    for (let r = 0; r < batch.numRows && head.length < SHOWN_ROWS; r++) head.push(formatRow(batch, r));
    total += batch.numRows;
    recent.push(batch);
    // 末尾の 20 行を出すのに要らない古いまとまりは捨てる
    while (recent.length > 1 && recent.slice(1).reduce((n, b) => n + b.numRows, 0) >= SHOWN_ROWS / 2) recent.shift();
    if (total > MAX_COUNTED_ROWS) {
      partial = true;
      await conn.cancelSent().catch(() => false);
      break;
    }
  }
  const ms = performance.now() - started;
  // worker からの「読んだ量」の知らせは結果と別の経路で届くので、少しだけ待つ
  await new Promise((resolve) => setTimeout(resolve, 50));

  let rows: Cell[][];
  if (partial || total <= SHOWN_ROWS) {
    rows = head;
  } else {
    const tail = recent.flatMap((b) => Array.from({ length: b.numRows }, (_, r) => formatRow(b, r))).slice(-SHOWN_ROWS / 2);
    rows = [...head.slice(0, SHOWN_ROWS / 2), ...tail];
  }
  return {
    result: {
      columns: fields.map((f) => ({ name: f.name, type: displayType(sqlTypeOf(f.type)) })),
      rows,
      totalRows: total,
      partial,
    },
    ms,
    bytesRead: new Map(bytesRead),
  };
}
