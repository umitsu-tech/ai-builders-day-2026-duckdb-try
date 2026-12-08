// 用意したクエリの一覧（shared/queries.json）。軽量モードの Lambda も同じファイルを読む。
import catalog from '../../shared/queries.json';

export interface Param {
  default: number;
  min: number;
  max: number;
}

export interface Query {
  id: string;
  dataset: string;
  label: string;
  sql: string;
  kind?: 'ai';
  question?: string;
  param?: Param;
}

export interface Dataset {
  id: string;
  file: string;
  label: string;
  source: string;
}

export const datasets = catalog.datasets as Dataset[];
export const queries = catalog.queries as Query[];

export function fillTemplate(query: Query, n = query.param?.default): string {
  return n === undefined ? query.sql : query.sql.replace('{n}', String(n));
}

// 埋めた数字が SQL の何文字目にあるか（入力欄をタップしたときに数字を選んだ状態にする）
export function numberRange(query: Query, n = query.param?.default): [number, number] | null {
  const start = query.sql.indexOf('{n}');
  if (start < 0 || n === undefined) return null;
  return [start, start + String(n).length];
}

// 空白の違いと末尾の ; は無視して比べる
const normalize = (sql: string) => sql.trim().replace(/;\s*$/, '').replace(/\s+/g, ' ');
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const matchers = queries.map((query) => {
  const template = normalize(query.sql);
  if (!query.param) return { query, exact: template, pattern: null };
  const [before, after] = template.split('{n}');
  return { query, exact: null, pattern: new RegExp(`^${escapeRegExp(before)}(-?\\d+)${escapeRegExp(after)}$`) };
});

/**
 * 入力欄の SQL が、用意したクエリ（数字だけ書き換えたものを含む）かどうかを調べる。
 * 用意したクエリなら、エンジンの準備ができる前でも軽量モード（Lambda）で流せる。
 */
export function findPrepared(sql: string): { query: Query; n?: number } | null {
  const text = normalize(sql);
  for (const { query, exact, pattern } of matchers) {
    if (exact !== null && text === exact) return { query };
    const m = pattern?.exec(text);
    if (m) return { query, n: Number(m[1]) };
  }
  return null;
}
