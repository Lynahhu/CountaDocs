const args = Object.fromEntries(process.argv.slice(2).reduce((entries, value, index, all) => {
  if (value.startsWith("--")) entries.push([value.slice(2), all[index + 1]]);
  return entries;
}, []));

const url = (args.url || "").replace(/\/$/, "");
let key = args.key || process.env.SUPABASE_SERVICE_ROLE_KEY || "";
if (!key && !process.stdin.isTTY) {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  key = Buffer.concat(chunks).toString("utf8").trim();
}
const output = args.out || "";
if (!url || !key || !output) {
  console.error("Usage: pipe the service-role key to stdin, or set SUPABASE_SERVICE_ROLE_KEY.");
  process.exit(2);
}

const { mkdir, writeFile } = await import("node:fs/promises");
const { dirname, join } = await import("node:path");

const headers = { apikey: key, Authorization: `Bearer ${key}` };
const bucketsResponse = await fetch(`${url}/storage/v1/bucket`, { headers });
if (!bucketsResponse.ok) throw new Error(`Could not list buckets: ${bucketsResponse.status}`);
const buckets = await bucketsResponse.json();

for (const bucket of buckets) {
  if (!bucket?.id) continue;
  const bucketOutput = join(output, bucket.id);
  await mkdir(bucketOutput, { recursive: true });

  async function walk(prefix = "") {
    const listResponse = await fetch(`${url}/storage/v1/object/list/${encodeURIComponent(bucket.id)}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ prefix, limit: 1000, offset: 0, sortBy: { column: "name", order: "asc" } }),
    });
    if (!listResponse.ok) throw new Error(`Could not list ${bucket.id}/${prefix}: ${listResponse.status}`);
    const entries = await listResponse.json();
    for (const entry of entries) {
      if (!entry?.name) continue;
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.id === null) {
        await walk(path);
        continue;
      }
      const objectResponse = await fetch(
        `${url}/storage/v1/object/${encodeURIComponent(bucket.id)}/${path.split("/").map(encodeURIComponent).join("/")}`,
        { headers },
      );
      if (!objectResponse.ok) throw new Error(`Could not download ${bucket.id}/${path}: ${objectResponse.status}`);
      const destination = join(bucketOutput, ...path.split("/"));
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, Buffer.from(await objectResponse.arrayBuffer()));
    }
  }

  await walk();
}
