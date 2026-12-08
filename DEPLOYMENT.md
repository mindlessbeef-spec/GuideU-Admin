# GuideU Admin deployment

## GitHub Pages

The GitHub Actions workflow publishes the admin page and only its required
browser files. It runs on pushes to `main` and can also be started manually.
In the repository settings, set **Pages → Build and deployment → Source** to
**GitHub Actions**.

The workflow maps `index (4).html` to the required `index.html` Pages entry
point. It does not publish Worker source, Firebase rules, or local Wrangler
state.

## Production service configuration

The configured site origin is `https://mindlessbeef-spec.github.io`.

1. In Firebase Authentication, add `mindlessbeef-spec.github.io` to the
   authorized domains.
2. Deploy the account-manager and Cloudinary Workers after confirming their
   `ALLOWED_ORIGINS` values in `wrangler-account-manager.toml` and
   `wrangler-cloudinary.toml`. Both are set to the exact production origin.
   Confirm the Cloudflare account's `workers.dev` subdomain matches the Worker
   URLs in `guideu-data.js`; if it differs, update those URLs before deploying.
3. Before deploying, ensure the account-manager Worker has its
   `GOOGLE_SERVICE_ACCOUNT_JSON` secret and the Cloudinary Worker has its
   `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` secrets. For example:

   ```powershell
   npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_JSON --config wrangler-account-manager.toml
   npx wrangler secret put CLOUDINARY_API_KEY --config wrangler-cloudinary.toml
   npx wrangler secret put CLOUDINARY_API_SECRET --config wrangler-cloudinary.toml
   npx wrangler deploy --config wrangler-account-manager.toml
   npx wrangler deploy --config wrangler-cloudinary.toml
   ```

   If these secrets are already configured in Cloudflare, do not overwrite
   them; deploy the updated Worker code with those existing secrets retained.
4. Keep service-account JSON, Cloudinary API credentials, and other private
   values in Cloudflare Worker secrets. Do not put them in the repository or
   the GitHub Pages artifact.
5. After deployment, sign in and verify account management and office-photo
   upload/deletion; these features depend on the separately deployed Workers.

Firebase's browser API key and project identifiers in `firebase-config.js` are
client configuration, not substitutes for Firebase Authentication or Firestore
security rules. Restrict the API key to the required Firebase APIs and site
referrers in Google Cloud.
