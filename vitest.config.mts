import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        bindings: {
          API_TOKEN: "testtoken-0123456789",
          AGENT_EMAIL: "claude@agent.example.com",
          ACCESS_EMAILS: "boss@example.org,@trusted.example",
        },
      },
    }),
  ],
  // Every file talks to the one mailbox Durable Object and clears it between tests, so files that ran
  // at once would delete each other's rows mid-test.
  test: { include: ["test/**/*.test.ts"], fileParallelism: false },
});
