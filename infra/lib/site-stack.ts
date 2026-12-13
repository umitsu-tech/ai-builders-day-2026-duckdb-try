import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as lambdaNodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';
import { HARNESS_ARN_PARAMETER, HARNESS_NAME } from './names';

const ROOT = resolve(import.meta.dirname, '../..');
const DIST = join(ROOT, 'dist');
const DIST_BR = join(ROOT, 'dist-br');

/**
 * /agent/ のページと API の前で動く CloudFront Functions（閲覧者のリクエストのとき）。
 * Basic 認証の正しい値（「Basic <user:password の base64>」）は KeyValueStore に、deploy のあとで手で入れる。
 * 値が入っていないあいだは、誰も入れない。
 * API（/agent/api/*）は、同じページからの POST だけを通す。ログイン済みのブラウザで別のサイトを開いたとき、
 * そのサイトから問い合わせ（モデルの課金）を起こされないようにするため。
 */
function agentGuardCode(keyValueStoreId: string): string {
  return `import cf from 'cloudfront';
const kvs = cf.kvs('${keyValueStoreId}');

async function handler(event) {
  const request = event.request;
  let expected = '';
  try {
    expected = await kvs.get('authorization');
  } catch (e) {
    expected = '';
  }
  const given = request.headers.authorization ? request.headers.authorization.value : '';
  if (!expected || given !== expected) {
    return {
      statusCode: 401,
      statusDescription: 'Unauthorized',
      headers: {
        'www-authenticate': { value: 'Basic realm="log-agent", charset="UTF-8"' },
        'cache-control': { value: 'no-store' },
      },
    };
  }
  if (request.uri.startsWith('/agent/api/')) {
    const header = (name) => (request.headers[name] ? request.headers[name].value : '');
    // Sec-Fetch-Site が無い古いブラウザでも、POST には Origin が付く
    const site = header('sec-fetch-site') || 'same-origin';
    if (request.method !== 'POST') return { statusCode: 405, statusDescription: 'Method Not Allowed' };
    if (header('origin') !== 'https://' + header('host') || site !== 'same-origin') {
      return { statusCode: 403, statusDescription: 'Forbidden' };
    }
    return request;
  }
  if (request.uri === '/agent') {
    return { statusCode: 301, statusDescription: 'Moved Permanently', headers: { location: { value: '/agent/' } } };
  }
  if (request.uri.endsWith('/')) request.uri += 'index.html';
  return request;
}
`;
}

export interface SiteStackProps extends cdk.StackProps {
  domainName?: string;
  certificate?: acm.ICertificate;
  /** 軽量モードの Lambda の予約の同時実行数。0 なら付けない */
  reservedConcurrency: number;
}

/**
 * 軽量モードの Lambda の中身を、Docker を使わずに uv で組み立てる。
 * Lambda（arm64・Python 3.13）向けの duckdb の wheel を入れ、handler.py・queries.json・Parquet を置く。
 */
class UvBundling implements cdk.ILocalBundling {
  tryBundle(outputDir: string): boolean {
    execFileSync(
      'uv',
      [
        'pip',
        'install',
        '--quiet',
        '--target',
        outputDir,
        '--python-platform',
        'aarch64-manylinux_2_28',
        '--python-version',
        '3.13',
        '--only-binary',
        ':all:',
        '-r',
        join(ROOT, 'lambda/requirements.txt'),
      ],
      { stdio: 'inherit' },
    );
    copyFileSync(join(ROOT, 'lambda/handler.py'), join(outputDir, 'handler.py'));
    copyFileSync(join(ROOT, 'shared/queries.json'), join(outputDir, 'queries.json'));
    mkdirSync(join(outputDir, 'data'), { recursive: true });
    const catalog = JSON.parse(readFileSync(join(ROOT, 'shared/queries.json'), 'utf8')) as {
      datasets: { file: string }[];
    };
    for (const { file } of catalog.datasets) {
      const source = join(ROOT, 'public/data', file);
      if (!existsSync(source)) throw new Error(`${source} がありません（README の「データを作る」を先に）`);
      copyFileSync(source, join(outputDir, 'data', file));
    }
    return true;
  }
}

