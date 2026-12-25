import { fileURLToPath } from "node:url";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  Token,
  Validations,
} from "aws-cdk-lib";
import { Certificate, CertificateValidation } from "aws-cdk-lib/aws-certificatemanager";
import {
  AllowedMethods,
  CachePolicy,
  CacheQueryStringBehavior,
  Distribution,
  Function as CloudFrontFunction,
  FunctionCode,
  FunctionEventType,
  FunctionRuntime,
  HeadersFrameOption,
  HeadersReferrerPolicy,
  HttpVersion,
  PriceClass,
  ResponseHeadersPolicy,
  SecurityPolicyProtocol,
  ViewerProtocolPolicy,
} from "aws-cdk-lib/aws-cloudfront";
import { S3BucketOrigin } from "aws-cdk-lib/aws-cloudfront-origins";
import { LogGroup, RetentionDays } from "aws-cdk-lib/aws-logs";
import {
  BlockPublicAccess,
  Bucket,
  BucketEncryption,
  type CfnBucket,
  ObjectOwnership,
} from "aws-cdk-lib/aws-s3";
import { BucketDeployment, CacheControl, Source } from "aws-cdk-lib/aws-s3-deployment";
import type { Construct } from "constructs";

/**
 * The static export of apps/web, written by `pnpm --filter @greenroom/web build` (Turborepo
 * builds it before the infra tests and synth, as it does the API bundle).
 */
export const WEB_OUT_DIR = fileURLToPath(new URL("../../apps/web/out/", import.meta.url));

/** Hashed build output: the file name changes whenever the content does. */
export const STATIC_PATH = "/_next/static/*";
export const STATIC_CACHE_CONTROL = "public, max-age=31536000, immutable";
/**
 * Everything else (HTML, RSC payloads, favicon): browsers always revalidate, CloudFront keeps
 * a copy for 5 minutes. Each deploy invalidates CloudFront, so a release shows at once.
 */
export const HTML_CACHE_CONTROL = "public, max-age=0, s-maxage=300, must-revalidate";

/**
 * The browser calls the public REST API (GreenroomApi) directly; HTTP API endpoints live
 * under execute-api in us-east-1. Scripts and styles need 'unsafe-inline' because Next.js
 * writes its bootstrap and RSC payload as inline scripts in a static export.
 */
export const CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self' https://*.execute-api.us-east-1.amazonaws.com",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "upgrade-insecure-requests",
].join("; ");

/**
 * Viewer-request CloudFront Function (cloudfront-js-2.0). The export has one
 * `<page>/index.html` per route (`trailingSlash: true`), so:
 * - `/explore/` → `/explore/index.html` (rewritten, the address bar keeps `/explore/`);
 * - `/explore` or `/event?id=1` → 301 to `/explore/` or `/event/?id=1`;
 * - anything with a file extension (`/_next/static/…`, `/favicon.ico`) passes through.
 */
export const CLEAN_PATHS_FUNCTION = `
function handler(event) {
  var request = event.request;
  var uri = request.uri;
  if (uri.charAt(uri.length - 1) === "/") {
    request.uri = uri + "index.html";
    return request;
  }
  var last = uri.substring(uri.lastIndexOf("/") + 1);
  if (last.indexOf(".") !== -1) {
    return request;
  }
  var parts = [];
  var qs = request.querystring;
  for (var key in qs) {
    var entries = qs[key].multiValue || [qs[key]];
    for (var i = 0; i < entries.length; i++) {
      var value = entries[i].value;
      parts.push(value === "" ? key : key + "=" + value);
    }
  }
  return {
    statusCode: 301,
    statusDescription: "Moved Permanently",
    headers: {
      location: { value: uri + "/" + (parts.length ? "?" + parts.join("&") : "") },
      "cache-control": { value: "public, max-age=3600" },
    },
  };
}
`.trim();

export interface GreenroomWebStackProps extends StackProps {
  /**
   * The site's own address. Its DNS is outside this account (Netlify DNS), so the ACM
   * validation record and the CNAME to CloudFront are added there by hand (infra/README.md).
   */
  readonly domainName: string;
  /** Folder with the static export. Defaults to apps/web/out. */
  readonly siteDir?: string;
}

/**
 * The public website (ADR-004): the Next.js static export in a private S3 bucket, served
 * only through CloudFront with origin access control. No server, nothing running when
 * nobody visits; live data comes from the public API in the visitor's browser.
 */
export class GreenroomWebStack extends Stack {
  readonly bucket: Bucket;
  readonly distribution: Distribution;

