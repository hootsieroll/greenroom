import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { buildApp, WEB_DOMAIN_NAME } from "../lib/app.js";
import {
  CLEAN_PATHS_FUNCTION,
  HTML_CACHE_CONTROL,
  STATIC_CACHE_CONTROL,
  STATIC_PATH,
  WEB_OUT_DIR,
} from "../lib/web-stack.js";

const ENV = {
  CDK_DEFAULT_ACCOUNT: "123456789012",
  CDK_DEFAULT_REGION: "us-east-1",
  GREENROOM_BUDGET_EMAIL: "ci@example.com",
};
const cdkJson = JSON.parse(readFileSync(new URL("../cdk.json", import.meta.url), "utf8")) as {
  context: Record<string, unknown>;
};

const { web } = buildApp(new App({ context: cdkJson.context }), { env: ENV });
const template = Template.fromStack(web);

type Resource = { Properties: Record<string, unknown> };
const only = (type: string): Resource => {
  const all = Object.values(template.findResources(type)) as Resource[];
  expect(all).toHaveLength(1);
  return all[0] as Resource;
};

interface DistributionConfig {
  DefaultCacheBehavior: Record<string, unknown>;
  CacheBehaviors: Record<string, unknown>[];
  CustomErrorResponses: Record<string, unknown>[];
  Origins: Record<string, unknown>[];
  [key: string]: unknown;
}
const distribution = () =>
  only("AWS::CloudFront::Distribution").Properties.DistributionConfig as DistributionConfig;

// ---- The CloudFront Function, run as CloudFront would run it ----
interface QueryValue {
  value: string;
  multiValue?: { value: string }[];
}
interface CfRequest {
  uri: string;
  querystring: Record<string, QueryValue>;
}
interface CfResponse {
  statusCode: number;
  headers: Record<string, { value: string }>;
}
const handler = new Function(`${CLEAN_PATHS_FUNCTION}\nreturn handler;`)() as (event: {
  request: CfRequest;
}) => CfRequest | CfResponse;
const run = (uri: string, querystring: Record<string, QueryValue> = {}) =>
  handler({ request: { uri, querystring } });

