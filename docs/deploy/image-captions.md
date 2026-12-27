# Optional image captions

Set the following variables on every server instance, then restart the servers. The provider must accept OpenAI-compatible chat completions with a base64 image input. Use HTTPS for a hosted endpoint. HTTP is supported on loopback, for example for a model running alongside the server.

```sh
export AWIKI_CAPTIONS='openai-compatible:https://vision.example.com/v1:YOUR-MODEL'
# If the provider requires authentication, supply AWIKI_CAPTIONS_KEY through your secret store.
```

The background worker sends one PNG, JPEG or WebP image (up to 5 MiB) per request, together with a fixed caption prompt. Choose a provider you trust with public image bytes. Eligibility requires a version-linked image with missing alt text in a publicly readable live rendition. Authored descriptions take precedence. The worker checks anonymous read access before each request and again before saving the result. Making the page private suppresses its cached captions.

The rendition API includes generated descriptions in its `data` array. The KB change feed reports their arrival at the same page version, so a mirror can include them on its next sync. Changing the endpoint, model or prompt invalidates the provider cache. Set `AWIKI_CAPTIONS=none` (the default) on every instance and restart to stop provider requests and remove generated descriptions from subsequent API reads and mirror refreshes.

Each request has a 15-second timeout. A failed caption job retries with backoff for up to three attempts. Original pages and their Markdown renditions remain available throughout.
