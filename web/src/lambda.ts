// 軽量モード: 用意したクエリを CloudFront の /api/query 経由で Lambda の DuckDB に流す。
// 送るのはクエリの ID と数字だけ（Lambda の側でも型と範囲を確かめる）。
import { displayType, formatJsonValue } from './format';
import { pickRows, SHOWN_ROWS, type ResultSet } from './table';

export class LambdaError extends Error {}

interface ApiResponse {
  columns: { name: string; type: string }[];
  rows: unknown[][];
  truncated: boolean;
  error?: string;
}

function timeoutSignal(ms: number): AbortSignal {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), ms);
  return controller.signal;
}

export async function runOnLambda(id: string, n?: number): Promise<{ result: ResultSet; ms: number; cached: boolean }> {
  const params = new URLSearchParams({ id });
  if (n !== undefined) params.set('n', String(n));
  const started = performance.now();
  let res: Response;
  try {
    res = await fetch(`/api/query?${params}`, { signal: timeoutSignal(15000) });
  } catch {
    throw new LambdaError('軽量モード（Lambda）につながりませんでした');
  }
  const body = (await res.json().catch(() => ({}))) as Partial<ApiResponse>;
  if (!res.ok || !body.columns || !body.rows) {
    const reason = res.status === 429 ? '混み合っています' : (body.error ?? `HTTP ${res.status}`);
    throw new LambdaError(`軽量モード（Lambda）で流せませんでした: ${reason}`);
  }
  const columns = body.columns.map((c) => ({ name: c.name, type: displayType(c.type) }));
  const rows = body.rows;
  const format = (r: number) => rows[r].map((v, i) => formatJsonValue(v, columns[i].type));
  // Lambda は行数に上限があり、超えたら先頭だけを返して truncated を立てる。
  // そのときは末尾が本当の末尾ではないので、先頭の行だけを「途中まで」として出す
  const partial = body.truncated === true;
  return {
    result: {
      columns,
      rows: partial
        ? Array.from({ length: Math.min(rows.length, SHOWN_ROWS) }, (_, r) => format(r))
        : pickRows(rows.length, format),
      totalRows: rows.length,
      partial,
    },
    ms: performance.now() - started,
    // CloudFront が前の結果を使い回したとき（同じクエリと数字）は Lambda を呼んでいない
    cached: /hit/i.test(res.headers.get('x-cache') ?? ''),
  };
}
