import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

/** Loopback-only OpenID Provider for integration and browser tests. All keys are ephemeral. */
export async function startOidcProvider() {
  const key = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const alternate = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = {
    ...key.publicKey.export({ format: "jwk" }),
    kid: "fixture",
    alg: "RS256",
    use: "sig",
  };
  const codes = new Map<string, URLSearchParams>();
  const client = "wiki-test";
  const secret = randomUUID();
  const provider = {
    issuer: "",
    env: {} as Record<string, string>,
    claims: { sub: "alice-subject", email: "alice@example.org", email_verified: true } as Record<
      string,
      unknown
    >,
    alternateKey: false,
    unavailable: false,
    exchanges: 0,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((ok) => server.close(() => ok()));
    },
  };
  const server = createServer(async (req, res) => {
    const { issuer } = provider;
    const url = new URL(req.url ?? "/", issuer);
    const json = (status: number, value: unknown) =>
      res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(value));
    if (provider.unavailable) {
      json(503, { error: "temporarily_unavailable" });
      return;
    }
    if (url.pathname === "/.well-known/openid-configuration") {
      json(200, {
        issuer,
        authorization_endpoint: `${issuer}/authorize`,
        token_endpoint: `${issuer}/token`,
        jwks_uri: `${issuer}/jwks`,
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_basic"],
      });
    } else if (url.pathname === "/jwks") json(200, { keys: [jwk] });
    else if (url.pathname === "/authorize") {
      const q = url.searchParams;
      const target = new URL(q.get("redirect_uri") ?? "/", issuer);
      if (
        !["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) ||
        target.pathname !== "/login/oidc/callback" ||
        q.get("client_id") !== client ||
        q.get("response_type") !== "code" ||
        !q.get("scope")?.split(" ").includes("openid") ||
        q.get("code_challenge_method") !== "S256" ||
        !q.get("code_challenge") ||
        !q.get("nonce") ||
        !q.get("state")
      ) {
        json(400, { error: "invalid_request" });
        return;
      }
      const code = randomUUID();
      codes.set(code, q);
      target.searchParams.set("code", code);
      target.searchParams.set("state", q.get("state") as string);
      res.writeHead(302, { location: target.href }).end();
    } else if (url.pathname === "/token" && req.method === "POST") {
      provider.exchanges++;
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = new URLSearchParams(Buffer.concat(chunks).toString());
      const code = body.get("code") ?? "";
      const flow = codes.get(code);
      codes.delete(code);
      const auth = req.headers.authorization ?? "";
      const credentials = Buffer.from(auth.slice(6), "base64")
        .toString()
        .split(":")
        .map((x) => new URLSearchParams(`v=${x}`).get("v"));
      if (
        !auth.startsWith("Basic ") ||
        credentials.length !== 2 ||
        credentials[0] !== client ||
        credentials[1] !== secret ||
        !flow ||
        body.get("grant_type") !== "authorization_code" ||
        body.get("redirect_uri") !== flow.get("redirect_uri") ||
        createHash("sha256")
          .update(body.get("code_verifier") ?? "")
          .digest("base64url") !== flow.get("code_challenge")
      ) {
        json(400, { error: "invalid_grant" });
        return;
      }
      const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const now = Math.floor(Date.now() / 1000);
      const payload = encode({
        iss: issuer,
        aud: client,
        iat: now,
        exp: now + 300,
        nonce: flow.get("nonce"),
        ...provider.claims,
      });
      const signingInput = `${encode({ alg: "RS256", kid: jwk.kid })}.${payload}`;
      const signature = sign(
        "sha256",
        Buffer.from(signingInput),
        provider.alternateKey ? alternate.privateKey : key.privateKey,
      );
      json(200, {
        access_token: randomUUID(),
        token_type: "Bearer",
        id_token: `${signingInput}.${signature.toString("base64url")}`,
      });
    } else json(404, { error: "not_found" });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  provider.issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  provider.env = {
    AWIKI_OIDC_ISSUER: provider.issuer,
    AWIKI_OIDC_CLIENT_ID: client,
    AWIKI_OIDC_CLIENT_SECRET: secret,
    AWIKI_OIDC_DOMAINS: "example.org=member,staff.example.org=admin,guests.example.org=visitor",
  };
  return provider;
}
