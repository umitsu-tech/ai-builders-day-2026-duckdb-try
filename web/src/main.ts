// お試しのページの画面の動き。
//
// ページはすぐ表示し、DuckDB Wasm（エンジン）は裏で読み込む。準備ができるまでの間と、
// 読み込めなかったときは、用意したクエリだけを軽量モード（Lambda）で流す。
// 準備ができたら、そこから先は端末の中（ブラウザの中）で流す形に自動で切り替える。
import './style.css';
import { formatBytes } from './format';
import { LambdaError, runOnLambda } from './lambda';
import { datasets, fillTemplate, findPrepared, numberRange, queries, type Query } from './queries';
import { renderTable, type ResultSet } from './table';

type Engine = typeof import('./engine');
type EngineState = 'loading' | 'ready' | 'failed';
type LoadStep = import('./engine').LoadStep;

const log = document.querySelector<HTMLDivElement>('#log')!;
const form = document.querySelector<HTMLFormElement>('#prompt')!;
const input = document.querySelector<HTMLTextAreaElement>('#sql')!;
const status = document.querySelector<HTMLParagraphElement>('#engine')!;
const progress = document.querySelector<HTMLDivElement>('#progress')!;
const terminal = document.querySelector<HTMLElement>('#terminal')!;

// 「スマホで実行」「PC で実行」のように、どこで動いたかを出す（英数字と日本語のあいだは空ける）
const DEVICE = matchMedia('(pointer: coarse)').matches ? 'スマホ' : 'PC ';

let state: EngineState = 'loading';
let engine: Engine | null = null;
const waiting: string[] = []; // エンジンの準備を待っている SQL（来た順に流す）
let chain = Promise.resolve();
const history: string[] = [];
let historyIndex = 0;
// ボタンで入れた SQL の数字の位置。入力欄をタップしたら数字を選んだ状態にする
let numberSelection: { value: string; range: [number, number] } | null = null;

// ---- 表示 ----

function setStatus(next: EngineState, text: string) {
  state = next;
  status.dataset.state = next;
  status.textContent = text;
  progress.hidden = next !== 'loading';
}

// 準備の段階ごとに、バーのどこからどこまでを使うか（%）。Fast 4G のスマホの画面で測った時間の割合
// （プログラム 1.6 秒、本体 5.8 秒、起動 0.1 秒、拡張 0.9 秒）に合わせている
const STEPS: Record<'script' | LoadStep, { from: number; to: number; text: string }> = {
  script: { from: 0, to: 15, text: 'エンジンのプログラムを読み込み中' },
  download: { from: 15, to: 85, text: 'エンジン本体を読み込み中' },
  start: { from: 85, to: 88, text: 'エンジンを起動中' },
  extension: { from: 88, to: 100, text: 'Parquet を読む拡張を読み込み中' },
};

function showProgress(step: keyof typeof STEPS, ratio = 0) {
  const { from, to, text } = STEPS[step];
  const percent = Math.floor(from + (to - from) * ratio);
  (progress.firstElementChild as HTMLElement).style.width = `${percent}%`;
  setStatus('loading', `準備中 ${percent}%　${text}（ボタンはもう押せます）`);
}

function element<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = '') {
  const el = document.createElement(tag);
  el.className = className;
  el.textContent = text;
  return el;
}

