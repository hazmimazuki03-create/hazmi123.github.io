import { defineConfig } from "vitest/config";

export default defineConfig({
  base: "./",

  server: {
     allowedHosts: [
    "tall-ears-act.loca.lt",
    "directories-wrapped-tractor-above.trycloudflare.com",
  ],
  },

  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
  },
});