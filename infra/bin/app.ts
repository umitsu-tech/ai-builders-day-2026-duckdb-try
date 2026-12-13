// お試しのページの AWS のリソース一式。当日の夜に `npx cdk destroy --all` で全部消す前提。
//
//   npx cdk diff  --all -c domainName=duckdb.example.com
//   npx cdk deploy --all -c domainName=duckdb.example.com
//
// - domainName を渡したときだけ、us-east-1 に ACM の証明書を作り、CloudFront に付ける
//   （DNS は Cloudflare にあるので、確認用の CNAME とサイトの CNAME は手で足す）
// - reservedConcurrency は軽量モードの Lambda の予約の同時実行数（cdk.json の既定は 5。0 で付けない）
// - ログ調査の MCP（DuckdbTryLogMcp）は、-c only=log-mcp を渡したときだけ作る（そのときはサイトを作らない）。
//   サイトとは別に作り・消す。サイトだけの diff や destroy で、ログ調査の Lambda の組み立て
//   （httpfs の拡張のダウンロード）が走らないように分けている
//     npx cdk diff    DuckdbTryLogMcp -c only=log-mcp
//     npx cdk destroy DuckdbTryLogMcp -c only=log-mcp
import * as cdk from 'aws-cdk-lib';
import { CertificateStack } from '../lib/certificate-stack';
import { LogMcpStack } from '../lib/log-mcp-stack';
import { SiteStack } from '../lib/site-stack';

const app = new cdk.App();
const domainName = (app.node.tryGetContext('domainName') as string | undefined) || undefined;
const reservedConcurrency = Number(app.node.tryGetContext('reservedConcurrency') ?? 5);
const account = process.env.CDK_DEFAULT_ACCOUNT;

const only = app.node.tryGetContext('only') as string | undefined;

if (only === 'log-mcp') {
  new LogMcpStack(app, 'DuckdbTryLogMcp', {
    env: { account, region: 'ap-northeast-1' },
  });
} else {
  const certificate = domainName
    ? new CertificateStack(app, 'DuckdbTryCertificate', {
        env: { account, region: 'us-east-1' }, // CloudFront の証明書は us-east-1 に置く決まり
        crossRegionReferences: true,
        domainName,
      }).certificate
    : undefined;

  new SiteStack(app, 'DuckdbTrySite', {
    env: { account, region: 'ap-northeast-1' },
    crossRegionReferences: true,
    domainName,
    certificate,
    reservedConcurrency,
  });
}

cdk.Tags.of(app).add('project', 'ai-builders-day-2026-duckdb-try');
