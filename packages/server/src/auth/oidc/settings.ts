import { USER_ROLES, type UserRole } from "@awiki/core";

export interface OidcSettings {
  issuer: string;
  clientId: string;
  secret: string;
  domains: Map<string, UserRole>;
}

export function allowedUrl(raw: string) {
  const u = new URL(raw);
  return (
    !u.username &&
    !u.password &&
    !u.hash &&
    (u.protocol === "https:" ||
      (u.protocol === "http:" && /^(?:localhost|127(?:\.\d+){3}|\[::1\])$/.test(u.hostname)))
  );
}

export function validDomain(s: string) {
  return (
    s.length <= 253 &&
    s.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
  );
}

export function oidcSettings(env: Record<string, string | undefined>): OidcSettings | null {
  const {
    AWIKI_OIDC_ISSUER: issuer,
    AWIKI_OIDC_CLIENT_ID: clientId,
    AWIKI_OIDC_CLIENT_SECRET: secret,
    AWIKI_OIDC_DOMAINS: map,
  } = env;
  if ([issuer, clientId, secret, map].every((x) => x === undefined)) return null;
  if (!issuer || !clientId?.trim() || !secret?.trim() || !map?.trim())
    throw new Error("Configure the OIDC issuer, client ID, secret and domains together.");
  let valid = false;
  try {
    valid = allowedUrl(issuer) && !new URL(issuer).search && !/[\s\\?#]/.test(issuer);
  } catch {}
  if (!valid)
    throw new Error(
      "OIDC issuer must be an HTTPS URL (HTTP on loopback) without credentials, query or fragment.",
    );
  const domains = new Map<string, UserRole>();
  for (const item of map.split(",")) {
    const [domain, role, ...rest] = item
      .toLowerCase()
      .split("=")
      .map((s) => s.trim());
    if (
      !domain ||
      !validDomain(domain) ||
      !USER_ROLES.includes(role as UserRole) ||
      rest.length ||
      domains.has(domain)
    )
      throw new Error("AWIKI_OIDC_DOMAINS requires unique exact domain=role mappings.");
    domains.set(domain, role as UserRole);
  }
  return { issuer, clientId, secret, domains };
}
