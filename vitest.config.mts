import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(async () => {
  const migrations = await readD1Migrations("./migrations");
  return {
    plugins: [
      cloudflareTest({
        wrangler: { configPath: "./wrangler.jsonc" },
        miniflare: {
          bindings: {
            API_TOKEN: "testtoken-0123456789",
            FROM_ADDRESS: "claude@agent.example.com",
            FROM_NAME: "Claude",
            TRUSTED_SENDERS: "boss@example.org,@trusted.example",
            ALLOWED_RECIPIENTS: "",
            DAILY_SEND_LIMIT: "50",
            FORWARD_TO: "",
            TEST_MIGRATIONS: migrations,
          },
        },
      }),
    ],
    test: { include: ["test/**/*.test.ts"], setupFiles: ["./test/apply-migrations.ts"] },
  };
});
