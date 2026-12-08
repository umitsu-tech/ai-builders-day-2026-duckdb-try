import * as cdk from 'aws-cdk-lib';
import * as acm from 'aws-cdk-lib/aws-certificatemanager';
import type { Construct } from 'constructs';

export interface CertificateStackProps extends cdk.StackProps {
  domainName: string;
}

/**
 * CloudFront に付ける証明書（us-east-1）。
 * DNS は Cloudflare にあるので、DNS の確認用の CNAME は手で足す。足すまでデプロイは待ちになる
 * （確認用のレコードは CloudFormation のイベントか ACM のコンソールに出る。README を参照）。
 */
export class CertificateStack extends cdk.Stack {
  readonly certificate: acm.ICertificate;

  constructor(scope: Construct, id: string, props: CertificateStackProps) {
    super(scope, id, props);
    this.certificate = new acm.Certificate(this, 'Certificate', {
      domainName: props.domainName,
      validation: acm.CertificateValidation.fromDns(),
    });
  }
}
