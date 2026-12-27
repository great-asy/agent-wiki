import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { oidcAccount } from "../auth/oidc/account.js";
import { LoginFailure, OidcClient } from "../auth/oidc/client.js";
import { appOrigin, secureCookies } from "../config.js";
import { setSessionCookie } from "../http/auth.js";
import type { AppDeps, AppEnv } from "../http/env.js";
import { htmlPage } from "../http/html.js";
import { hashSecret, randomSecret } from "../store/secrets.js";
import { createSession, deleteSession } from "../store/sessions.js";
import { readCtx, transaction } from "../store/tx.js";
import { safeNext } from "./login-pages.js";

const path = "/login/oidc";
const cookieName = "awiki_oidc";
const ttl = 600;

function errorPage(c: Context, error: unknown) {
  const status = error instanceof LoginFailure ? error.status : 503;
  const message = {
    400: "This sign-in request is invalid or expired.",
    401: "The provider could not verify this sign-in.",
    403: "This account cannot sign in.",
    404: "OpenID Connect sign-in is unavailable.",
    409: "An administrator must review this account before sign-in.",
    503: "The sign-in service is temporarily unavailable.",
  }[status];
  const response = htmlPage(
    c,
    "Sign-in unsuccessful",
    `<h1>Sign-in unsuccessful</h1><p>${message}</p><p><a href="/login">Return to sign-in</a></p>`,
    status,
  );
  response.headers.set("Referrer-Policy", "no-referrer");
  return response;
}

export function oidcRoutes(app: Hono<AppEnv>, deps: AppDeps) {
  const settings = deps.config.oidc;
  const client = settings ? new OidcClient(settings) : null;
  const callback = new URL(`${path}/callback`, appOrigin(deps.config));
  const cookieOptions = {
    path,
    secure: secureCookies(deps.config),
    httpOnly: true,
    sameSite: "Lax" as const,
  };
  app.use(`${path}*`, async (c, next) => {
    c.header("Cache-Control", "no-store");
    c.header("Referrer-Policy", "no-referrer");
    await next();
  });
  app.get(path, async (c) => {
    if (!client || !settings) return errorPage(c, new LoginFailure(404));
    try {
      const flow = await client.authorize(callback.href);
      const browser = randomSecret();
      const ctx = readCtx(deps.db, deps.clock);
      const now = ctx.now();
      await ctx.q
        .insertInto("oidc_logins")
        .values({
          state_hash: hashSecret(flow.state),
          browser_hash: hashSecret(browser),
          issuer: settings.issuer,
          client_id: settings.clientId,
          nonce: flow.nonce,
          verifier: flow.verifier,
          next_path: safeNext(c.req.query("next")),
          created_at: now,
          expires_at: now + ttl * 1000,
        })
        .execute();
      setCookie(c, cookieName, browser, { ...cookieOptions, maxAge: ttl });
      return c.redirect(flow.location.href, 303);
    } catch (err) {
      return errorPage(c, err);
    }
  });
  app.get(`${path}/callback`, async (c) => {
    if (!client || !settings) return errorPage(c, new LoginFailure(404));
    try {
      const url = new URL(callback);
      url.search = new URL(c.req.url).search;
      const states = url.searchParams.getAll("state");
      const state = states[0];
      const browser = getCookie(c, cookieName);
      if (states.length !== 1 || !state || !browser) throw new LoginFailure(400);
      const ctx = readCtx(deps.db, deps.clock);
      const flow = await ctx.q
        .deleteFrom("oidc_logins")
        .where("state_hash", "=", hashSecret(state))
        .where("browser_hash", "=", hashSecret(browser))
        .where("issuer", "=", settings.issuer)
        .where("client_id", "=", settings.clientId)
        .where("expires_at", ">", ctx.now())
        .returningAll()
        .executeTakeFirst();
      if (!flow) throw new LoginFailure(400);
      deleteCookie(c, cookieName, cookieOptions);
      const identity = await client.exchange(url, {
        state,
        nonce: flow.nonce,
        verifier: flow.verifier,
      });
      const previous = c.get("auth").session;
      const session = await transaction(
        deps.db,
        async (tx) => {
          const user = await oidcAccount(tx, identity);
          if (previous) await deleteSession(tx, previous.id);
          return createSession(tx, user, c.req.header("User-Agent") ?? null);
        },
        deps.clock,
      );
      setSessionCookie(c, deps.config, session.secret);
      return c.redirect(safeNext(flow.next_path), 303);
    } catch (err) {
      return errorPage(c, err);
    }
  });
}
