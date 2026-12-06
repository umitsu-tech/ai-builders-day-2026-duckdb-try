// DuckDB の CLI（duckbox 形式）と同じ見た目の罫線の表を、文字列で組み立てる。

export interface Column {
  name: string;
  type: string; // CLI と同じ表記（int64, varchar, timestamp など）
}

export type Cell = string | null;

export interface ResultSet {
  columns: Column[];
  rows: Cell[][]; // 表に出す行（多いときは先頭と末尾の 20 行ずつ）
  totalRows: number;
}

export const SHOWN_ROWS = 40;

/** 行が多いときは CLI と同じく先頭と末尾の 20 行ずつだけを出す */
export function pickRows<T>(total: number, get: (index: number) => T): T[] {
  if (total <= SHOWN_ROWS) return Array.from({ length: total }, (_, i) => get(i));
  const half = SHOWN_ROWS / 2;
  return [
    ...Array.from({ length: half }, (_, i) => get(i)),
    ...Array.from({ length: half }, (_, i) => get(total - half + i)),
  ];
}

const NUMERIC = /^(u?int\d+|double|float|decimal)/;

// 日本語などの全角の文字は、等幅のフォントで半角 2 文字分の幅を取る
function charWidth(cp: number): number {
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe30 && cp <= 0xfe4f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function textWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += charWidth(ch.codePointAt(0)!);
  return width;
}

function truncate(text: string, max: number): string {
  if (textWidth(text) <= max) return text;
  let out = '';
  let width = 0;
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0)!);
    if (width + w > max - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

const pad = (text: string, width: number, align: 'left' | 'right' | 'center') => {
  const space = width - textWidth(text);
  if (align === 'right') return ' '.repeat(space) + text;
  if (align === 'left') return text + ' '.repeat(space);
  const left = Math.floor(space / 2);
  return ' '.repeat(left) + text + ' '.repeat(space - left);
};

export function renderTable(result: ResultSet, maxColumnWidth: number): string {
  const { columns, rows, totalRows } = result;
  if (columns.length === 0) return '';
  // 1 行の中の改行は CLI と同じく \n と書いて 1 行に収める
  const cells = rows.map((row) => row.map((cell) => (cell === null ? 'NULL' : cell.replace(/\r?\n/g, '\\n'))));
  const widths = columns.map((col, i) =>
    Math.min(
      maxColumnWidth,
      Math.max(textWidth(col.name), textWidth(col.type), ...cells.map((row) => textWidth(row[i]))),
    ),
  );
  const line = (left: string, mid: string, right: string) =>
    left + widths.map((w) => '─'.repeat(w + 2)).join(mid) + right;
  const row = (values: string[], align: (i: number) => 'left' | 'right' | 'center') =>
    `│ ${values.map((v, i) => pad(truncate(v, widths[i]), widths[i], align(i))).join(' │ ')} │`;
  const valueAlign = (i: number) => (NUMERIC.test(columns[i].type) ? 'right' : 'left');

  const out = [
    line('┌', '┬', '┐'),
    row(
      columns.map((c) => c.name),
      () => 'center',
    ),
    row(
      columns.map((c) => c.type),
      () => 'center',
    ),
    line('├', '┼', '┤'),
  ];
  const elided = totalRows > rows.length;
  cells.forEach((values, index) => {
    if (elided && index === rows.length / 2) {
      for (let k = 0; k < 3; k++) out.push(row(columns.map(() => '·'), () => 'center'));
    }
    out.push(row(values, valueAlign));
  });
  out.push(line('└', '┴', '┘'));
  return out.join('\n');
}
