# ai-builders-day-2026-duckdb-try

AI Builders Day 2026（2026-12-19、JAWS-UG）の LT「まだ間に合う！AI Builders Day から始める DuckDB 入門」で、会場の参加者がスマホや PC のブラウザから DuckDB を試すお試しのページです。

- ブラウザの中で DuckDB（DuckDB Wasm）が動き、Parquet に SQL を投げます。画面は DuckDB の CLI 風です
- 用意したクエリはボタンで流せます。書き換えるのは数字だけです。PC では自由に SQL を書けます
- ページはすぐ表示し、エンジン（約 5.8MB）は裏で読み込みます。準備ができるまでと、読み込めなかったときは、ボタンのクエリを軽量モード（AWS Lambda の DuckDB）で流します
- 準備のあいだ（スマホの Fast 4G で約 9 秒）は、上に準備の進み具合を出します。端末の画面の先頭には「これから触るデータ」の見出しだけを出し、押すと概要（何のデータか、AIS とは何か、行数と大きさ）が開きます。スマホやスライドの iframe で、ボタンと結果を上に出すためです（Issue #13）。列の意味は、その中の「列の意味を見る」を開くと出ます
- 大きい Parquet では、そのクエリで「何 MB のうち何 MB を読んだか」を出します（Parquet は列ごと・行のまとまりごとに分かれているので、DuckDB は HTTP の Range で必要な部分だけを読みます）

当日のページはイベントの日の夜に片付けます。そのあとは、このリポジトリを手元で動かすと同じものを試せます。

## 手元で動かす

