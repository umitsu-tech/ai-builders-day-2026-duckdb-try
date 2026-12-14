// エージェントの答え（Markdown）を、画面に出す要素にする。Issue #11。
// モデルの出力は信用しないので、innerHTML は使わない。要素を createElement で組み、文字は textContent で入れる
// （HTML のタグが混じっていても、文字として出るだけになる）。
// 扱うのは、答えに出てくる書き方だけ: 箇条書き（- * ・）、番号付き（1.）、見出し（#）、コードのかたまり（```）、
// 太字（**）、コード（`）。表などそれ以外は、書いたままの文字で出す。

const BULLET = /^\s*(?:[-*+]\s+|・\s*)(.*)$/;
const NUMBERED = /^\s*\d+[.)]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*)$/;
const RULE = /^\s*([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s*```/;
const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/;

/** 1 行の中の太字とコードを要素にする。閉じていない記号（届いている途中）は、そのまま文字で出す */
function inline(text: string): Node[] {
  return text
    .split(INLINE)
    .filter(Boolean)
    .map((part) => {
      if (part.length > 4 && part.startsWith('**') && part.endsWith('**')) {
        const strong = document.createElement('strong');
        strong.textContent = part.slice(2, -2);
        return strong;
      }
      if (part.length > 2 && part.startsWith('`') && part.endsWith('`')) {
        const code = document.createElement('code');
        code.textContent = part.slice(1, -1);
        return code;
      }
      return document.createTextNode(part);
    });
}

function element(tag: string, children: Node[]): HTMLElement {
  const el = document.createElement(tag);
  el.append(...children);
  return el;
}

/** Markdown の文字を、要素の並びにする。届いている途中の文字を何度渡してもよい（毎回まるごと組み直す） */
export function renderMarkdown(text: string): Node[] {
  const out: Node[] = [];
  let list: HTMLElement | undefined; // 続いている箇条書き
  let para: HTMLElement | undefined; // 続いている段落（改行は <br> にする）
  let code: string[] | undefined; // ``` の中の行

  const close = () => {
    list = undefined;
    para = undefined;
  };

  for (const line of text.split('\n')) {
    if (code) {
      if (FENCE.test(line)) {
        out.push(element('pre', [element('code', [document.createTextNode(code.join('\n'))])]));
        code = undefined;
      } else {
        code.push(line);
      }
      continue;
    }
    if (FENCE.test(line)) {
      close();
      code = [];
      continue;
    }
    if (!line.trim()) {
      close();
      continue;
    }
    if (RULE.test(line)) {
      close();
      out.push(document.createElement('hr'));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      close();
      out.push(element('p', [element('strong', inline(heading[1]))]));
      continue;
    }
    const bullet = BULLET.exec(line);
    const numbered = bullet ? null : NUMBERED.exec(line);
    if (bullet || numbered) {
      const tag = bullet ? 'UL' : 'OL';
      if (list?.tagName !== tag) {
        list = document.createElement(tag);
        out.push(list);
      }
      para = undefined;
      list.append(element('li', inline((bullet ?? numbered)![1])));
      continue;
    }
    list = undefined;
    if (para) {
      para.append(document.createElement('br'), ...inline(line));
    } else {
      para = element('p', inline(line));
      out.push(para);
    }
  }
  // 閉じていない ``` は、届いている途中なので、そこまでをコードとして出す
  if (code) out.push(element('pre', [element('code', [document.createTextNode(code.join('\n'))])]));
  return out;
}
