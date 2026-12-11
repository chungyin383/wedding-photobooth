# Wedding Photobooth

The three Traditional Chinese pages use GitHub Pages for the interface and Supabase for the database, private photo storage and server functions. The deployed Supabase function uses OpenAI to edit guest photos when the booth operator requests an effect. The local prototype uses a mock.

Read [PRODUCT_SPEC.md](PRODUCT_SPEC.md) for the image dimensions, access rules and event workflow.

## Before you begin

You need your own [Supabase account](https://supabase.com/) and a GitHub account/repository; creating a Supabase project requires account registration. Project creation, billing, and deployment require your approval and account access. Never share passwords, the Supabase secret/service-role key, database password or an OpenAI key in chat or commit them to GitHub.

The Supabase **project URL** and **publishable/anon key** are public client settings. They are not the same as the secret/service-role key. The frontend contains no OpenAI key.

## First-time Supabase and GitHub Pages setup

These steps create a new, empty event database; do not apply them to an existing project with data without reviewing the migration. Dashboard labels can change.

1. Sign up at [Supabase](https://supabase.com/), create an organization and a project, choose a region, and save the database password securely. Wait for the project to finish provisioning. In **Connect** or **Project Settings → API Keys**, find the project URL, project reference (the ID in the project URL), and the publishable key (or legacy `anon` key). Do **not** copy a secret/service-role key into the frontend.
2. Push this repository to GitHub. Under repository **Settings → Pages**, choose **GitHub Actions** as the source. The included workflow deploys pushes to `main` and can also be started in **Actions → Deploy GitHub Pages → Run workflow**. The resulting site is normally `https://YOUR-USERNAME.github.io/YOUR-REPOSITORY/`; the site address is also shown in Pages settings.
3. In `public/config.js`, set `supabaseUrl` to the project URL and `supabasePublishableKey` to the publishable/anon key. Leave `useLocalPrototype` as `false`. Commit and push these public values to `main` to redeploy. Open `upload.html`, `booth.html`, and `admin.html` under the site address; the root redirects to the upload page. Create the wedding QR code from the full `upload.html` URL.
4. Install the [Supabase CLI](https://supabase.com/docs/guides/local-development/cli/getting-started). From a terminal in this project folder run:

   ```powershell
   supabase login
   supabase link --project-ref YOUR_PROJECT_REF
   supabase db push
   ```

   The CLI may prompt for the database password. This migration creates the private storage bucket and database tables/functions. Check the target project and migration list before confirming. It does **not** import data from the in-memory prototype.
5. In the Supabase dashboard, go to **Edge Functions → Secrets** and add:

   | Name | Value |
   |---|---|
   | `PASSWORD` | A strong shared booth/admin password, known only to trusted staff |
   | `SESSION_SECRET` | A long random secret, different from the password |
   | `OPENAI_API_KEY` | A key from the OpenAI API project with image-editing access and API billing |
   | `CORS_ORIGIN` | Exact Pages origin, for example `https://YOUR-USERNAME.github.io` (no repository path or trailing slash) |

   Generate a random secret locally with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`, and paste it into the dashboard, not source control. Supabase supplies `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` to Edge Functions automatically. The shared password and signing secret must remain server-only.
6. Deploy from the project folder:

   ```powershell
   supabase functions deploy api --use-api
   ```

   The function configuration disables Supabase's gateway JWT check because this app uses its own distinct, expiring booth/admin bearer sessions. The function itself enforces these roles on every protected route. Do not remove those checks. `--use-api` deploys without requiring local Docker.
7. Wait for the GitHub Actions deployment to finish, open the Pages upload URL, and perform the event checks below. If you see a CORS error, verify the exact `CORS_ORIGIN`, project URL, publishable key and function deployment. Browser sessions last 18 hours and are stored separately per role and browser; anyone with access to that browser may use the session until it expires. Clear browser site data on shared devices after the event.

This deployment and the database migration have not yet been verified against a real Supabase project; perform the checks below before relying on them. If you need help with any setup step, share the error text **without** keys, passwords, session tokens or private photos.

If an admin deletion reports a storage error, the database entry may already be removed even though the private file remains. Check the Edge Function logs for the object path and remove that object from the private bucket in the Supabase dashboard; do not delete print snapshots. Likewise, after a network failure during upload or confirmation, a private orphaned object may need manual cleanup. Investigate before deleting anything.

## Run the original prototype locally

1. Use Node.js 24 or later and run `npm ci`.
2. Copy `.env.example` to `.env.local`, set `PASSWORD` and set `SESSION_SECRET` to a random value, for example generated with `node -p "require('node:crypto').randomBytes(32).toString('base64url')"`. Keep `.env.local` private.
3. Run `npm run dev`, then open `http://localhost:3000/upload`, `/booth` or `/admin`. The prototype uses an in-memory database and storage; restarting it erases the data. This is not the Supabase backend.
4. Run `npm test` for local regression tests, including the Supabase handler against embedded PostgreSQL with simulated Storage and OpenAI. `npm run build` produces the static site in `dist/site`. The database test in `supabase/tests/database.test.sql` requires a local Supabase stack and must **not** be run on the event database: PostgreSQL sequence changes are not rolled back by its test transaction.

## Event checks

Before the event, test the deployed system on the actual phone, iPads and printer:

1. Upload a photo, generate A and B, and return to A: the stored A should appear immediately. Refresh while an effect is pending and check that it finishes.
2. Confirm only B. In admin, verify the queue contains B but not A; **進階工具 → 相片管理** must list the original and both effects, including any pending effects.
3. Cancel a deletion and check that nothing changes. Delete B and verify that its print and combined JPEG disappear while the original and A remain. Regenerate B and confirm a fresh print. Deleting the original alone preserves existing prints.
4. Download the JPEG and compare it with the booth preview. Print a test on the Canon SELPHY CP1500 using Postcard/P Size (100 × 148 mm) and Borderless. Both image panels must fill the page edge to edge.
5. Verify booth credentials cannot call admin routes and vice versa. The *same* password can sign in to either role, so anyone who knows it can also enter admin. Give it only to trusted staff.

The images are private, but the QR upload page is public. Tell guests how their photos will be used and retained; monitor Supabase storage and bandwidth, and delete event data when it is no longer needed. Check Supabase plan limits and project availability before the event.

## OpenAI generation

The default effects are watercolor (A), retro pop art (B), and black-and-white film (C), using GPT Image 2.5 Flare at low quality. In Admin, open **進階工具 → AI 效果設定** to rename, add, disable or restore effects and save a separate prompt, OpenAI model and Low / Medium / High quality setting for each effect. An effect keeps its letter when renamed. Guests can still print existing photos that used a disabled effect. Saved settings apply to new generations and survive a photo booth reset. Supabase claims each effect before calling the OpenAI Image Edit API with the selected photo. The booth displays progress until the stored JPEG is available. If generation fails, review the Edge Function log for the upstream status, error code and request ID. Staff can download the original and upload an effect through **進階工具 → 相片管理**.

The booth requests up to three intermediate previews. Set the Supabase secret `OPENAI_STREAM_PREVIEWS=false` to turn streaming previews off. These previews are shown during generation and only the final JPEG is saved. The booth can still poll for completion after leaving the live preview. OpenAI bills additional output tokens for previews it emits.

Check the [OpenAI API supported locations](https://help.openai.com/en/articles/7947663-chatgpt-and-openai-api-supported-countries-and-territories) when planning where to use the booth.


## Wedding-day controls

- The page mastheads use `public/wedding-masthead.webp`. If replacing the banner for another event, update the image dimensions and alt text in the page templates.
- In Admin, open **進階工具 → 上載模式** to switch between AI and emergency direct printing. The QR URL stays the same. Direct uploads create X-prefixed jobs at 1181 × 1748 px. Existing jobs stay available. Returning guests can find their codes on the upload page. A reset invalidates the browser's saved codes.
- Use **進階工具 → 批量匯出 ZIP** to save originals, all completed effects, and print snapshots. Desktop Chrome or Edge can stream a large ZIP directly to disk. Other browsers use an in-memory download capped at 128 MiB. The ZIP includes a text report if a photo could not be retrieved.
- Open **進階工具 → 清空相片亭資料** to check database and private photo storage usage without starting a reset.
