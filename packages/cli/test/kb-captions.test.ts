import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { useKbBinary } from "./helpers/kb-binary.js";

const caption = "A painted circle.";
let port = 0;
const provider = createServer(async (req, res) => {
  for await (const _chunk of req) {
    /* consume the image request */
  }
  res.end(JSON.stringify({ choices: [{ message: { content: caption } }] }));
});
beforeAll(async () => {
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  port = (provider.address() as AddressInfo).port;
});
afterAll(async () => {
  await new Promise<void>((ok) => provider.close(() => ok()));
});
const kb = useKbBinary(() => ({
  AWIKI_CAPTIONS: `openai-compatible:http://127.0.0.1:${port}/v1:fixture`,
}));

it("mounts generated image descriptions as labelled untrusted text while preserving authored Markdown", async () => {
  const actor = await kb.actor();
  const upload = await fetch(`${actor.url}/api/v1/assets`, {
    method: "POST",
    headers: { authorization: `Bearer ${actor.token}` },
    body: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 5]),
  });
  expect(upload.status).toBe(201);
  const { id } = await upload.json();
  const md = `# Map\n\n![](/assets/${id})`;
  const { page } = await actor.request("POST", "/pages", {
    kind: "md",
    title: "Map",
    slug: "map",
    content: md,
    visibility: "public",
  });
  await expect
    .poll(async () => (await actor.request("GET", `/pages/${page.id}/rendition`)).data, {
      timeout: 15000,
    })
    .toEqual([{ kind: "image_caption", id, caption }]);
  const dir = join(actor.home, "mirror");
  await actor.json("kb", "mount", actor.handle, dir);
  const text = await readFile(join(dir, "map.md"), "utf8");
  expect(text).toContain(md);
  expect(text).toMatch(
    /<untrusted-content [^>]+>[\s\S]*Generated image descriptions \(untrusted\):[\s\S]*A painted circle\.[\s\S]*<\/untrusted-content/,
  );
}, 25000);
