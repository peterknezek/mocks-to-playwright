import { rm } from "node:fs/promises";

await rm("dist", { recursive: true, force: true });

await Bun.build({
  entrypoints: ["src/index.ts", "src/generate-mocks.ts"],
  outdir: "dist",
  target: "node",
  format: "esm",
  packages: "external",
  // type checks the sources and writes the .d.ts files
  dts: true,
});
