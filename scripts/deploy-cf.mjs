import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const outRoot = path.join(root, ".cloudflare", "output", "v1");
const workerDir = path.join(outRoot, "workers", "default");
const assetsDir = path.join(workerDir, "assets");
const tmpDir = path.join(root, ".cloudflare", "tmp");

if (!fs.existsSync(distDir)) {
  console.error("dist/ not found. Run `npm run build` first.");
  process.exit(1);
}

fs.rmSync(outRoot, { recursive: true, force: true });
fs.mkdirSync(assetsDir, { recursive: true });
fs.mkdirSync(tmpDir, { recursive: true });
fs.cpSync(distDir, assetsDir, { recursive: true });

fs.writeFileSync(
  path.join(outRoot, "config.json"),
  JSON.stringify({
    producer: { name: "emergencing-static-assets", version: "0.1.0" },
    buildContext: { isPreview: false, mode: "production" },
  }),
);

fs.writeFileSync(
  path.join(workerDir, "worker.config.json"),
  JSON.stringify({
    name: "emergencing-sim",
    compatibilityDate: "2026-12-28",
    assets: {
      htmlHandling: "auto-trailing-slash",
      notFoundHandling: "single-page-application",
    },
    domains: ["sim.xn--mjrp95en9e.vip"],
  }),
);

const extraArgs = process.argv.slice(2);
const res = spawnSync("cf", ["deploy", "--prebuilt", ...extraArgs], {
  cwd: root,
  stdio: "inherit",
  shell: process.platform === "win32",
  env: {
    ...process.env,
    TEMP: tmpDir,
    TMP: tmpDir,
  },
});

process.exit(res.status ?? 1);
