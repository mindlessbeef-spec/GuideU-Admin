# GuideU walking-route Worker

This is a new, standalone Cloudflare Worker. It does not replace or modify
`cloudflare-account-manager-worker.js` or `wrangler-account-manager.toml`.

The Android app sends only the current origin and the office destination to
`POST /route`, authenticated with a Firebase ID token. The Worker verifies the
token against the GuideU Firebase project, applies a per-user Cloudflare rate
limit, and forwards the coordinates to the OpenRouteService `foot-walking`
profile. It returns GeoJSON route coordinates, provider distance, and provider
duration. It does not store or log coordinates.

## Configure and deploy

From this directory, set the two secrets interactively; do not put their values
in files or source control:

```powershell
npx wrangler secret put ORS_API_KEY --config wrangler.toml
npx wrangler secret put FIREBASE_API_KEY --config wrangler.toml
npx wrangler deploy --config wrangler.toml
```

The rate-limit binding in `wrangler.toml` limits each Firebase UID to 20 route
requests per minute per Cloudflare location. Cloudflare documents this binding
as approximate, not a strict global quota.

After deployment, set the Android app's full HTTPS route URL when building:

```powershell
.\gradlew.bat :app:assembleDebug "-PguideuRoutingWorkerUrl=https://guideu-routing.<your-workers-subdomain>.workers.dev/route"
```

Alternatively, set `GUIDEU_ROUTING_WORKER_URL` in the build environment. The
URL is not a secret. The ORS API key must remain a Worker secret.

## Local test

```powershell
npm test
```
