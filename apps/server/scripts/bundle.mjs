import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  external: ["node:sqlite"],
  banner: {
    js: 'import { createRequire as __luupCreateRequire } from "node:module"; const require = __luupCreateRequire(import.meta.url);',
  },
});