export class SiteStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props: SiteStackProps) {
    super(scope, id, props);
    if (!existsSync(join(DIST, 'index.html')) || !existsSync(DIST_BR)) {
      throw new Error('dist/ と dist-br/ がありません。先に npm run build を流してください');
    }

    // ---- ページとデータを置く S3（非公開。CloudFront からだけ読める） ----
    const bucket = new s3.Bucket(this, 'Bucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      // 当日の夜に cdk destroy で中身ごと消す
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // ---- 軽量モードの Lambda（用意したクエリだけを DuckDB で流す） ----
    const fn = new lambda.Function(this, 'QueryFunction', {
      description: 'DuckDB try page: runs prepared queries only (id and a number)',
      runtime: lambda.Runtime.PYTHON_3_13,
      architecture: lambda.Architecture.ARM_64,
      handler: 'handler.handler',
      code: lambda.Code.fromAsset(join(ROOT, 'lambda'), {
        // Parquet や queries.json は lambda/ の外にあるので、組み立てた結果の中身でハッシュを取る
        assetHashType: cdk.AssetHashType.OUTPUT,
        bundling: {
          image: lambda.Runtime.PYTHON_3_13.bundlingImage, // uv が使えるので使われない
          local: new UvBundling(),
        },
      }),
      memorySize: 1024,
      timeout: cdk.Duration.seconds(10),
      // 同時に動く数の上限。超えた分は 429 になり、ページの側でエンジンの準備を待つ
      reservedConcurrentExecutions: props.reservedConcurrency > 0 ? props.reservedConcurrency : undefined,
      logGroup: new logs.LogGroup(this, 'QueryFunctionLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });
    // 関数 URL は IAM 認証にして、CloudFront（OAC で署名）からだけ呼べるようにする
    const fnUrl = fn.addFunctionUrl({ authType: lambda.FunctionUrlAuthType.AWS_IAM });

    // 同じクエリと数字の結果は CloudFront で 5 分使い回して、Lambda の呼び出しを減らす
    const apiCachePolicy = new cloudfront.CachePolicy(this, 'ApiCachePolicy', {
      comment: 'DuckDB try page: cache prepared query results by id and n',
      queryStringBehavior: cloudfront.CacheQueryStringBehavior.allowList('id', 'n'),
      headerBehavior: cloudfront.CacheHeaderBehavior.none(),
      cookieBehavior: cloudfront.CacheCookieBehavior.none(),
      minTtl: cdk.Duration.seconds(0),
      defaultTtl: cdk.Duration.minutes(5),
      maxTtl: cdk.Duration.minutes(10),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    // ページはスライドに iframe で埋め込んで使うので、X-Frame-Options や CSP の frame-ancestors は付けない。
    // それ以外は SECURITY_HEADERS（CloudFront の管理ポリシー）と同じ考え方で付ける
    const pageHeaders = new cloudfront.ResponseHeadersPolicy(this, 'PageHeaders', {
      comment: 'DuckDB try page: security headers that still allow embedding in slides',
      securityHeadersBehavior: {
        contentTypeOptions: { override: true },
        referrerPolicy: {
          referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
        strictTransportSecurity: {
          accessControlMaxAge: cdk.Duration.days(365),
          includeSubdomains: false,
          override: true,
        },
      },
    });

    // ---- ログ調査のエージェントのページ（/agent/）。Issue #6 ----
    // 発表者だけが使う。/agent/ とその API の前で Basic 認証を掛ける（お試しのページは今までどおり誰でも開ける）
    const agentAuth = new cloudfront.KeyValueStore(this, 'AgentAuth', {
      comment: 'Basic auth value for the log agent page (set by hand after deploy)',
    });
    const agentGuard = new cloudfront.Function(this, 'AgentGuard', {
      comment: 'Basic auth for the log agent page and its API',
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      keyValueStore: agentAuth,
      code: cloudfront.FunctionCode.fromInline(agentGuardCode(agentAuth.keyValueStoreId)),
    });
    // 中継の Lambda（Node.js）。問いを受け取って Harness を呼び、途中経過を出たそばから流す
    const agentFn = new lambdaNodejs.NodejsFunction(this, 'AgentFunction', {
      description: 'DuckDB log agent: relays a question to the AgentCore Harness and streams the events',
      entry: join(ROOT, 'log-agent-api/handler.ts'),
      runtime: lambda.Runtime.NODEJS_24_X,
      architecture: lambda.Architecture.ARM_64,
      memorySize: 256,
      timeout: cdk.Duration.minutes(3), // Harness の上限（120 秒）より少し長く
      environment: { HARNESS_ARN_PARAMETER },
      // InvokeHarness は新しい API なので、SDK もパッケージに入れる。既定では @aws-sdk/* をランタイムの SDK に任せて入れない
      bundling: { minify: true, externalModules: [] },
      logGroup: new logs.LogGroup(this, 'AgentFunctionLogs', {
        retention: logs.RetentionDays.ONE_WEEK,
        removalPolicy: cdk.RemovalPolicy.DESTROY,
      }),
    });
    // InvokeHarness には InvokeHarness と InvokeAgentRuntime の両方が要り、どちらも Harness の ARN に対して許す
    // （公式ドキュメント harness-security の「Required IAM permissions for callers」）
    agentFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeHarness', 'bedrock-agentcore:InvokeAgentRuntime'],
        resources: [this.formatArn({ service: 'bedrock-agentcore', resource: 'harness', resourceName: '*' })],
      }),
    );
    // InvokeAgentRuntime が裏の Runtime の ARN で見られた場合に備えて、その Runtime にも許す。deploy のあとに実機で確かめる
    agentFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['bedrock-agentcore:InvokeAgentRuntime'],
        resources: [
          this.formatArn({ service: 'bedrock-agentcore', resource: 'runtime', resourceName: `harness_${HARNESS_NAME}*` }),
        ],
      }),
    );
    agentFn.addToRolePolicy(
      new iam.PolicyStatement({
        actions: ['ssm:GetParameter'],
        resources: [this.formatArn({ service: 'ssm', resource: 'parameter', resourceName: HARNESS_ARN_PARAMETER.slice(1) })],
      }),
    );
    // 関数 URL は IAM 認証（CloudFront の OAC からだけ呼べる）。応答はストリーミングにする
    const agentUrl = agentFn.addFunctionUrl({
      authType: lambda.FunctionUrlAuthType.AWS_IAM,
      invokeMode: lambda.InvokeMode.RESPONSE_STREAM,
    });
    const guard = [{ function: agentGuard, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }];
    const siteOrigin = origins.S3BucketOrigin.withOriginAccessControl(bucket);

    const distribution = new cloudfront.Distribution(this, 'Distribution', {
      comment: 'AI Builders Day 2026 DuckDB try page',
      defaultRootObject: 'index.html',
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200, // 日本を含む
      // 独自ドメインの証明書を付けたときだけ効く（既定の *.cloudfront.net の証明書では無視される）
      minimumProtocolVersion: props.certificate ? cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021 : undefined,
      domainNames: props.domainName ? [props.domainName] : undefined,
      certificate: props.certificate,
      defaultBehavior: {
        origin: siteOrigin,
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: pageHeaders,
        compress: true, // HTML・JS・CSS は CloudFront が圧縮する（wasm は前もって br にしてある）
      },
      additionalBehaviors: {
        '/api/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(fnUrl),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: apiCachePolicy,
          compress: true,
        },
        // 上から順に当てはめるので、API を先に書く
        '/agent/api/*': {
          origin: origins.FunctionUrlOrigin.withOriginAccessControl(agentUrl, {
            readTimeout: cdk.Duration.seconds(60), // 届く間隔の上限。Lambda は 10 秒ごとに空の行を流す
          }),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          // 問いは POST の本文で送る（POST だけを通すのは CloudFront Functions で見る）
          allowedMethods: cloudfront.AllowedMethods.ALLOW_ALL,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          // OAC で関数 URL に POST するには、ブラウザが付けた本文の SHA-256（x-amz-content-sha256）を届ける必要がある。
          // AWS の管理ポリシーのうち、関数 URL 向けのもの（Host 以外の閲覧者のヘッダーを転送する）を使う
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          functionAssociations: guard,
        },
        '/agent*': {
          origin: siteOrigin,
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          responseHeadersPolicy: pageHeaders,
          compress: true,
          functionAssociations: guard,
        },
      },
    });

