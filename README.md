# Wedding Photobooth

This bundle contains the runnable prototype and the agreed [production spec](PRODUCT_SPEC.md). The production frontend target is GitHub Pages, with Supabase for the backend.

## Run locally

1. Use Node.js 24 or later. The local prototype has no npm dependencies.
2. Copy `.env.example` to `.env.local`. Set `PASSWORD` for both booth and admin access. Set `SESSION_SECRET` to a random value, for example with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`. Anyone who knows `PASSWORD` can sign in as admin; the two roles still use separate sessions.
3. Run `npm run dev`. Open the paths below on `http://localhost:3000`. Data lives in memory during local development.
4. Run `npm test` for crop geometry, permissions, effect reuse, print confirmation and staff deletion.

| Path | Purpose |
|---|---|
| `/upload` | Guest crop and upload |
| `/booth` | iPad effect generation, preview and print confirmation |
| `/admin` | Staff queue and advanced photo management |

The prototype simulates a 30-second provider response by storing a mock image and its ready time. It uses a copy of the input image for every effect. The code includes a local Worker-compatible server and SQLite adapter so all three pages can be tested together.

## Continue in VS Code

Open the extracted folder and give Copilot this prompt:

> Read PRODUCT_SPEC.md and .github/copilot-instructions.md. Use the files in public/ as the working UI reference. Port the three static pages to GitHub Pages and implement the backend in Supabase. Start with the existing mock flow and preserve the exact image layout, cache and print semantics. Verify the event workflow before replacing the mock with OpenAI.

`worker.js` and `auth.js` show the prototype routes and role checks. `drizzle/` contains the prototype SQLite schema. Use it as a reference when creating the Postgres migration. The ZIP contains configuration key names and source code.
