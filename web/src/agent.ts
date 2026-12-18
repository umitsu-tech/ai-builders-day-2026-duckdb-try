// ログ調査のエージェントのページ（/agent/）。Issue #6。
// 問いを中継の Lambda（/agent/api/ask）に POST で送り、1 行に 1 つの JSON（NDJSON）で届く途中経過を、届いたそばから画面に足す。
// ページと API は CloudFront の Basic 認証の内側にあるので、同じオリジンへの fetch にはブラウザが資格情報を付けて送る。
import './style.css';
import './agent.css';
import agent from '../../shared/log_agent.json';
import { renderMarkdown } from './markdown';

type AgentEvent =
  | { type: 'tool'; id?: string; sql: string }
  | { type: 'result'; id?: string; rows?: number; ms?: number; error?: string }
  | { type: 'text'; text: string }
  | { type: 'usage'; input: number; output: number; cacheRead?: number; cacheWrite?: number }
  | { type: 'done'; reason: string }
  | { type: 'error'; message: string }
  | { type: 'ping' };

const form = document.querySelector<HTMLFormElement>('#ask')!;
const question = document.querySelector<HTMLTextAreaElement>('#question')!;
const run = document.querySelector<HTMLButtonElement>('#run')!;
const status = document.querySelector<HTMLParagraphElement>('#status')!;
const steps = document.querySelector<HTMLOListElement>('#steps')!;
const answer = document.querySelector<HTMLDivElement>('#answer')!;
const usage = document.querySelector<HTMLParagraphElement>('#usage')!;

question.value = agent.question;

// 答えきれずに止まった理由
const STOP_REASONS: Record<string, string> = {
  max_iterations_exceeded: 'モデルを呼ぶ回数の上限で止まりました',
  timeout_exceeded: '時間の上限で止まりました',
  max_tokens: '答えの長さの上限で止まりました',
};

function setStatus(text: string, state: 'ready' | 'loading' | 'failed'): void {
  status.textContent = text;
  status.dataset.state = state;
}

/** SQL を 1 本足す。note は、エージェントがその SQL の直前に書いた一言（何をしているか）。無ければ出さない */
function addStep(sql: string, note: string): HTMLElement {
  const li = document.createElement('li');
  if (note) {
    const p = document.createElement('p');
    p.className = 'agent-step-note';
    p.textContent = note;
    li.append(p);
  }
  const pre = document.createElement('pre');
  pre.textContent = sql;
  const result = document.createElement('p');
  result.className = 'agent-result';
  result.textContent = '→ 流しています…';
  li.append(pre, result);
  steps.append(li);
  return result;
}

/** 入力はキャッシュに読んだ分・書いた分を含む数。内訳はかっこに出す */
function formatUsage(u: Extract<AgentEvent, { type: 'usage' }>): string {
  const n = (v: number) => v.toLocaleString();
  const cached = [u.cacheRead ? `読み ${n(u.cacheRead)}` : '', u.cacheWrite ? `書き ${n(u.cacheWrite)}` : ''].filter(Boolean);
  const detail = cached.length ? `（うちキャッシュの${cached.join('・')}）` : '';
  return `トークン: 入力 ${n(u.input)}${detail}・出力 ${n(u.output)}`;
}

function showError(message: string): void {
  const p = document.createElement('p');
  p.className = 'agent-error';
  p.textContent = message;
  answer.append(p);
}

/**
 * 問いを POST する。CloudFront が関数 URL に署名して渡すとき、POST は本文の SHA-256 が要る（Lambda は署名のない本文を受けない）
 * ので、ブラウザで計算して x-amz-content-sha256 に入れる
 */
async function post(q: string): Promise<Response> {
  const body = JSON.stringify({ q });
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body));
  const hash = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
  return fetch('/agent/api/ask', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-amz-content-sha256': hash },
    body,
    cache: 'no-store',
  });
}

/** 届いた順に、1 行ずつ JSON を取り出す（途中で切れた行は次のかたまりとつなぐ） */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<AgentEvent> {
  const reader = body.getReader();
  const decoder = new TextDecoder(); // stream: true で、かたまりの境目で切れた文字（日本語）もつなぐ
  let rest = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    rest += decoder.decode(value, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.trim()) yield JSON.parse(line) as AgentEvent;
  }
  if (rest.trim()) yield JSON.parse(rest) as AgentEvent;
}

async function ask(q: string): Promise<void> {
  steps.replaceChildren();
  answer.replaceChildren();
  usage.textContent = '';
  // 答えは Markdown で少しずつ届く。届いた分をまとめて持ち、届くたびに組み直す（太字の ** が閉じるまでは文字のまま見える）。
  // 次の SQL が届いたら、それまでの文はその SQL の一言（何をしているか）なので、答えの欄から SQL の見出しへ移す。
  // 最後の SQL のあとに届いた文だけが答えとして残る（Issue #14）
  const answerText = document.createElement('div');
  answerText.className = 'agent-text';
  answer.append(answerText);
  let text = '';

  const started = performance.now();
  const seconds = () => Math.round((performance.now() - started) / 1000);
  const timer = setInterval(() => setStatus(`調べています（${seconds()} 秒）`, 'loading'), 1000);
  setStatus('調べています（0 秒）', 'loading');
  // 結果を待っている SQL の行。同じターンで何本も呼ぶことがあるので、呼び出しの ID で対応させる
  const pending = new Map<string, HTMLElement>();
  let failed = false;
  try {
    const res = await post(q);
    if (res.status === 401) throw new Error('ログインが切れました。ページを読み込み直してください');
    if (!res.ok || !res.body) throw new Error(`API が ${res.status} を返しました`);
    for await (const ev of readLines(res.body)) {
      switch (ev.type) {
        case 'tool': {
          // 一言は文字のまま出すので、太字の ** は外す
          const note = text.replace(/\*\*/g, '').replace(/\s+/g, ' ').trim();
          text = '';
          answerText.replaceChildren();
          pending.set(ev.id ?? '', addStep(ev.sql, note));
          break;
        }
        case 'result': {
          const line = pending.get(ev.id ?? '');
          if (line) {
            line.textContent = ev.error ? `→ エラー: ${ev.error}` : `→ ${ev.rows} 行（${ev.ms} ms）`;
            line.classList.toggle('agent-error', Boolean(ev.error));
            pending.delete(ev.id ?? '');
          }
          break;
        }
        case 'text':
          text += ev.text;
          answerText.replaceChildren(...renderMarkdown(text));
          break;
        case 'usage':
          usage.textContent = formatUsage(ev);
          break;
        case 'done':
          if (STOP_REASONS[ev.reason]) {
            failed = true; // 答えが途中かもしれないので、「答えました」にしない
            showError(STOP_REASONS[ev.reason]);
          }
          break;
        case 'error':
          failed = true;
          showError(ev.message);
          break;
      }
    }
  } catch (e) {
    failed = true;
    showError((e as Error).message);
  } finally {
    for (const line of pending.values()) line.textContent = '→ 結果は届きませんでした';
    clearInterval(timer);
    setStatus(failed ? `止まりました（${seconds()} 秒）` : `答えました（${seconds()} 秒）`, failed ? 'failed' : 'ready');
  }
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const q = question.value.trim();
  if (!q || run.disabled) return;
  run.disabled = true;
  void ask(q).finally(() => {
    run.disabled = false;
  });
});
