import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts","src/muestras.ts"],
  format: ["esm"],
  platform: "node",
  target: "node22",
  dts: true,
  sourcemap: true,
  clean: true,
  splitting: false,
});
