import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  reactCompiler: true,
  images: { unoptimized: true },
  // Fixed at build time, so /api/health shows which commit runs.
  env: { APP_COMMIT: process.env.GITHUB_SHA ?? "local" },
};

export default nextConfig;
