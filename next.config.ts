import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactCompiler: true,
  images: { unoptimized: true },
  // People try /finance. This also matches /finance itself, and the query string goes along.
  redirects: async () => [{ source: "/finance/:path*", destination: "/financial/:path*", permanent: false }],
  // Fixed at build time, so /api/health shows which commit runs.
  env: { APP_COMMIT: process.env.GITHUB_SHA ?? "local" },
};

export default nextConfig;
