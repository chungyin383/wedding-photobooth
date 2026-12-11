# Wedding Photobooth production spec

## Screens

| Page | Access | Workflow |
|---|---|---|
| `/upload` | Printed wedding QR code | Choose a photo, crop and zoom it, submit it and receive a three-digit number such as `003`, or a print code such as `X003` in direct mode. |
| `/booth` | Shared booth password, entered once on each iPad | Enter `003`, see the original, choose Effect A, B or C, generate a preview, and confirm a print. The success screen returns to lookup after 150 seconds or when the guest taps 完成. |
| `/admin` | Shared booth and staff password | Pending prints first. Search by photo or print code, sort by upload time or code, download JPEG, print manually and mark as printed. Staff may return a job to pending. |

Use written Traditional Chinese and preserve the prototype's iPad portrait and landscape layouts. The initial effects are named `效果 A`, `效果 B` and `效果 C`. Admin can rename those effects, add others, and disable or restore them. Effect letters remain stable. Disabled effects remain available for photos where the result already exists. Guests at the iPads may look up any valid photo number. Guest uploads require no account or claim code.

## Image pipeline

1. Crop the uploaded photo to **1181 × 874 px**. Use that aspect ratio in the crop UI. Calculate the quality of the selected crop from the native pixels before upscaling. Accept full-resolution crops, warn below the target, and block a native crop narrower than 800 px at this aspect ratio, roughly 800 × 593. Emergency direct printing instead uses the full 1181 × 1748 px crop and sends it straight to the print queue.
2. Request an effect image targeting **1181 × 874 px**. The mock returns an image after about 30 seconds. Its visual appearance is immaterial. For the later OpenAI integration, request the target size where supported or the closest supported dimensions.
3. Scale to cover and centre-crop the returned image to **1181 × 874 px**. Apply the same fill behaviour to older originals of a different ratio.
4. Draw the original at the top and the effect at the bottom of a **1181 × 1748 px** canvas. The split is at row 874. Both images fill their panel edge to edge. The canvas determines the final dimensions. Preview and download use the same JPEG bytes. Staff select Postcard / P Size (100 × 148 mm) and Borderless on the Canon SELPHY CP1500 with RP-108.

## Effect storage and print queue

- Store all uploaded originals and every generated effect, including effects that never get printed. In this flow an uploaded original is the guest's cropped upload.
- Allocate upload numbers atomically, starting at `001`, and never reuse an issued number during the event. Use an internal ID for database and file references.
- For `003`, effect A is `A003` and effect B is `B003`. Before calling the mock or real provider, look up the pair of upload and effect. Return the stored result if ready or join the existing job if pending. Use a database uniqueness constraint and claim a job atomically before issuing a billable provider request.
- Example. A guest generates A and B, returns to A, and confirms only B. A appears immediately on revisit. Admin's print queue contains only `B003`. Photo management lists both effects.
- Guests have no regenerate action for a stored effect. Uploading the same file again creates a new code and allows new effects. An explicit staff deletion clears the stored effect and lets the booth generate it again if the original is available.
- Confirmation creates at most one print record per code. The print JPEG is its own snapshot. Deleting an original preserves existing prints. Deleting an effect removes its combined JPEG and matching print record, pending or printed.

## Production stack and access

- **GitHub Pages** hosts static HTML, CSS and JavaScript. Support project-page base paths and use relative frontend asset links. GitHub Pages serves the page shell. Server-only work goes through **Supabase Edge Functions** with **Supabase Postgres and private Storage**.
- Keep the guest upload page open. Use one shared password for booth and admin, checked by the backend. Anyone who knows it can sign in as either role; the password does not restrict admin access to staff. Retain separate expiring role sessions. Every protected backend route, including media reads and deletes, checks the role. Displaying a static admin shell confers no permissions. Keep the password and the OpenAI key in backend secrets. Allow CORS from the deployed frontend origin and use short-lived file links issued by the backend.
- Booth access permits original lookup, effect requests, previews and print confirmation. Admin access permits list, download, status change, and media management. Guest access permits upload. Password attempts do not have a rate limit for this event.
- Use Supabase-backed generation records and an Edge Function as the provider interface. Let the iPad poll the job status. The local mock exposes its result after a simulated delay. In production, persist OpenAI job progress and results independently of the iPad session, handle provider timeouts, and keep recovery on Supabase. Keep canvas crop and composition in the frontend.

## Staff troubleshooting

On the admin page, open **進階工具 → 相片管理**. Show **上載原相** and **已生成效果** separately, including effects in progress. Allow individual deletion with an explicit confirmation. A deleted original disappears from booth lookup. An effect can be regenerated after a staff member deletes it. Keep other effects and their prints intact.

## Suggested implementation order

1. Open the runnable prototype and review all three screens. Port the frontend to GitHub Pages and replace the prototype's worker routes with Supabase Functions, Postgres and private Storage.
2. Verify the mock end to end. Upload on a phone, generate A and B on iPads, revisit A, confirm only B, download the exact JPEG and make a borderless test print. Verify role checks and confirm a cancelled delete changes nothing.
3. Swap in the OpenAI provider. Test concurrent calls for the same code, refresh during a pending effect, a failed provider request, and staff cleanup on the actual event devices.
