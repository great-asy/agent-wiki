# OpenID Connect sign-in

Register a confidential web client with your provider. Enable the authorization code grant, PKCE S256 and the `openid email` scopes. Register the exact redirect URI `https://wiki.example.org/login/oidc/callback` using your configured app origin. The provider must publish discovery metadata and a signing key set and return a signed ID token containing a stable subject, an email address and the Boolean claim `email_verified: true`.

Supply the following environment settings to every server replica. Store the client secret in your deployment secret manager.

```sh
export AWIKI_PUBLIC_URL='https://wiki.example.org'
export AWIKI_OIDC_ISSUER='https://id.example.org/tenant'
export AWIKI_OIDC_CLIENT_ID='agent-wiki'
export AWIKI_OIDC_DOMAINS='staff.example.org=member,reviewers.example.org=visitor'
# Set AWIKI_OIDC_CLIENT_SECRET from your secret store.
export AWIKI_SIGNUP=invite
```

Copy the issuer exactly as published, including any path or trailing slash. Use HTTPS for the issuer, endpoints and app origin. Local testing also supports loopback HTTP. Make sure your edge and access logs omit query strings, authorization headers and cookies. Session and flow data live in the shared database. Synchronise server clocks. Register the same issuer, client and domain mapping on every replica.

Restart the replicas and choose **Continue with OpenID Connect** on `/login`. The default `invite` mode keeps password sign-in available. `awiki login <url>` uses the same browser sign-in and then shows the CLI approval screen. Review the code, client and scopes before approving. Local logout ends the wiki session. The provider session and previously issued wiki API tokens have their own lifetimes.

**Roles.** The map matches the entire verified email domain, ignoring case, on every sign-in. An `admin` mapping gives every verified account from that domain deployment-wide administrative privileges. Unlisted domains and disabled accounts are denied. Changing a binding's verified email or role keeps the local account ID, handle and personal space.

## Migrating an existing account

A first-time provider user normally receives a fresh local account and personal space. If its verified email is already registered, sign-in stops with a conflict. An existing handle alone also grants no ownership of that account.

1. Back up the database. Stop sign-in traffic while changing identity bindings.
2. Independently confirm the exact issuer and stable subject from your provider's administrative records. Confirm the intended local user ID with its owner and review the role the verified domain will grant.
3. Using a database administration client, look up the local user and inspect `oidc_identities` for both the subject and the user ID. Insert the verified values in a transaction using bound parameters. The example uses PostgreSQL parameter notation. On SQLite, use your client's placeholders. On PostgreSQL qualify the actual schema or set the appropriate search path for this administration session.

   ```sql
   INSERT INTO oidc_identities (issuer, subject, user_id, created_at)
   VALUES ($1, $2, $3, $4);
   ```

   Bind the issuer, subject, local user ID and current Unix time in milliseconds. A uniqueness conflict requires reviewing the existing binding. Resume traffic, sign in and check the local user ID, handle, role and page ownership before proceeding.
4. After testing an administrator account, set `AWIKI_SIGNUP=oidc-only` and restart to block password login and invite acceptance. Existing browser sessions and API tokens retain their normal expiry and revocation behavior.

## Recovery

With console access, restore `AWIKI_SIGNUP=invite` and restart. Sign in with a known local administrator password. If necessary, temporarily set `AWIKI_BOOTSTRAP_ADMIN` to a fresh handle and use the one-time password from startup. Remove the bootstrap setting afterwards. An existing handle's password is left intact. To disable OIDC entirely, remove the four OIDC environment variables from every replica.