function scrollToEntry(entry: HTMLElement) {
  log.scrollTop = entry.offsetTop - log.offsetTop;
  // 下のボタンを押したときなど、端末の画面が見えていなければ見えるところまで動かす
  const rect = terminal.getBoundingClientRect();
  if (rect.top < 0 || rect.top > innerHeight * 0.5) terminal.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function newEntry(sql: string, question?: string): HTMLElement {
  const entry = element('div', 'entry');
  if (question) entry.append(element('div', 'question', `-- 質問: ${question}`));
  const echo = sql
    .split('\n')
    .map((line, i) => `${i === 0 ? 'D' : '‣'} ${line}`)
    .join('\n');
  entry.append(element('pre', 'echo', echo));
  log.append(entry);
  scrollToEntry(entry);
  return entry;
}

// scroll を false にすると、足すだけで画面は動かさない（先頭のデータの概要を読んでいる人の邪魔をしない）
function systemLine(text: string, className = 'system', scroll = true) {
  const entry = element('div', `entry ${className}`, text);
  log.append(entry);
  if (scroll) scrollToEntry(entry);
}

// 表の 1 列の幅の上限は、端末の画面の幅から決める（はみ出した分は横に動かして見る）
function maxColumnWidth(): number {
  const probe = element('span', 'probe', '0'.repeat(10));
  log.append(probe);
  const charWidth = probe.getBoundingClientRect().width / 10 || 8;
  probe.remove();
  const columns = Math.floor((log.clientWidth - 16) / charWidth);
  return Math.max(16, Math.min(60, columns - 14));
}

function showResult(entry: HTMLElement, result: ResultSet, meta: string[]) {
  entry.append(element('pre', 'table', renderTable(result, maxColumnWidth())));
  const total = result.totalRows.toLocaleString();
  const rows = result.partial
    ? `${total} 行以上（途中で止めて、最初の ${result.rows.length} 行を表示。LIMIT を付けると速くなります）`
    : `${total} 行${result.totalRows > result.rows.length ? `（${result.rows.length} 行を表示）` : ''}`;
  entry.append(element('p', 'meta', [rows, ...meta].join(' · ')));
  scrollToEntry(entry);
}

function showMessage(entry: HTMLElement, text: string, kind: 'notice' | 'error') {
  entry.append(element('p', kind, text));
  scrollToEntry(entry);
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} 秒`;

// どのファイルを、ファイルの大きさのうちどれだけ読んだか
function readMeta(sql: string, bytesRead: Map<string, number>): string[] {
  return datasets
    .filter(({ file }) => sql.includes(file))
    .map(({ file }) => {
      const size = __DATA_SIZES__[file] ?? 0;
      const read = bytesRead.get(file) ?? 0;
      if (read === 0) return `${file}: 新しい通信なし（読み込み済みの分を使用）`;
      return `${file}: ${formatBytes(size)} のうち ${formatBytes(read)} を読んだ`;
    });
}

// ---- 実行 ----

function submit(sql: string, question?: string) {
  const text = sql.trim();
  if (!text) return;
  if (history.at(-1) !== text) history.push(text);
  historyIndex = history.length;
  chain = chain.then(() => execute(text, question)).catch((e) => console.error(e));
}

async function runOnEngine(entry: HTMLElement, sql: string) {
  try {
    const { result, ms, bytesRead } = await engine!.run(sql);
    showResult(entry, result, [seconds(ms), `${DEVICE}で実行`, ...readMeta(sql, bytesRead)]);
  } catch (e) {
    showMessage(entry, e instanceof Error ? e.message : String(e), 'error');
  }
}

async function execute(sql: string, question?: string) {
  const entry = newEntry(sql, question ?? findPrepared(sql)?.query.question);

  if (state === 'ready' && engine) {
    await runOnEngine(entry, sql);
    return;
  }

  const prepared = findPrepared(sql);
  if (prepared) {
    const { query, n } = prepared;
    if (query.param && n !== undefined && (n < query.param.min || n > query.param.max)) {
      showMessage(
        entry,
        `軽量モードでは、数字は ${query.param.min}〜${query.param.max} にしてください（エンジンの準備ができたら自由に書けます）`,
        'notice',
      );
      return;
    }
    try {
      const { result, ms, cached } = await runOnLambda(query.id, n);
      showResult(entry, result, [seconds(ms), cached ? 'Lambda で実行（CloudFront のキャッシュ）' : 'Lambda で実行']);
    } catch (e) {
      const message = e instanceof LambdaError ? e.message : String(e);
      if (state === 'ready' && engine) {
        // Lambda を待っているあいだにエンジンの準備ができていたら、その場で流し直す
        showMessage(entry, `${message}。${DEVICE}の中で流し直します`, 'notice');
        await runOnEngine(entry, sql);
      } else if (state === 'loading') {
        waiting.push(sql);
        showMessage(entry, `${message}。エンジンの準備ができたら、${DEVICE}の中で流します`, 'notice');
      } else {
        showMessage(entry, message, 'error');
      }
    }
    return;
  }

  if (state === 'loading') {
    waiting.push(sql);
    showMessage(entry, 'エンジンを読み込み中です。準備ができたら流します（ボタンのクエリは今すぐ流せます）', 'notice');
    return;
  }
  showMessage(entry, 'この端末ではエンジンを読み込めなかったので、自由な SQL は流せません。ボタンのクエリは流せます', 'error');
}

function usePrepared(query: Query) {
  const sql = fillTemplate(query);
  input.value = sql;
  resizeInput();
  const range = numberRange(query);
  numberSelection = range ? { value: sql, range } : null;
  submit(sql, query.question);
}

// ---- エンジンの読み込み ----

async function startEngine() {
  showProgress('script');
  try {
    const mod = await import('./engine');
    const version = await mod.load(showProgress);
    engine = mod;
    setStatus('ready', `準備 OK　ここからは${DEVICE}の中の DuckDB ${version} で動きます`);
    // まだ何も流していなければ、先頭のデータの概要が見えたままにしておく
    systemLine(
      `DuckDB ${version}（DuckDB Wasm）の準備ができました。ここからは${DEVICE}の中で SQL が動きます。`,
      'system',
      history.length > 0,
    );
    for (const sql of waiting.splice(0)) submit(sql);
  } catch (e) {
    console.error(e);
    setStatus('failed', 'エンジンを読み込めませんでした。ボタンのクエリは軽量モード（Lambda）で動きます');
    const dropped = waiting.splice(0).length;
    if (dropped > 0) {
      systemLine(`この端末ではエンジンを読み込めなかったので、待っていた SQL（${dropped} 件）は流せませんでした。`, 'error');
    }
  }
}

// ---- 入力欄 ----

function resizeInput() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight}px`;
}

