import * as instructions from "../src/autoresearch/prompts.ts";
import { build } from "esbuild";

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  sourcemap: true,
  plugins: [
    {
      name: "bundle-agent-instructions",
      setup(builder) {
        builder.onLoad({ filter: /[/\\]autoresearch[/\\]prompts\.ts$/ }, () => ({
          contents: Object.entries(instructions)
            .map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};`)
            .join("\n"),
        }));
      },
    },
  ],
  external: ["node:sqlite"],
  banner: {
    js: 'import { createRequire as __luupCreateRequire } from "node:module"; const require = __luupCreateRequire(import.meta.url);',
  },
});
