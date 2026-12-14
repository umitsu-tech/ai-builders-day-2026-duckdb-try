/**
 * ログ調査のエージェント（AgentCore Harness）の中継。Issue #6。
 *
 * サイトの /agent/ のページ → CloudFront（Basic 認証・OAC）→ この Lambda（Function URL）→ InvokeHarness。
 * ブラウザから Harness を直接呼ばず、ここで問いだけを受け取る。モデルや道具の上書き（InvokeHarness で
 * できる）を、ページの側から渡せないようにするため。
 *
 * 問いは POST の本文（{"q": "..."}）で受け取る。同じページからの POST かどうかは、CloudFront Functions が見る。
 * Harness のイベントを、1 行に 1 つの JSON（NDJSON）にして、出たそばから流す（Lambda の応答のストリーミング）。
 *   {"type":"tool","id":"...","sql":"..."}            エージェントが query_logs を呼んだ（id は呼び出しごとの ID）
 *   {"type":"result","id":"...","rows":3,"ms":123}    その結果（error のときは "error"）
 *   {"type":"text","text":"..."}                      答えの文字（Markdown。少しずつ届く）
 *   {"type":"usage","input":1234,"output":567,"cacheRead":1000,"cacheWrite":200}
 *                                                     トークンの数。input はキャッシュに読んだ分・書いた分を含む
 *   {"type":"done","reason":"end_turn"} / {"type":"error","message":"..."}
 */
import { randomUUID } from 'node:crypto';
import type { Writable } from 'node:stream';
import { BedrockAgentCoreClient, InvokeHarnessCommand } from '@aws-sdk/client-bedrock-agentcore';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

// Lambda の Node.js のランタイムが用意する、応答をストリーミングするための関数
declare const awslambda: {
  streamifyResponse(
    handler: (event: FunctionUrlEvent, responseStream: Writable) => Promise<void>,
  ): (event: FunctionUrlEvent, responseStream: Writable) => Promise<void>;
  HttpResponseStream: {
    from(stream: Writable, metadata: { statusCode: number; headers: Record<string, string> }): Writable;
  };
};

interface FunctionUrlEvent {
  requestContext?: { http?: { method?: string } };
  body?: string;
  isBase64Encoded?: boolean;
}

const MAX_QUESTION = 500;
const PING_MS = 10_000; // CloudFront は 60 秒なにも届かないと切るので、モデルが考えているあいだも空の行を流す
const ARN_TTL_MS = 60_000;

const agentcore = new BedrockAgentCoreClient({});
const ssm = new SSMClient({});
let cachedArn: { value: string; at: number } | undefined;

/**
 * Harness の ARN は、ログ調査のスタックが SSM に書く。温かいあいだは 1 分だけ使い回す。
 * ログ調査のスタックだけを作り直すと ARN が変わるので、古い値を持ち続けないようにする
 */
async function getHarnessArn(fresh = false): Promise<string> {
  if (fresh || !cachedArn || Date.now() - cachedArn.at > ARN_TTL_MS) {
    const res = await ssm.send(new GetParameterCommand({ Name: process.env.HARNESS_ARN_PARAMETER }));
    const value = res.Parameter?.Value;
    if (!value) throw new Error('Harness の ARN がありません');
    cachedArn = { value, at: Date.now() };
  }
  return cachedArn.value;
}

/** Harness を呼ぶ。見つからないと言われたら、SSM を読み直して 1 回だけやり直す */
async function invokeHarness(question: string) {
  const command = (harnessArn: string) =>
    new InvokeHarnessCommand({
      harnessArn,
      runtimeSessionId: randomUUID(), // 1 問ごとに新しいセッション（前の問いは覚えない）
      messages: [{ role: 'user', content: [{ text: question }] }],
    });
  try {
    return await agentcore.send(command(await getHarnessArn()));
  } catch (e) {
    if ((e as Error).name !== 'ResourceNotFoundException') throw e;
    return await agentcore.send(command(await getHarnessArn(true)));
  }
}

/** POST の本文（{"q": "..."}）から問いを取り出す */
function readQuestion(event: FunctionUrlEvent): string {
  if (event.requestContext?.http?.method !== 'POST') return '';
  const raw = event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64').toString('utf8') : (event.body ?? '');
  try {
    const q = (JSON.parse(raw) as { q?: unknown }).q;
    return typeof q === 'string' ? q.trim() : '';
  } catch {
    return '';
  }
}

/** query_logs の結果（Lambda が返した JSON）から、行数と時間かエラーを取り出す */
function summarizeResult(text: string): { rows?: number; ms?: number; error?: string } {
  try {
    const body = JSON.parse(text) as { row_count?: number; elapsed_ms?: number; error?: string };
    if (body.error) return { error: String(body.error).slice(0, 300) };
    if (typeof body.row_count === 'number') return { rows: body.row_count, ms: body.elapsed_ms };
  } catch {
    // JSON でないときは、そのまま短く出す
  }
  return { error: text.slice(0, 300) };
}

