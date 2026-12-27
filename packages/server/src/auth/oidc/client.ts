import * as oidc from "openid-client";
import { allowedUrl, type OidcSettings, validDomain } from "./settings.js";

/** Errors crossing the provider boundary contain only a local HTTP status. */
export class LoginFailure extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 503) {
    super("OpenID Connect sign-in failed.");
  }
}

export class OidcClient {
  private configuration: Promise<oidc.Configuration> | undefined;
  constructor(private readonly settings: OidcSettings) {}

  private config() {
    if (!this.configuration)
      this.configuration = this.discover().catch(() => {
        this.configuration = undefined;
        throw new LoginFailure(503);
      });
    return this.configuration;
  }

  private async discover() {
    const { issuer, clientId, secret } = this.settings;
    const url = new URL(issuer);
    const basic = oidc.ClientSecretBasic(secret);
    const post = oidc.ClientSecretPost(secret);
    const clientAuth: oidc.ClientAuth = (server, client, body, headers) => {
      const methods = server.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
      if (methods.includes("client_secret_basic")) return basic(server, client, body, headers);
      if (methods.includes("client_secret_post")) return post(server, client, body, headers);
      throw new LoginFailure(503);
    };
    const permitted = (endpoint: string) =>
      allowedUrl(endpoint) && (url.protocol === "http:" || new URL(endpoint).protocol === "https:");
    const config = await oidc.discovery(
      url,
      clientId,
      { client_secret: secret, [oidc.clockTolerance]: 0 },
      clientAuth,
      {
        timeout: 8,
        execute: [
          oidc.enableNonRepudiationChecks,
          ...(url.protocol === "http:" ? [oidc.allowInsecureRequests] : []),
        ],
        [oidc.customFetch]: async (target, options) => {
          if (!permitted(target)) throw new LoginFailure(503);
          try {
            const res = await fetch(target, {
              ...options,
              body:
                options.body instanceof Uint8Array
                  ? new Uint8Array(options.body)
                  : (options.body ?? null),
              redirect: "error",
            });
            if (res.status >= 500 || res.status === 429) {
              await res.body?.cancel();
              throw new LoginFailure(503);
            }
            return res;
          } catch {
            throw new LoginFailure(503);
          }
        },
      },
    );
    const metadata = config.serverMetadata();
    if (
      metadata.issuer !== issuer ||
      ![metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri].every(
        (x) => x && permitted(x),
      )
    )
      throw new LoginFailure(503);
    return config;
  }

  async authorize(callback: string) {
    const config = await this.config();
    const state = oidc.randomState(),
      nonce = oidc.randomNonce(),
      verifier = oidc.randomPKCECodeVerifier();
    const location = oidc.buildAuthorizationUrl(config, {
      scope: "openid email",
      response_type: "code",
      redirect_uri: callback,
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: "S256",
    });
    return { state, nonce, verifier, location };
  }

  async exchange(callback: URL, checks: { state: string; nonce: string; verifier: string }) {
    const config = await this.config();
    try {
      const tokens = await oidc.authorizationCodeGrant(config, callback, {
        expectedNonce: checks.nonce,
        expectedState: checks.state,
        pkceCodeVerifier: checks.verifier,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (
        !claims ||
        claims.iss !== this.settings.issuer ||
        !claims.sub ||
        claims.sub.length > 255 ||
        claims.email_verified !== true ||
        typeof claims.email !== "string" ||
        claims.email.length > 254
      )
        throw new LoginFailure(401);
      const parts = claims.email.split("@");
      const local = parts[0];
      const domain = parts[1]?.toLowerCase();
      if (
        parts.length !== 2 ||
        !local ||
        !domain ||
        !validDomain(domain) ||
        local.length > 64 ||
        !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local)
      )
        throw new LoginFailure(401);
      const role = this.settings.domains.get(domain);
      if (!role) throw new LoginFailure(403);
      return {
        issuer: this.settings.issuer,
        subject: claims.sub,
        email: `${local}@${domain}`,
        role,
      };
    } catch (err) {
      if (err instanceof LoginFailure) throw err;
      if (
        (err instanceof oidc.ResponseBodyError || err instanceof oidc.AuthorizationResponseError) &&
        (err.error === "temporarily_unavailable" || err.error === "server_error")
      )
        throw new LoginFailure(503);
      if (err instanceof oidc.ClientError && err.cause instanceof LoginFailure) throw err.cause;
      throw new LoginFailure(401);
    }
  }
}
