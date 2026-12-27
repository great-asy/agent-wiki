import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it, vi } from "vitest";
import { publicPost } from "../../src/browser/public-fetch.js";

// Supply controlled DNS answers. Only the test socket substitutes a loopback
// receiver for the public address selected by the production lookup.
const fixture = vi.hoisted(() => ({ answers: [] as string[], port: 0 }));
vi.mock("node:dns", async (original) => ({
  ...(await original<typeof import("node:dns")>()),
  lookup(_name: string, _options: unknown, done: (err: null, rows: object[]) => void) {
    done(
      null,
      fixture.answers.map((address) => ({ address, family: 4 })),
    );
  },
}));
vi.mock("node:https", async (original) => {
  const http = await import("node:http");
  return {
    ...(await original<typeof import("node:https")>()),
    request(
      url: URL,
      options: import("node:http").RequestOptions,
      handler: (res: import("node:http").IncomingMessage) => void,
    ) {
      const lookup = options.lookup;
      if (!lookup || options.agent !== false) throw new Error("Expected a fresh checked socket");
      return http.request(
        {
          ...options,
          hostname: url.hostname,
          path: url.pathname,
          port: fixture.port,
          lookup(name, _opts, done) {
            lookup(name, { all: true }, (err, addresses) => {
              if (err) return done(err, "", 0);
              if (
                !Array.isArray(addresses) ||
                addresses.length !== 1 ||
                addresses[0]?.address !== "93.184.216.34"
              ) {
                return done(new Error("Unchecked address"), "", 0);
              }
              done(null, "127.0.0.1", 4);
            });
          },
          autoSelectFamily: false,
        },
        handler,
      );
    },
  };
});

it("checks DNS on every POST, excludes private answers and never follows redirects", async () => {
  const calls: string[] = [];
  const receiver = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    calls.push(`${req.method} ${req.url} ${text}`);
    res.writeHead(307, { Location: "https://hooks.example.org/elsewhere" }).end();
  });
  receiver.listen(0, "127.0.0.1");
  await once(receiver, "listening");
  fixture.port = (receiver.address() as AddressInfo).port;
  try {
    const post = () =>
      publicPost("https://hooks.example.org/events", "{}", {}, AbortSignal.timeout(3000));
    fixture.answers = ["127.0.0.1", "93.184.216.34", "10.0.0.1"];
    expect(await post()).toBe(307);
    fixture.answers = ["127.0.0.1"];
    await expect(post()).rejects.toThrow(/not a public address/);
    expect(calls).toEqual(["POST /events {}"]);
  } finally {
    receiver.close();
    await once(receiver, "close");
  }
});
