# Two replicas with PostgreSQL and S3

[Compose](compose.yaml) builds two copies of the checked-out server. [Nginx](nginx.conf) balances both the app and content origins across them. Every request can reach either replica, including a reconnecting SSE client. Only Nginx publishes host ports.

## Prepare shared services

Use one PostgreSQL database reachable from both containers, one private S3-compatible bucket, and one signing key for both replicas. The database role must own the dedicated schema or be able to create it. A transaction pooler can handle normal queries. Set `AWIKI_DATABASE_DIRECT_URL` to a direct or session-mode connection for migrations and each replica's event listener. The production server needs bucket listing and object read/write access under its prefix.

From the repository root, export the following values in your shell. Replace the example URLs and obtain credentials from your secret store. The blob URL can include an S3-compatible endpoint and region as shown in [§18.2](../../design/18-operations.md). Addresses must be reachable from the containers.

```sh
export AWIKI_DATABASE_URL='postgresql://USER:PASSWORD@HOST:5432/DB'
export AWIKI_DATABASE_SCHEMA=awiki
export AWIKI_BLOBS='s3://YOUR-PRIVATE-BUCKET/awiki?region=us-east-1'
export AWIKI_S3_ACCESS_KEY_ID='YOUR-ACCESS-KEY'
export AWIKI_S3_SECRET_ACCESS_KEY='YOUR-SECRET-KEY'
# Generate once on initial installation and persist this value in your secret store.
export AWIKI_PASS_KEY="$(openssl rand -hex 32)"
```

For shared browser and CLI sign-in through an identity provider, export the settings in the [OpenID Connect guide](../oidc.md). The Compose profile passes them to both replicas.

## Start and sign in

```sh
docker compose -f docs/deploy/scale/compose.yaml up -d --build
docker compose -f docs/deploy/scale/compose.yaml ps
curl -fsS http://localhost:7420/api/v1/ready
docker compose -f docs/deploy/scale/compose.yaml logs wiki-a
awiki login http://localhost:7420
```

Sign in as `admin` with the one-time password printed by `wiki-a` and approve the CLI sign-in. The first replica handles bootstrap. The application runs at `http://localhost:7420` and serves page content from `http://127.0.0.1:7421`. The example binds both origins to loopback. For an internet deployment, terminate TLS on your edge and set the shared public and content URLs to the actual HTTPS origins on separate sites. Set `AWIKI_TRUST_PROXY` to match your forwarding chain, and configure the edge to stream SSE without buffering.

Both replicas store metadata, credentials and the ordered event log in the same schema. They read immutable body bytes from the same S3 prefix and verify content passes with the same key. PostgreSQL wakes a waiting stream on either replica. After a connection closes, the client sends its last event ID to resume from the durable log. Nginx keeps idle SSE connections open beyond the server's 25-second keep-alive interval.

```sh
docker compose -f docs/deploy/scale/compose.yaml stop wiki-b
curl -fsS http://localhost:7420/api/v1/ready
docker compose -f docs/deploy/scale/compose.yaml start wiki-b
docker compose -f docs/deploy/scale/compose.yaml down
```

If you recreate a backend container and its IP changes, reload Nginx after the backend becomes ready. Compose shutdown leaves the external database and bucket in place. The [acceptance smoke test](../../acceptance.md#v05-acceptance-two-server-instances) exercises failover against isolated data.
