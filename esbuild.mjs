import * as esbuild from "esbuild";
import { mkdirSync, copyFileSync, existsSync, readdirSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");

mkdirSync(join(__dirname, "dist"), { recursive: true });
mkdirSync(join(__dirname, "dist", "webview"), { recursive: true });

function copyWebviewAssets() {
  const srcDir = join(__dirname, "media", "webview");
  const outDir = join(__dirname, "dist", "webview");
  if (!existsSync(srcDir)) return;
  for (const name of readdirSync(srcDir)) {
    if (name.endsWith(".css") || name.endsWith(".html") || name.endsWith(".js")) {
      copyFileSync(join(srcDir, name), join(outDir, name));
    }
  }
}

const extensionBuild = {
  entryPoints: [join(__dirname, "src", "extension.ts")],
  bundle: true,
  outfile: join(__dirname, "dist", "extension.js"),
  external: ["vscode"],
  format: "cjs",
  platform: "node",
  target: "node18",
  sourcemap: true,
  minify: false,
  logLevel: "info",
};

const webviewBuild = {
  entryPoints: [join(__dirname, "media", "webview", "main.ts")],
  bundle: true,
  outfile: join(__dirname, "dist", "webview", "main.js"),
  format: "iife",
  platform: "browser",
  target: "es2020",
  sourcemap: true,
  minify: false,
  logLevel: "info",
};

async function run() {
  copyWebviewAssets();
  if (watch) {
    const extCtx = await esbuild.context(extensionBuild);
    const webCtx = await esbuild.context(webviewBuild);
    await Promise.all([extCtx.watch(), webCtx.watch()]);
    console.log("watching…");
  } else {
    await Promise.all([
      esbuild.build(extensionBuild),
      esbuild.build(webviewBuild),
    ]);
    copyWebviewAssets();
    console.log("build complete");
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
