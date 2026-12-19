import { createHash } from "node:crypto";
import { readdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

const ROOT = process.cwd();
const PUBLIC_DIR = path.join(ROOT, "public");
const OUTPUT_FILE = path.join(ROOT, "src", "csp-hashes.json");

const EVENT_ATTR_RE = /(?:^|\s)(on[a-z][a-z0-9]*)\s*=/i;
const SRC_ATTR_RE = /(?:^|\s)src\s*=/i;

async function collectHtmlFiles(dir) {
  let info;
  try {
    info = await stat(dir);
  } catch (err) {
    if (err?.code === "ENOENT") {
      return [];
    }
    throw err;
  }
  if (!info.isDirectory()) {
    return [];
  }

  const entries = await readdir(dir, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));

  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectHtmlFiles(fullPath)));
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith(".html")) {
      files.push(fullPath);
    }
  }
  return files;
}

function checkInlineHandlers(htmlSource, relPath) {
  const withoutComments = htmlSource.replace(/<!--[\s\S]*?-->/g, "");
  const withoutBodies = withoutComments
    .replace(/(<script\b[^>]*>)[\s\S]*?(<\/script>)/gi, "$1$2")
    .replace(/(<style\b[^>]*>)[\s\S]*?(<\/style>)/gi, "$1$2");

  const tagRe = /<([a-zA-Z][a-zA-Z0-9:-]*)(\s[^>]*?)?>/g;
  let match;
  while ((match = tagRe.exec(withoutBodies)) !== null) {
    const tagName = match[1];
    const attrs = match[2] || "";
    const attrMatch = EVENT_ATTR_RE.exec(attrs);
    if (attrMatch) {
      throw new Error(
        `Inline event handler "${attrMatch[1]}" on <${tagName}> in ${relPath}; replace with addEventListener`
      );
    }
  }
}

function extractInlineScriptHashes(htmlSource) {
  const withoutComments = htmlSource.replace(/<!--[\s\S]*?-->/g, "");
  const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  const hashes = [];
  let match;
  while ((match = scriptRe.exec(withoutComments)) !== null) {
    const attrs = match[1] || "";
    const body = match[2] ?? "";
    if (SRC_ATTR_RE.test(attrs)) {
      continue;
    }
    const digest = createHash("sha256").update(body, "utf8").digest("base64");
    hashes.push(`sha256-${digest}`);
  }
  return hashes;
}

async function main() {
  const htmlFiles = await collectHtmlFiles(PUBLIC_DIR);
  const hashSet = new Set();

  for (const filePath of htmlFiles) {
    const relPath = path.relative(ROOT, filePath);
    const content = await readFile(filePath, "utf8");
    checkInlineHandlers(content, relPath);
    for (const hash of extractInlineScriptHashes(content)) {
      hashSet.add(hash);
    }
  }

  const hashes = Array.from(hashSet);
  await writeFile(OUTPUT_FILE, `${JSON.stringify(hashes, null, 2)}\n`, "utf8");
  console.log(
    `Wrote ${hashes.length} CSP script hash(es) from ${htmlFiles.length} HTML file(s) to src/csp-hashes.json`
  );
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