  constructor(scope: Construct, id: string, props: GreenroomWebStackProps) {
    super(scope, id, props);
    const siteDir = props.siteDir ?? WEB_OUT_DIR;

    this.bucket = new Bucket(this, "SiteBucket", {
      blockPublicAccess: BlockPublicAccess.BLOCK_ALL,
      encryption: BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      objectOwnership: ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // Default RETAIN: deleting the stack leaves the (rebuildable) files behind.
    });

    const cleanPaths = new CloudFrontFunction(this, "CleanPathsFunction", {
      comment: "Map /page/ to /page/index.html; redirect /page to /page/ (ADR-004)",
      runtime: FunctionRuntime.JS_2_0,
      code: FunctionCode.fromInline(CLEAN_PATHS_FUNCTION),
    });

    const headers = new ResponseHeadersPolicy(this, "SecurityHeaders", {
      comment: "Greenroom web: HSTS, CSP, no framing, no sniffing",
      securityHeadersBehavior: {
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365 * 2),
          includeSubdomains: true,
          override: true,
        },
        contentSecurityPolicy: { contentSecurityPolicy: CONTENT_SECURITY_POLICY, override: true },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: HeadersFrameOption.DENY, override: true },
        referrerPolicy: {
          referrerPolicy: HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN,
          override: true,
        },
      },
      customHeadersBehavior: {
        customHeaders: [
          {
            header: "Permissions-Policy",
            value: "camera=(), microphone=(), geolocation=(), interest-cohort=()",
            override: true,
          },
        ],
      },
    });

    // HTML and RSC payloads: short edge cache (the object's s-maxage), and the query string
    // (/event/?id=…) stays out of the cache key: every id gets the same HTML.
    const htmlCache = new CachePolicy(this, "HtmlCachePolicy", {
      comment: "Greenroom web HTML: honour s-maxage, at most a day; query string not in key",
      minTtl: Duration.seconds(0),
      defaultTtl: Duration.minutes(5),
      maxTtl: Duration.days(1),
      queryStringBehavior: CacheQueryStringBehavior.none(),
      enableAcceptEncodingGzip: true,
      enableAcceptEncodingBrotli: true,
    });

    // CloudFront only takes certificates from us-east-1, which is where every stack lives.
    // The first deploy waits here until the validation record is in DNS; ACM then renews the
    // certificate by itself for as long as that record stays.
    const certificate = new Certificate(this, "Certificate", {
      domainName: props.domainName,
      validation: CertificateValidation.fromDns(),
    });

    const origin = S3BucketOrigin.withOriginAccessControl(this.bucket);
    this.distribution = new Distribution(this, "Distribution", {
      comment: "Greenroom website (ADR-004)",
      domainNames: [props.domainName],
      certificate,
      minimumProtocolVersion: SecurityPolicyProtocol.TLS_V1_2_2021,
      defaultRootObject: "index.html",
      httpVersion: HttpVersion.HTTP2_AND_3,
      // North America and Europe edges only: the cheapest class, and the audience is local.
      priceClass: PriceClass.PRICE_CLASS_100,
      defaultBehavior: {
        origin,
        viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
        compress: true,
        cachePolicy: htmlCache,
        responseHeadersPolicy: headers,
        functionAssociations: [
          { function: cleanPaths, eventType: FunctionEventType.VIEWER_REQUEST },
        ],
      },
      additionalBehaviors: {
        [STATIC_PATH]: {
          origin,
          viewerProtocolPolicy: ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
          allowedMethods: AllowedMethods.ALLOW_GET_HEAD,
          compress: true,
          cachePolicy: CachePolicy.CACHING_OPTIMIZED,
          responseHeadersPolicy: headers,
        },
      },
      // Without s3:ListBucket, S3 answers 403 for a missing key; show the export's 404 page.
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 404,
        responsePagePath: "/404.html",
        ttl: Duration.minutes(1),
      })),
    });

    const deployLogs = new LogGroup(this, "DeployLogs", {
      retention: RetentionDays.ONE_MONTH,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // Hashed assets first, never pruned: a page still open from the previous release can
    // keep loading its own chunks.
    const staticFiles = new BucketDeployment(this, "DeployStaticAssets", {
      sources: [Source.asset(siteDir)],
      destinationBucket: this.bucket,
      exclude: ["*"],
      include: ["_next/static/*"],
      prune: false,
      cacheControl: [CacheControl.fromString(STATIC_CACHE_CONTROL)],
      memoryLimit: 512,
      logGroup: deployLogs,
      outputObjectKeys: false, // a long key list would overflow the 4 KB custom resource reply
    });

    // Then the pages, pruned so removed pages disappear, and one invalidation (/* is one
    // path: free up to 1,000 a month) so the new release is served at once.
    const pages = new BucketDeployment(this, "DeployPages", {
      sources: [Source.asset(siteDir, { exclude: ["_next/static/**"] })],
      destinationBucket: this.bucket,
      exclude: ["_next/static/*"],
      prune: true,
      cacheControl: [CacheControl.fromString(HTML_CACHE_CONTROL)],
      distribution: this.distribution,
      distributionPaths: ["/*"],
      memoryLimit: 512,
      logGroup: deployLogs,
      outputObjectKeys: false, // a long key list would overflow the 4 KB custom resource reply
    });
    pages.node.addDependency(staticFiles);

    new CfnOutput(this, "SiteUrl", {
      value: `https://${props.domainName}/`,
      description: "The website.",
    });
    new CfnOutput(this, "DistributionDomainName", {
      value: this.distribution.distributionDomainName,
      description: "Where the site's CNAME record points.",
    });
    new CfnOutput(this, "DistributionId", { value: this.distribution.distributionId });
    new CfnOutput(this, "SiteBucketName", { value: this.bucket.bucketName });

    this.acknowledgeNagFindings(siteDir);
  }

  // ---- cdk-nag: acknowledged findings (granular IDs, so new ones still fail synth) ----
  private acknowledgeNagFindings(siteDir: string): void {
    Validations.of(this.bucket).acknowledge({
      id: "AwsSolutions-S1",
      reason:
        "Holds only the public site's build output, readable solely by this distribution (OAC) and written solely by CDK deploys; access logs would add a bucket for no insight.",
    });
    Validations.of(this.distribution).acknowledge({
      id: "AwsSolutions-CFR1",
      reason: "A public website for anyone; no country needs to be blocked.",
    });
    Validations.of(this.distribution).acknowledge({
      id: "AwsSolutions-CFR2",
      reason:
        "Static files only (no forms, no server code); WAF's ~$6+/month minimum is a quarter of the project budget. The API has its own throttle.",
    });
    Validations.of(this.distribution).acknowledge({
      id: "AwsSolutions-CFR3",
      reason:
        "Access logs left off to keep the site at ~$0/month; CloudFront's built-in reports and metrics cover demo traffic. Revisit with the Observability stack.",
    });

    // The Lambda behind BucketDeployment is a CDK-managed singleton: it runs only during a
    // deploy, to copy the build from the CDK assets bucket into the site bucket.
    const deployer = this.node
      .findAll()
      .find((c) => c.node.id.startsWith("Custom::CDKBucketDeployment"));
    if (!deployer) throw new Error(`No BucketDeployment handler found (site: ${siteDir}).`);
    const why =
      "CDK's BucketDeployment handler: copies the site from the CDK assets bucket into the site bucket and invalidates the distribution, only while a deploy runs.";
    Validations.of(deployer).acknowledge({
      id: "AwsSolutions-IAM4[Policy::arn:<AWS::Partition>:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole]",
      reason: `${why} The AWS-managed policy only lets it write its own logs.`,
    });
    for (const finding of [
      "Action::s3:GetBucket*",
      "Action::s3:GetObject*",
      "Action::s3:List*",
      "Action::s3:Abort*",
      "Action::s3:DeleteObject*",
      `Resource::<${this.getLogicalId(this.bucket.node.defaultChild as CfnBucket)}.Arn>/*`,
      "Resource::*",
    ]) {
      Validations.of(deployer).acknowledge({
        id: `AwsSolutions-IAM5[${finding}]`,
        reason: `${why} CDK's grantRead/grantReadWrite on the two buckets, plus cloudfront:CreateInvalidation and GetInvalidation, which take no resource narrower than *.`,
      });
    }
    // The assets bucket name holds the account ID, so build the finding from this.account
    // (a token when synthesized without credentials) instead of writing it down.
    const account = Token.isUnresolved(this.account) ? "<AWS::AccountId>" : this.account;
    for (const partition of ["aws", "<AWS::Partition>"]) {
      Validations.of(deployer).acknowledge({
        id: `AwsSolutions-IAM5[Resource::arn:${partition}:s3:::cdk-hnb659fds-assets-${account}-${this.region}/*]`,
        reason: `${why} Reads the site's zip from the CDK bootstrap assets bucket.`,
      });
    }
    Validations.of(deployer).acknowledge({
      id: "AwsSolutions-L1",
      reason: "Runtime chosen and updated by aws-cdk-lib with each CDK upgrade.",
    });
  }
}
