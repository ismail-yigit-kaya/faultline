/** Uploads every .map file below a directory. Run it in CI after the build. */
import { readdir, readFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: { url: { type: "string" }, project: { type: "string" }, release: { type: "string" }, dir: { type: "string" } } });
const { url, project, release, dir } = values;
const token = process.env.FAULTLINE_TOKEN;
if (!url || !project || !release || !dir || !token) {
  console.error("Usage: FAULTLINE_TOKEN=... node scripts/upload-sourcemaps.ts --url URL --project ID --release NAME --dir dist");
  process.exit(2);
}
const maps = (await readdir(dir, { recursive: true })).filter((f) => /\.[cm]?js\.map$/.test(f));
if (!maps.length) {
  console.error(`No .js.map files in ${dir}. Is source map output enabled in the build?`);
  process.exit(1);
}
for (const file of maps) {
  const filename = file.split(sep).join("/").replace(/\.map$/, "");
  const res = await fetch(`${url}/api/projects/${project}/sourcemaps`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ release, filename, map: JSON.parse(await readFile(join(dir, file), "utf8")) }),
  });
  if (!res.ok) {
    console.error(`${filename}: ${res.status} ${await res.text()}`);
    process.exit(1);
  }
  console.log(`uploaded ${filename}`);
}
