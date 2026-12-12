import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { config as loadEnv } from "dotenv";
import type { NextConfig } from "next";

// The monorepo keeps a single `.env` at the root. Next only reads the app
// directory by default, so load the root file here (shell env still wins).
const rootEnvPath = resolve(process.cwd(), "../../.env");
if (existsSync(rootEnvPath)) {
  loadEnv({ path: rootEnvPath, quiet: true });
}

const nextConfig: NextConfig = {
  // Workspace packages ship TypeScript source; let Next compile them.
  transpilePackages: ["@epoch/ui", "@epoch/core"],
  typedRoutes: false,
};

export default nextConfig;