describe("GreenroomWeb", () => {
  it("is built from the web app's static export", () => {
    expect(existsSync(join(WEB_OUT_DIR, "index.html"))).toBe(true);
    expect(existsSync(join(WEB_OUT_DIR, "404.html"))).toBe(true);
  });

  it("keeps the bucket private, encrypted and SSL-only", () => {
    const bucket = only("AWS::S3::Bucket").Properties;
    expect(bucket).toMatchObject({
      PublicAccessBlockConfiguration: {
        BlockPublicAcls: true,
        BlockPublicPolicy: true,
        IgnorePublicAcls: true,
        RestrictPublicBuckets: true,
      },
      BucketEncryption: {
        ServerSideEncryptionConfiguration: [
          { ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } },
        ],
      },
      OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
    });
    expect(bucket).not.toHaveProperty("WebsiteConfiguration");
    template.hasResourceProperties("AWS::S3::BucketPolicy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Effect: "Deny",
            Condition: { Bool: { "aws:SecureTransport": "false" } },
          }),
        ]),
      },
    });
  });

  it("lets only this distribution read the bucket, through origin access control", () => {
    const policy = only("AWS::S3::BucketPolicy").Properties.PolicyDocument as {
      Statement: { Effect: string; Principal: unknown; Action: unknown; Condition?: unknown }[];
    };
    const allows = policy.Statement.filter((s) => s.Effect === "Allow");
    expect(allows).toHaveLength(1);
    expect(allows[0]).toMatchObject({
      Principal: { Service: "cloudfront.amazonaws.com" },
      Action: "s3:GetObject",
    });
    expect(JSON.stringify(allows[0]?.Condition)).toContain("Distribution");
    only("AWS::CloudFront::OriginAccessControl");
    expect(distribution().Origins[0]).toMatchObject({
      S3OriginConfig: { OriginAccessIdentity: "" },
      OriginAccessControlId: expect.anything(),
    });
  });

  it("serves HTTPS only, compressed, over HTTP/2 and 3 from the cheapest edges", () => {
    const config = distribution();
    expect(config).toMatchObject({
      DefaultRootObject: "index.html",
      HttpVersion: "http2and3",
      PriceClass: "PriceClass_100",
    });
    for (const behavior of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
      expect(behavior).toMatchObject({
        ViewerProtocolPolicy: "redirect-to-https",
        AllowedMethods: ["GET", "HEAD"],
        Compress: true,
        ResponseHeadersPolicyId: expect.anything(),
      });
    }
  });

  it("caches hashed assets for long and HTML for short, ignoring the query string", () => {
    const config = distribution();
    expect(config.CacheBehaviors).toEqual([
      expect.objectContaining({
        PathPattern: STATIC_PATH,
        // AWS managed CachingOptimized
        CachePolicyId: "658327ea-f89d-4fab-a63d-7e88639e58f6",
      }),
    ]);
    const html = only("AWS::CloudFront::CachePolicy").Properties.CachePolicyConfig as Record<
      string,
      unknown
    >;
    expect(html).toMatchObject({
      MinTTL: 0,
      DefaultTTL: 300,
      MaxTTL: 86400,
      ParametersInCacheKeyAndForwardedToOrigin: {
        QueryStringsConfig: { QueryStringBehavior: "none" },
        EnableAcceptEncodingGzip: true,
        EnableAcceptEncodingBrotli: true,
      },
    });
  });

  it("maps clean paths with a viewer-request CloudFront Function", () => {
    template.hasResourceProperties("AWS::CloudFront::Function", {
      FunctionConfig: { Runtime: "cloudfront-js-2.0" },
    });
    expect(distribution().DefaultCacheBehavior.FunctionAssociations).toEqual([
      expect.objectContaining({ EventType: "viewer-request" }),
    ]);
  });

  it("shows the export's 404 page for missing keys (S3 answers 403 without ListBucket)", () => {
    expect(distribution().CustomErrorResponses).toEqual(
      [403, 404].map((code) =>
        expect.objectContaining({
          ErrorCode: code,
          ResponseCode: 404,
          ResponsePagePath: "/404.html",
        }),
      ),
    );
  });

  it("sends security headers, with the API allowed in the CSP", () => {
    const config = only("AWS::CloudFront::ResponseHeadersPolicy").Properties
      .ResponseHeadersPolicyConfig as {
      SecurityHeadersConfig: Record<string, Record<string, unknown>>;
    };
    const sec = config.SecurityHeadersConfig;
    expect(sec.StrictTransportSecurity).toMatchObject({ AccessControlMaxAgeSec: 63072000 });
    expect(sec.FrameOptions).toMatchObject({ FrameOption: "DENY" });
    expect(sec.ContentTypeOptions).toMatchObject({ Override: true });
    expect(sec.ReferrerPolicy).toMatchObject({ ReferrerPolicy: "strict-origin-when-cross-origin" });
    const csp = String(sec.ContentSecurityPolicy?.ContentSecurityPolicy);
    expect(csp).toContain("default-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toMatch(/connect-src 'self' https:\/\/\*\.execute-api\.us-east-1\.amazonaws\.com/);
  });

  it("uploads hashed assets (kept) before pages (pruned), and invalidates once per deploy", () => {
    const deployments = Object.values(
      template.findResources("Custom::CDKBucketDeployment"),
    ) as Resource[];
    expect(deployments).toHaveLength(2);
    const assets = deployments.find((d) => d.Properties.Prune === false)?.Properties;
    const pages = deployments.find((d) => d.Properties.Prune === true)?.Properties;
    expect(assets).toMatchObject({
      Include: ["_next/static/*"],
      SystemMetadata: { "cache-control": STATIC_CACHE_CONTROL },
      OutputObjectKeys: false,
    });
    expect(assets).not.toHaveProperty("DistributionId");
    expect(pages).toMatchObject({
      Exclude: ["_next/static/*"],
      SystemMetadata: { "cache-control": HTML_CACHE_CONTROL },
      DistributionPaths: ["/*"],
      DistributionId: expect.anything(),
      OutputObjectKeys: false,
    });
    const [, pagesResource] = Object.entries(template.toJSON().Resources).find(([id]) =>
      id.startsWith("DeployPagesCustomResource"),
    ) as [string, { DependsOn?: string[] }];
    expect(pagesResource.DependsOn).toEqual(
      expect.arrayContaining([expect.stringMatching(/^DeployStaticAssets/)]),
    );
  });

  it("answers at its own address, with its own certificate and TLS 1.2 or newer", () => {
    expect(only("AWS::CertificateManager::Certificate").Properties).toMatchObject({
      DomainName: WEB_DOMAIN_NAME,
      ValidationMethod: "DNS",
    });
    expect(distribution()).toMatchObject({
      Aliases: [WEB_DOMAIN_NAME],
      ViewerCertificate: {
        AcmCertificateArn: { Ref: expect.stringMatching(/^Certificate/) },
        MinimumProtocolVersion: "TLSv1.2_2021",
        SslSupportMethod: "sni-only",
      },
    });
  });

  it("outputs the site URL and where its CNAME points", () => {
    template.hasOutput("SiteUrl", { Value: `https://${WEB_DOMAIN_NAME}/` });
    template.hasOutput("DistributionDomainName", Match.anyValue());
    template.hasOutput("DistributionId", Match.anyValue());
  });
});

describe("clean paths function", () => {
  it("serves index.html for a directory path", () => {
    expect(run("/")).toMatchObject({ uri: "/index.html" });
    expect(run("/explore/")).toMatchObject({ uri: "/explore/index.html" });
    expect(run("/event/", { id: { value: "42" } })).toMatchObject({
      uri: "/event/index.html",
    });
  });

  it("passes files through untouched", () => {
    for (const uri of ["/favicon.ico", "/_next/static/chunks/a.js", "/explore/index.txt"]) {
      expect(run(uri)).toMatchObject({ uri });
    }
  });

  it("redirects a path without a trailing slash, keeping the query string", () => {
    expect(run("/explore")).toMatchObject({
      statusCode: 301,
      headers: { location: { value: "/explore/" } },
    });
    expect(
      run("/event", {
        id: { value: "a%20b" },
        tag: { value: "x", multiValue: [{ value: "x" }, { value: "y" }] },
        flag: { value: "" },
      }),
    ).toMatchObject({
      statusCode: 301,
      headers: { location: { value: "/event/?id=a%20b&tag=x&tag=y&flag" } },
    });
  });
});