必要なもの: Node.js 22 以上、[uv](https://docs.astral.sh/uv/)（Python を使うスクリプト用）

```sh
npm ci

# データを作る（NOAA の AIS の 1 日分。取得に 20 分ほど）
uv run scripts/fetch_ais.py

# 軽量モードの API（別のターミナルで）
npm run api

# ビルドして、本番に近い形で配る → http://localhost:4173/
npm run build
npm run preview
```

開発中は `npm run dev`（Vite の開発サーバー、http://localhost:5173/）でも動きます。

### 同じ Parquet を DuckDB の CLI で読む

```sh
curl https://install.duckdb.org | sh
~/.duckdb/cli/latest/duckdb -c "FROM 'public/data/ais.parquet' LIMIT 5"
```

## 仕組み

```
ブラウザ ──https──> CloudFront ─┬─ /         → S3（ページ・エンジン・Parquet。非公開、OAC）
                                └─ /api/*    → Lambda の関数 URL（IAM 認証、OAC）
                                                └ DuckDB（Python）で用意したクエリだけを流す
```

| 場所 | 中身 |
| --- | --- |
| `web/src/main.ts` | 画面の動き。エンジンの読み込み、軽量モードへの振り分け、表の出力 |
| `web/src/engine.ts` | DuckDB Wasm。エンジンと Parquet の拡張を自分のサイトから読み、読んだ量を数える |
| `web/src/lambda.ts` | 軽量モードの呼び出し（`/api/query?id=...&n=...`） |
| `web/src/table.ts` | DuckDB の CLI と同じ罫線の表 |
| `shared/queries.json` | 用意したクエリ。ページと Lambda の両方が読む |
| `lambda/handler.py` | 軽量モードの Lambda |
| `scripts/engine.mjs` | エンジンの準備（`copy`）と、wasm の br 圧縮（`brotli`） |
| `scripts/serve.mjs` | 手元の配信（wasm を br で返し、Range に答える） |
| `infra/` | AWS CDK |

### 同じ Parquet をほかの DuckDB から読む

ページ（DuckDB Wasm）と軽量モード（Lambda）のほかにも、同じ Parquet に同じ SQL を投げられます。当日はやらない入り口（点線）が、どこまで確かめてあるかは図の下の注記に書いています。元の図は `docs/architecture.drawio`（draw.io）です。

![同じ Parquet を、いろいろな DuckDB で読む](docs/architecture.png)

### エンジンを自分で配る

- `@duckdb/duckdb-wasm@1.32.0`（中身は DuckDB v1.4.3）の eh のバンドル（`duckdb-eh.wasm` と worker）だけを、`/duckdb/1.32.0/` に置きます。jsDelivr などの CDN には頼りません
- DuckDB Wasm は Parquet を読む機能を拡張として、初めて使うときに `extensions.duckdb.org` から取りにいきます。同じファイル（署名つき）を `/duckdb/extensions/v1.4.3/wasm_eh/` に置き、`SET custom_extension_repository` でそこを指します
- CloudFront の自動圧縮は 10,000,000 B までのファイルだけです。wasm は前もって br で圧縮し（34,242,586 B → 5,065,391 B）、S3 に `Content-Encoding: br`・`Content-Type: application/wasm` で置きます

初回に落ちてくる量（テキストは br で圧縮した場合の見積もり）:

| もの | 大きさ |
| --- | ---: |
| ページが表示されるまで（HTML・CSS・最初の JS・フォント） | 約 22 KB |
| エンジンの JS（ページの側） | 約 43 KB |
| エンジンの worker | 約 176 KB |
| エンジンの wasm（br） | 5,065,391 B |
| Parquet の拡張の wasm（br） | 498,915 B |
| 合計（データを読む前） | 約 5.8 MB |

### 読んだ量の出し方

DuckDB Wasm は worker の中で、同期の XMLHttpRequest と Range で Parquet を読みます。worker の先頭に XMLHttpRequest を包むコードを足し、受け取ったバイト数を BroadcastChannel でページに知らせて、クエリごとに合計しています。一度読んだ部分は DuckDB が使い回すので、2 回目以降は「新しい通信なし」になることがあります。

DuckDB Wasm（1.32.0）は、ファイルを続けて読むと、1 回に読む大きさを 16KB → 64KB → 256KB → 1MB → 4MB と伸ばしていきます（手元の配信で Range のヘッダーを記録して確認）。この伸びはクエリをまたいで続くので、列の多いクエリを何回か流すと、最後は残りのファイルを 1 回で読み切ります。そのため「読んだ量」は、クエリの中身だけでなく、それまでに流したクエリにもよります。`prefetch_all_parquet_files` や `useDirectIO` では変わりませんでした。

### 軽量モードの守り

- 受け取るのはクエリの ID（`id`）と数字（`n`）だけです。自由な SQL は受け取りません
- `n` は整数で、クエリごとに決めた範囲（`shared/queries.json` の `param.min`〜`param.max`）に入るものだけを通します。数字を取らないクエリに `n` が付いていたら断ります
- 念のため、DuckDB の側でも `enable_external_access = false`・`allowed_directories`（Parquet の場所だけ）・`lock_configuration = true` にしています
- 予約の同時実行は 5（`-c reservedConcurrency=...` で変えられる）、タイムアウトは 10 秒です。超えた分は 429 になり、ページはエンジンの準備ができるのを待ちます
- 同じ `id` と `n` の結果は CloudFront で 5 分使い回します。`id` と `n` の組み合わせは数百通りしかないので、ほとんどがキャッシュから返ります

## データ

配るデータは、ログインや API キーなしで公式の配布元から取れて、再配布してよいライセンスが明記されたものだけにします。

### ais.parquet（米国の沿岸の船の位置、2025-06-30 の 1 日分）

re:Invent 2026 の AI のキーノートで、DuckDB の 30 億行のデモに使われたのと同じ、NOAA の AIS（船が無線で送る位置の情報）です。そのうち 1 日分（約 919 万行・約 2.4 万隻）を配ります。

- 出典: Office for Coastal Management, 2026: Nationwide Automatic Identification System 2025 [InPort metadata record], https://www.fisheries.noaa.gov/inport/item/77594 （[MarineCadastre.gov](https://hub.marinecadastre.gov/)）
- 取得元: `https://noaaocm.blob.core.windows.net/ais/csv2/csv2025/ais-2025-06-30.csv.zst`（ログインなし、約 271MB）
- 作り方: `uv run scripts/fetch_ais.py [--date 2025-06-30]`（取得に 20 分ほど、変換に 30 秒ほど）
- ライセンス
  - 米国政府の著作物で、元の資料は著作権の対象ではありません（17 U.S.C. 105）
  - NOAA の [AIS の FAQ](https://coast.noaa.gov/data/marinecadastre/ais/faq.pdf) は、加工したものを他のサイトで公開してよい、そのときは出典を書く、としています。料金は取りません
- **このデータは NOAA の公式データではなく、次のように加工したものです**
  - 船の持ち主につながる識別子（MMSI・IMO・コールサイン）は持ちません
  - 国旗（`flag`）は、MMSI の先頭 3 桁（MID）を [ITU の割り当て表](https://www.itu.int/gladapp/Allocation/MIDs)に当てて作ります
  - 船ごとに数えるための `vessel_id` は、保存しない乱数を混ぜて振ります。MMSI には戻せず、作り直すたびに変わります
  - 緯度経度は 0.01°（約 1km）に丸めます。時刻は分単位に切り捨てます
  - 船種のコードは `vessel_kind`（`passenger`・`cargo`・`pleasure` など）にまとめます
  - 列は `ts`（UTC、分単位）、`hour`、`flag`、`vessel_id`、`vessel_name`、`vessel_kind`、`length`（m）、`sog`（ノット）、`lat`、`lon` だけです
- 船の名前は、船が無線で放送しているもので、NOAA もそのまま公開しています。ページに用意したクエリは、集計だけを見せます（個々の船の軌跡は出しません）
- 速さ（`sog`）は船が自分で送る値で、99 ノットのような誤差らしい値も混じっています。「速い船」のクエリには、そのことを SQL のコメントで書いています
- NOAA は品質を保証していません（as is）。航海には使えません
- できあがりは約 14.5MB（919 万行）です。並び順は `flag` → `vessel_id` → `ts`、行グループは 200 万行（5 個）です
  - 船の名前や国旗が長く同じ値で続くので、これらの列は 1 列 0.3MB ほどに縮みます。名前で数えるクエリは 0.3MB ほど、日本の船は 16KB ほどしか読みません
  - 時刻を秒まで残すと、時刻の列だけで約 21MB になりました。分単位にすると約 6MB です
  - 行グループを 10 万行にして試しましたが、DuckDB Wasm の先読み（上の「読んだ量の出し方」）のせいで、読む量はあまり減らず、リクエストの数だけが増えました（スマホ相当の Slow 4G で、名前の TOP10 が 75 秒かかった）

## AI が書いたクエリ

ページの「AI が書いたクエリ」の 3 つの SQL は、AI エージェントに日本語の質問を渡して書かせたものです。返ってきた SQL を手で直さずに置いています。当日のページでは AI を呼びません。

- 作ったエージェント: Claude Code のサブエージェント（モデルは Claude Opus 5.5）。2026-12-06
- 渡したもの: 質問の文、Parquet のパス、DuckDB の CLI の場所と、技術的な決まり（ファイルはファイル名だけで書く、DuckDB 1.4 と 2.0 の両方で動く、結果は 30 行以内）だけです。列の意味は、エージェントが CLI で中身を調べて決めました
- エージェントが説明した数え方:
  1. 「船がいちばん多く動いていたのは、UTC の何時台？」: その時間台に速さ 1 ノット以上の報告が 1 回でもあった船を「動いていた」とし、重複なしで数えています。停泊中でも GPS の揺れで 1 ノット未満の速さが出るので、それを除くしきい値です
  2. 「船の種類ごとに、走っているときの平均の速さを教えて」: 速さ 1 ノット以上の報告を「走っている」とし、船種ごとに報告の速さを平均しています（船ごとではなく報告ごとの平均）。km/h も並べています
  3. 「名前に CLAUDE や GEMINI が入る船はある？」: 名前のどこかに CLAUDE か GEMINI を含む船を、大文字・小文字を区別せずに探し、`vessel_id` ごとに 1 行にしています

## AWS に置く

前提: `ap-northeast-1` と `us-east-1` の両方で `cdk bootstrap` が済んでいること、uv が入っていること（Lambda の中身を Docker なしで組み立てます）。

```sh
npm run build
npx cdk diff --all -c domainName=<サブドメイン>
npx cdk deploy --all -c domainName=<サブドメイン>
```

- `domainName` を渡すと、`us-east-1` に ACM の証明書を作り、CloudFront に付けます。渡さなければ `*.cloudfront.net` のドメインで動きます
- DNS は Cloudflare にあるので、次の 2 つを手で足します
  1. 証明書の確認用の CNAME。`DuckdbTryCertificate` のデプロイ中に CloudFormation のイベント（または ACM のコンソール）に出ます。足すまでデプロイは待ちになります
  2. サブドメインの CNAME。向け先は出力の `DistributionDomainName` です。Cloudflare のプロキシはオフ（DNS only）にします
- リソース: S3（非公開、パブリックアクセスはすべてブロック、消すときに中身ごと消える）、CloudFront（OAC、HTTP/3、日本を含む PriceClass_200）、ACM の証明書、Lambda（Python 3.13、arm64、1024MB）と関数 URL（IAM 認証、OAC）
- ページは LT のスライドに iframe で埋め込んで使うので、`X-Frame-Options` と CSP の `frame-ancestors` は付けていません（HSTS・`X-Content-Type-Options`・`Referrer-Policy` は付けます）

### 費用の見積もり

単価は東京リージョン・日本向けの従量課金（2026-12-06 に AWS の料金ページと Price List API で確認）です。無料枠（CloudFront の毎月 1TB と 1,000 万リクエスト、Lambda の毎月 40 万 GB 秒と 100 万リクエストなど）を使わない場合で数えています。

当日 100 人が開く想定（1 人あたり、エンジン 5.8MB ＋ Parquet を読む分は多くてファイル全体の 14.5MB、リクエスト 100 件ほど、軽量モード 3 回）:

| サービス | 数え方 | 費用 |
| --- | --- | ---: |
| CloudFront の転送 | 2.1GB × $0.114/GB | 約 $0.24 |
| CloudFront のリクエスト | 1 万件 × $0.0120/1 万件 | 約 $0.01 |
| Lambda | 300 回 × 1 秒 × 1GB × $0.0000133334/GB 秒（ほとんどは CloudFront のキャッシュから返るので、実際はもっと少ない） | 約 $0.004 |
| S3 | 保存 0.1GB ほど・CloudFront からの GET 数千件 | $0.01 未満 |
| ACM・CloudWatch Logs | 公開証明書は無料。ログは 1MB 未満 | ほぼ $0 |
| 合計 | | 約 $0.3（無料枠の中なら $0） |

1,000 人が開いても、転送 21GB で約 $2.4 です。

何もしない日は、S3 の保存（0.1GB × $0.025/GB 月）だけで 1 日あたり $0.0001 ほどです。CloudFront と Lambda は使った分だけで、予約の同時実行（reserved concurrency）にも費用はかかりません。CloudFront の定額プランは使わず、従量課金のままにします。

`cdk deploy` のときに CDK の準備用のバケット（`cdk bootstrap` で作られたもの）にアセット（0.2GB ほど）が上がり、`cdk destroy` のあとも残ります（月 $0.005 ほど）。気になれば `cdk gc` やコンソールから消します。

### 片付ける

```sh
npx cdk destroy --all -c domainName=<サブドメイン>
npx cdk destroy DuckdbTryLogMcp -c only=log-mcp   # ログ調査の MCP を作ったとき
```

S3 のバケットは中身ごと消えます。Cloudflare に足した 2 つの CNAME は手で消します。CDK が作る補助の Lambda（S3 の中身を消す、リージョンをまたいで値を渡す）のロググループが空のまま残ることがあります。費用はかかりませんが、気になればコンソールから消します。

## ログ調査の MCP（AI のデモ）

LT の最後の「自分のエージェントにも DuckDB を組み込む」例です。Strands Agents のエージェントに「5xx が増えたのはいつ、どのパス？ 直前に誰が何を変えた？」と聞くと、DuckDB が ALB のアクセスログ（スペース区切りの gzip）・CloudTrail（gzip の JSON）・担当チームの表（CSV）を、取り込まずに 1 本の SQL でつないで答えます。手元で動かす方法は [examples/log-agent/README.md](examples/log-agent/README.md) にあります。

![ログ調査の MCP](docs/log-mcp-architecture.png)

| 場所 | 中身 |
| --- | --- |
| `sample-logs/` | 本物と同じ形式で作ったサンプルのログ（`uv run scripts/make_sample_logs.py` で同じものを作り直せる） |
| `shared/log_views.sql` | 3 つのビュー（`alb`・`cloudtrail`・`owners`） |
| `shared/log_tool.json` | ツール（`query_logs`）の名前・説明・引数。Gateway と手元の例の両方が使う |
| `log-mcp/` | Lambda（`handler.py`）と、手元の例と共通の中身（`log_query.py`。DuckDB の接続と自由な SQL の守り） |
| `examples/log-agent/agent.py` | エージェント。手元版と AWS 版（`--gateway`）を切り替える |
| `infra/lib/log-mcp-stack.ts` | AWS CDK（S3・Lambda・AgentCore Gateway）。スタック名は `DuckdbTryLogMcp` |

AWS 版は、AgentCore Gateway（受け口は IAM 認証）の Lambda ターゲットに `query_logs` を置きます。Gateway は呼んだ回数だけの課金（1,000 回で $0.005、検索は使わない）で、月の固定費はありません。Lambda と S3（約 3MB）も、デモで使う程度なら 1 円に届きません。費用の大半は、エージェントが使う Bedrock のモデルのトークンです。サイトとは別のスタックなので、作るときも消すときも `-c only=log-mcp` を付けます（`npx cdk destroy DuckdbTryLogMcp -c only=log-mcp`）。サイトだけの `cdk diff` や `cdk destroy` では、ログ調査の Lambda を組み立てません。

### エージェントのページ（/agent/）

同じ道具を使うエージェントを AgentCore Harness に置き、サイトの `/agent/` から使えるようにしています（Issue #6）。問いを入れると、エージェントが流した SQL と答えが、出たそばから表示されます。エージェントが SQL の直前に書いた一言（「まず 5xx の時系列を取得します」など）は、その SQL の見出しに出し、答えの欄には最後の SQL のあとの文だけを残します（Issue #14）。発表者だけが使えるよう、`/agent/` とその API にだけ Basic 認証を掛けています。お試しのページは、今までどおり誰でも開けます。

![エージェントのページ](docs/img/log-agent-page.png)

（画像は手元で撮ったものです。ページが受け取る応答（中継の Lambda が流すイベント）を作り物にし、ページは本物を動かしました。）

```text
ブラウザ（/agent/）→ CloudFront（CloudFront Functions の Basic 認証、OAC）
  → 中継の Lambda（Node.js、応答をストリーミング）→ AgentCore Harness（Claude Sonnet 4.6）
  → AgentCore Gateway → query_logs の Lambda（DuckDB）→ S3 のログ
```

| 場所 | 中身 |
| --- | --- |
| `shared/log_agent.json` | 問い・システムプロンプト・モデル。Harness と手元の例の両方が使う |
| `log-agent-api/handler.ts` | 中継の Lambda。問いだけを受け取って Harness を呼び、途中経過を 1 行に 1 つの JSON で流す |
| `web/agent/`・`web/src/agent.ts` | ページ。答えの Markdown は `web/src/markdown.ts` で要素にする（innerHTML は使わない） |
| `infra/lib/log-mcp-stack.ts` | Harness と実行ロール。Harness の ARN を SSM のパラメーターに書く |
| `infra/lib/site-stack.ts` | 中継の Lambda、Basic 認証（KeyValueStore と CloudFront Functions）、`/agent/` のビヘイビア |

- ブラウザから Harness を直接は呼びません。呼び出しの中身（モデルや道具の上書き）を、ページの側から渡せないようにするためです
- 問いは POST で送り、CloudFront Functions が同じページからのものだけを通します。ログイン済みのブラウザで別のサイトを開いたとき、そのサイトから問い合わせ（モデルの課金）を起こされないようにするためです
- Harness の道具は Gateway の `query_logs` だけです（`allowedTools`）。組み込みの道具（shell など）は使わせません。Memory も使いません
- サイトとログ調査のスタックは、値を直接参照しません。中継の Lambda は Harness の ARN を、動くときに SSM から読みます。そのため、どちらかだけを作り直したり消したりできます

作る順番は、ログ調査のスタック → サイトです。そのあと、Basic 認証の値を KeyValueStore に入れます。値はリポジトリにも CloudFormation のテンプレートにも入れません。入れるまでは、誰も `/agent/` を開けません。

```sh
npx cdk deploy DuckdbTryLogMcp -c only=log-mcp
npm run build && npx cdk deploy --all -c domainName=<サブドメイン>

# Basic 認証の値（ユーザー名とパスワードは自分で決める）
ARN=$(aws cloudformation describe-stacks --region ap-northeast-1 --stack-name DuckdbTrySite \
  --query "Stacks[0].Outputs[?OutputKey=='AgentAuthStoreArn'].OutputValue" --output text)
ETAG=$(aws cloudfront-keyvaluestore describe-key-value-store --kvs-arn "$ARN" --query ETag --output text)
aws cloudfront-keyvaluestore put-key --kvs-arn "$ARN" --key authorization --if-match "$ETAG" \
  --value "Basic $(printf '%s' 'presenter:<パスワード>' | base64 | tr -d '\n')"
```

費用に月の固定費はありません。

- Harness: Harness そのものは無料です。裏の Runtime が、セッションの microVM が動いているあいだ秒単位で課金されます（arm で vCPU 1 時間 $0.1276、メモリ 1GB 1 時間 $0.0169）。待ち（モデルや道具の I/O）のあいだは CPU の分がかからず、メモリの分だけです。アイドルの時間は 1 分にしてあります
- 中継の Lambda と SSM のパラメーター（標準）: デモで使う程度なら 1 円に届きません
- CloudFront Functions: 100 万回で $0.10（月 200 万回までは無料）。KeyValueStore は読んだ回数と API の呼び出しの数だけの課金です
- 費用の大半はモデル（Bedrock）のトークンで、1 問で数円〜十数円です

## ライセンス

- 表の罫線のフォント `public/fonts/jetbrains-mono-box.woff2` は、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) から英数字と罫線の文字だけを取り出したものです（SIL Open Font License 1.1、`public/fonts/OFL.txt`）