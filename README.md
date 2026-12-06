# ai-builders-day-2026-duckdb-try

AI Builders Day 2026（2026-12-19、JAWS-UG）の LT「まだ間に合う！AI Builders Day から始める DuckDB 入門」で、会場の参加者がスマホや PC のブラウザから DuckDB を試すお試しのページです。

- ブラウザの中で DuckDB（DuckDB Wasm）が動き、Parquet に SQL を投げます。画面は DuckDB の CLI 風です
- 用意したクエリはボタンで流せます。書き換えるのは数字だけです。PC では自由に SQL を書けます
- ページはすぐ表示し、エンジン（約 5.8MB）は裏で読み込みます。準備ができるまでと、読み込めなかったときは、ボタンのクエリを軽量モード（AWS Lambda の DuckDB）で流します
- 大きい Parquet では、そのクエリで「何 MB のうち何 MB を読んだか」を出します（Parquet は列ごと・行のまとまりごとに分かれているので、DuckDB は HTTP の Range で必要な部分だけを読みます）

当日のページはイベントの日の夜に片付けます。そのあとは、このリポジトリを手元で動かすと同じものを試せます。

## 手元で動かす

必要なもの: Node.js 22 以上、[uv](https://docs.astral.sh/uv/)（Python を使うスクリプト用）

```sh
npm ci

# データを作る（今は仮のデータ）
uv run scripts/make_dummy_big.py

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
~/.duckdb/cli/latest/duckdb -c "FROM 'public/data/big.parquet' LIMIT 5"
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

### 軽量モードの守り

- 受け取るのはクエリの ID（`id`）と数字（`n`）だけです。自由な SQL は受け取りません
- `n` は整数で、クエリごとに決めた範囲（`shared/queries.json` の `param.min`〜`param.max`）に入るものだけを通します。数字を取らないクエリに `n` が付いていたら断ります
- 念のため、DuckDB の側でも `enable_external_access = false`・`allowed_directories`（Parquet の場所だけ）・`lock_configuration = true` にしています
- 予約の同時実行は 5（`-c reservedConcurrency=...` で変えられる）、タイムアウトは 10 秒です。超えた分は 429 になり、ページはエンジンの準備ができるのを待ちます
- 同じ `id` と `n` の結果は CloudFront で 5 分使い回します。`id` と `n` の組み合わせは数百通りしかないので、ほとんどがキャッシュから返ります

## データ

配るデータは、ログインや API キーなしで公式の配布元から取れて、再配布してよいライセンスが明記されたものだけにします。

まだ決めていません。今は `scripts/make_dummy_big.py` が乱数で作った仮のデータ（300 万行）を置いています。

## AI が書いたクエリ

データを決めたあとに、ページに「AI が書いたクエリ」を置きます。AI エージェントに日本語の質問だけを渡して SQL を書かせ、返ってきた SQL を手で直さずに置きます。当日のページでは AI を呼びません。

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

当日 100 人が開く想定（1 人あたり、エンジン 5.8MB ＋ Parquet を読む分 10MB ほど、リクエスト 200 件ほど、軽量モード 3 回）:

| サービス | 数え方 | 費用 |
| --- | --- | ---: |
| CloudFront の転送 | 1.6GB × $0.114/GB | 約 $0.18 |
| CloudFront のリクエスト | 2 万件 × $0.0120/1 万件 | 約 $0.02 |
| Lambda | 300 回 × 1 秒 × 1GB × $0.0000133334/GB 秒（ほとんどは CloudFront のキャッシュから返るので、実際はもっと少ない） | 約 $0.004 |
| S3 | 保存 0.1GB ほど・CloudFront からの GET 数千件 | $0.01 未満 |
| ACM・CloudWatch Logs | 公開証明書は無料。ログは 1MB 未満 | ほぼ $0 |
| 合計 | | 約 $0.2（無料枠の中なら $0） |

1,000 人が開いても、転送 16GB で約 $2 です。

何もしない日は、S3 の保存（0.1GB × $0.025/GB 月）だけで 1 日あたり $0.0001 ほどです。CloudFront と Lambda は使った分だけで、予約の同時実行（reserved concurrency）にも費用はかかりません。CloudFront の定額プランは使わず、従量課金のままにします。

`cdk deploy` のときに CDK の準備用のバケット（`cdk bootstrap` で作られたもの）にアセット（0.2GB ほど）が上がり、`cdk destroy` のあとも残ります（月 $0.005 ほど）。気になれば `cdk gc` やコンソールから消します。

### 片付ける

```sh
npx cdk destroy --all -c domainName=<サブドメイン>
```

S3 のバケットは中身ごと消えます。Cloudflare に足した 2 つの CNAME は手で消します。CDK が作る補助の Lambda（S3 の中身を消す、リージョンをまたいで値を渡す）のロググループが空のまま残ることがあります。費用はかかりませんが、気になればコンソールから消します。

## ライセンス

- 表の罫線のフォント `public/fonts/jetbrains-mono-box.woff2` は、[JetBrains Mono](https://github.com/JetBrains/JetBrainsMono) から英数字と罫線の文字だけを取り出したものです（SIL Open Font License 1.1、`public/fonts/OFL.txt`）