    // ---- S3 へのアップロード（デプロイのとき） ----
    // ファイルの種類ごとに Cache-Control や Content-Encoding を変えるので、いくつかに分けて置く。
    // 置き場所が重なるので prune（S3 にだけあるファイルを消す）はしない。バケットは当日だけのもの
    const deployLogs = new logs.LogGroup(this, 'DeployLogs', {
      retention: logs.RetentionDays.ONE_DAY,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const common = {
      destinationBucket: bucket,
      prune: false,
      memoryLimit: 1024,
      logGroup: deployLogs,
    };
    const day = s3deploy.CacheControl.fromString('public, max-age=86400');
    const year = s3deploy.CacheControl.fromString('public, max-age=31536000, immutable');

    // JS・CSS・フォントなど
    new s3deploy.BucketDeployment(this, 'DeployAssets', {
      ...common,
      sources: [s3deploy.Source.asset(DIST, { exclude: ['index.html', 'data', 'data/**', 'duckdb', 'duckdb/**'] })],
      cacheControl: [day],
    });
    // エンジンの worker（版ごとのパスに置くので長く使い回せる。CloudFront が圧縮する）
    new s3deploy.BucketDeployment(this, 'DeployEngineWorker', {
      ...common,
      sources: [s3deploy.Source.asset(join(DIST, 'duckdb'), { exclude: ['**/*.wasm'] })],
      destinationKeyPrefix: 'duckdb/',
      cacheControl: [year],
    });
    // エンジンと Parquet の拡張の wasm（前もって br で圧縮したもの）
    new s3deploy.BucketDeployment(this, 'DeployEngineWasm', {
      ...common,
      sources: [s3deploy.Source.asset(join(DIST_BR, 'duckdb'))],
      destinationKeyPrefix: 'duckdb/',
      contentEncoding: 'br',
      contentType: 'application/wasm',
      cacheControl: [year],
    });
    // Parquet（DuckDB が Range で必要な部分だけを読む）
    new s3deploy.BucketDeployment(this, 'DeployData', {
      ...common,
      sources: [s3deploy.Source.asset(join(DIST, 'data'))],
      destinationKeyPrefix: 'data/',
      contentType: 'application/vnd.apache.parquet',
      cacheControl: [s3deploy.CacheControl.fromString('public, max-age=300')],
    });
    // index.html は最後に置き、CloudFront のキャッシュを消す
    const html = new s3deploy.BucketDeployment(this, 'DeployHtml', {
      ...common,
      // ページの HTML（index.html と agent/index.html）
      sources: [s3deploy.Source.asset(DIST, { exclude: ['*', '!index.html', '!agent'] })],
      cacheControl: [s3deploy.CacheControl.fromString('no-cache')],
      distribution,
      distributionPaths: ['/', '/index.html', '/data/*', '/agent/*'],
    });
    for (const child of this.node.children) {
      if (child instanceof s3deploy.BucketDeployment && child !== html) html.node.addDependency(child);
    }

    new cdk.CfnOutput(this, 'DistributionDomainName', {
      value: distribution.distributionDomainName,
      description: 'Cloudflare の CNAME の向け先（プロキシはオフ）',
    });
    new cdk.CfnOutput(this, 'SiteUrl', {
      value: `https://${props.domainName ?? distribution.distributionDomainName}/`,
    });
    new cdk.CfnOutput(this, 'AgentPageUrl', {
      value: `https://${props.domainName ?? distribution.distributionDomainName}/agent/`,
    });
    new cdk.CfnOutput(this, 'AgentAuthStoreArn', {
      value: agentAuth.keyValueStoreArn,
      description: 'Basic 認証の値を入れる KeyValueStore（README の「ログ調査のエージェントのページ」）',
    });
  }
}