input.addEventListener('input', resizeInput);

input.addEventListener('focus', () => {
  const selection = numberSelection;
  numberSelection = null;
  if (selection && selection.value === input.value) {
    // タップした位置にカーソルが置かれたあとで選び直す
    setTimeout(() => input.setSelectionRange(...selection.range), 0);
  }
});

input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
    return;
  }
  // ↑↓ で前に流した SQL を呼び出す（CLI と同じ）
  const atStart = input.selectionStart === 0 && input.selectionEnd === 0;
  const atEnd = input.selectionStart === input.value.length;
  if (e.key === 'ArrowUp' && atStart && historyIndex > 0) {
    e.preventDefault();
    input.value = history[--historyIndex];
    resizeInput();
  } else if (e.key === 'ArrowDown' && atEnd && historyIndex < history.length) {
    e.preventDefault();
    input.value = history[++historyIndex] ?? '';
    resizeInput();
  }
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  submit(input.value);
});

// ---- ボタン ----

function renderQueries() {
  const container = document.querySelector<HTMLElement>('#queries')!;
  for (const dataset of datasets) {
    const group = element('section', 'group');
    // データが 1 つのときは、題と大きさは端末の画面の先頭の概要（index.html の .intro）に任せ、ここでは出典だけを出す
    if (datasets.length > 1) {
      const heading = element('h2', '', dataset.label);
      heading.append(element('span', 'size', formatBytes(__DATA_SIZES__[dataset.file] ?? 0)));
      group.append(heading);
    }
    group.append(element('p', 'source', `${dataset.file}（${dataset.source}）`));

    const chips = element('div', 'chips');
    for (const query of queries.filter((q) => q.dataset === dataset.id && q.kind !== 'ai')) {
      const button = element('button', 'chip', query.label);
      button.type = 'button';
      button.addEventListener('click', () => usePrepared(query));
      chips.append(button);
    }
    group.append(chips);

    const aiQueries = queries.filter((q) => q.dataset === dataset.id && q.kind === 'ai');
    if (aiQueries.length > 0) {
      group.append(
        element('h3', '', 'AI が書いたクエリ'),
        element('p', 'source', 'AI エージェントに日本語で聞いて、返ってきた SQL です（このページでは AI を呼びません）'),
      );
      for (const query of aiQueries) {
        const card = element('article', 'ai');
        const button = element('button', 'chip', '流す');
        button.type = 'button';
        button.addEventListener('click', () => usePrepared(query));
        card.append(element('p', 'ask', `「${query.question}」`), element('pre', 'answer', query.sql), button);
        group.append(card);
      }
    }
    container.append(group);
  }
}

function renderOtherWays() {
  const url = (file: string) => `${location.origin}/data/${file}`;
  // どのデータでも動くように、列の名前に頼らないクエリにする
  const commands = [
    `curl https://install.duckdb.org | sh`,
    ...datasets.flatMap(({ file }) => [
      `~/.duckdb/cli/latest/duckdb -c "SELECT count(*) FROM '${url(file)}'"`,
      `~/.duckdb/cli/latest/duckdb -c "FROM '${url(file)}' LIMIT 5"`,
    ]),
  ];
  for (const pre of document.querySelectorAll<HTMLElement>('[data-commands]')) {
    pre.textContent = commands.join('\n');
  }
  for (const button of document.querySelectorAll<HTMLButtonElement>('[data-copy]')) {
    button.addEventListener('click', async () => {
      const target = document.querySelector<HTMLElement>(button.dataset.copy!);
      await navigator.clipboard?.writeText(target?.textContent ?? '');
      button.textContent = 'コピーしました';
      setTimeout(() => (button.textContent = 'コピー'), 1500);
    });
  }
}

renderQueries();
renderOtherWays();
systemLine(
  `ボタンを押すと SQL が流れます。数字は書き換えられます（入力欄を${DEVICE === 'スマホ' ? 'タップ' : 'クリック'}すると数字が選ばれます）。`,
  'system',
  false,
);
// 先に画面を描いてから、エンジンの読み込みを始める
requestAnimationFrame(() => setTimeout(startEngine, 0));
