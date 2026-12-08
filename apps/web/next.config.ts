import type { NextConfig } from "next";

/**
 * Static export (ADR-004): `next build` writes plain HTML/CSS/JS to `out/`, served from
 * S3 behind CloudFront. Live data is fetched in the browser from the public API, so
 * nothing here needs a server at request time. Cache Components and Partial Prefetching
 * are not supported with a static export.
 */
const nextConfig: NextConfig = {
  output: "export",
  // /explore → /explore/index.html, which S3 + a CloudFront Function can serve.
  trailingSlash: true,
  images: { unoptimized: true },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
};

export default nextConfig;
