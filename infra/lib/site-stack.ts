import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import * as cdk from 'aws-cdk-lib';
import type * as acm from 'aws-cdk-lib/aws-certificatemanager';
import * as cloudfront from 'aws-cdk-lib/aws-cloudfront';
import * as origins from 'aws-cdk-lib/aws-cloudfront-origins';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3deploy from 'aws-cdk-lib/aws-s3-deployment';
import type { Construct } from 'constructs';

const ROOT = resolve(import.meta.dirname, '../..');
const DIST = join(ROOT, 'dist');
const DIST_BR = join(ROOT, 'dist-br');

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
        origin: origins.S3BucketOrigin.withOriginAccessControl(bucket),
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
      sources: [s3deploy.Source.asset(DIST, { exclude: ['*', '!index.html'] })],
      cacheControl: [s3deploy.CacheControl.fromString('no-cache')],
      distribution,
      distributionPaths: ['/', '/index.html', '/data/*'],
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
  }
}