export const handler = awslambda.streamifyResponse(async (event, responseStream) => {
  const out = awslambda.HttpResponseStream.from(responseStream, {
    statusCode: 200,
    headers: { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' },
  });
  const send = (message: Record<string, unknown>) => out.write(`${JSON.stringify(message)}\n`);
  const ping = setInterval(() => send({ type: 'ping' }), PING_MS);
  try {
    const question = readQuestion(event);
    if (!question || question.length > MAX_QUESTION) {
      send({ type: 'error', message: `問いを 1〜${MAX_QUESTION} 文字で入れてください` });
      return;
    }
    const res = await invokeHarness(question);

    // 道具の呼び出しと結果は、いくつかのイベントに分かれて届く。ブロックの番号ごとに集めて、終わったら 1 つにして流す。
    // 呼び出しと結果は、呼び出しの ID（toolUseId）でページが対応させる（同じターンで何本も呼ぶことがあるため）
    const toolInputs = new Map<number, { id?: string; input: string }>();
    const toolResults = new Map<number, { id?: string; text: string }>();
    // Harness の usage の inputTokens には、プロンプトのキャッシュに読んだ分・書いた分が入らない。
    // モデルに渡した入力の全体を出すため、3 つを足す（内訳も送る）
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    let reason = '';
    // 答えの文字は、モデルを呼ぶたび（「調べます」→ 道具 → 答え）に別のかたまりで届く。そのままつなぐと、
    // 前の文の後ろに箇条書きの「- 」が続いて Markdown として読めないので、かたまりの間に空行を入れる
    let inText = false;
    let breakBeforeText = false;
    for await (const ev of res.stream ?? []) {
      if (ev.contentBlockStart) {
        const { contentBlockIndex: i = -1, start } = ev.contentBlockStart;
        if (start?.toolUse) toolInputs.set(i, { id: start.toolUse.toolUseId, input: '' });
        if (start?.toolResult) toolResults.set(i, { id: start.toolResult.toolUseId, text: '' });
      } else if (ev.contentBlockDelta) {
        const { contentBlockIndex: i = -1, delta } = ev.contentBlockDelta;
        if (delta?.text) {
          send({ type: 'text', text: breakBeforeText ? `\n\n${delta.text}` : delta.text });
          inText = true;
          breakBeforeText = false;
        }
        const use = toolInputs.get(i);
        if (delta?.toolUse && use) use.input += delta.toolUse.input ?? '';
        const result = toolResults.get(i);
        if (delta?.toolResult && result) {
          for (const part of delta.toolResult) {
            result.text += part.text ?? (part.json !== undefined ? JSON.stringify(part.json) : '');
          }
        }
      } else if (ev.contentBlockStop) {
        const i = ev.contentBlockStop.contentBlockIndex ?? -1;
        if (inText) {
          inText = false;
          breakBeforeText = true;
        }
        const use = toolInputs.get(i);
        if (use) {
          let sql = use.input;
          try {
            sql = (JSON.parse(sql) as { sql?: string }).sql ?? sql;
          } catch {
            // 入力が JSON でないときは、そのまま出す
          }
          send({ type: 'tool', id: use.id, sql });
          toolInputs.delete(i);
        }
        const result = toolResults.get(i);
        if (result) {
          send({ type: 'result', id: result.id, ...summarizeResult(result.text) });
          toolResults.delete(i);
        }
      } else if (ev.messageStop) {
        reason = ev.messageStop.stopReason ?? reason;
      } else if (ev.metadata?.usage) {
        const u = ev.metadata.usage;
        usage.cacheRead += u.cacheReadInputTokens ?? 0;
        usage.cacheWrite += u.cacheWriteInputTokens ?? 0;
        usage.input += (u.inputTokens ?? 0) + (u.cacheReadInputTokens ?? 0) + (u.cacheWriteInputTokens ?? 0);
        usage.output += u.outputTokens ?? 0;
      } else if (ev.runtimeClientError || ev.internalServerException || ev.validationException) {
        const err = ev.runtimeClientError ?? ev.internalServerException ?? ev.validationException;
        send({ type: 'error', message: String(err?.message ?? 'エージェントでエラーが起きました').slice(0, 500) });
      }
    }
    if (usage.input || usage.output) send({ type: 'usage', ...usage });
    send({ type: 'done', reason });
  } catch (e) {
    console.error(e);
    send({ type: 'error', message: String((e as Error).message ?? e).slice(0, 500) });
  } finally {
    clearInterval(ping);
    out.end();
  }
});
