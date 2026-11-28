import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";

const roots = [
  "app",
  "components",
  "db",
  "deploy/vps",
  "drizzle",
  "hooks",
  "lib",
  "public",
  "scripts",
  "vendor",
  "worker",
  ".openai/hosting.json",
  ".npmrc",
  "Dockerfile.rarrcord",
  "compose.rarrcord.yml",
  "next.config.ts",
  "package.json",
  "package-lock.json",
  "postcss.config.mjs",
  "vite.config.ts",
];
const hash = createHash("sha256");
function include(file) {
  if (statSync(file).isDirectory()) {
    readdirSync(file)
      .sort()
      .filter((name) => !name.startsWith("."))
      .forEach((name) => include(file + "/" + name));
    return;
  }
  const bytes = readFileSync(file);
  const content = /\.(woff2|wasm|png|jpg|jpeg|gif|webp|ico|mp3|ogg)$/i.test(
    file,
  )
    ? bytes
    : Buffer.from(bytes.toString("utf8").replaceAll("\r\n", "\n"));
  hash.update(file + "\0" + content.length + "\0").update(content);
}
roots.sort().forEach(include);
console.log(hash.digest("hex"));
