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
            API_TOKEN: "testtoken",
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
    test: { setupFiles: ["./test/apply-migrations.ts"] },
  };
});
