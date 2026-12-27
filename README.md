# KWIGZ Website

Static marketing site for KWIGZ nicotine vending partnerships, plus a Node
server that captures leads and powers the admin dashboard.

## Run locally

```bash
npm ci
ADMIN_PASSWORD=yourpassword node server/leads-server.js
# or: copy .env.example → .env, fill it in, then `npm run dev` (loads .env)
# site:   http://localhost:8000
# admin:  http://localhost:8000/admin
```

Without `ADMIN_PASSWORD` the dashboard still works, but only from localhost.
Use a unique production password of at least 24 characters. Never commit a
password or collected data. Run `npm run check` and `npm test` before deploying.
Tests use an isolated temporary data directory; they never edit your leads.

## Going live on Render (recommended)

The site is currently published from GitHub Pages (`CNAME` → kwigz.com). GitHub
Pages can't run the lead server. Forms show an explicit retry/direct-email
message until a working API is connected. To capture leads, host everything on Render:

1. Push this repo to GitHub (don't commit `server/data/` — it's git-ignored).
2. In Render: **New → Blueprint**, pick the repo. `render.yaml` sets up one
   web service with a 1 GB **persistent disk** mounted at `/data`.
   You'll be prompted for `ADMIN_PASSWORD` — use a unique password of at least
   24 characters. Production startup refuses a missing or weak password.
3. Use the actual service URL Render provides to open `/healthz`, then `/admin`
   to sign in. Submit a test lead and verify it survives a redeploy before
   changing DNS. The Blueprint uses Node 22 and Arizona time for campaign dates.
4. Point the domain at Render: in the service's **Settings → Custom Domains**
   add `kwigz.com` and `www.kwigz.com`, then update DNS at your registrar as
   Render instructs (A/ALIAS for apex, CNAME for www). Render issues SSL
   automatically. Finally disable GitHub Pages for the repo (Settings → Pages →
   None) so there aren't two copies of the site.

**Why a persistent disk?** Render's default filesystem is wiped on every deploy
and restart. Leads live in files, so they need the disk. Disks require a paid
instance (Starter, ~$7/mo) plus ~$0.25/GB for the disk.

**Keep GitHub Pages instead?** You can host just the API on Render and leave the
site where it is: deploy the same Blueprint, then add before `script.js` on
every page:

```html
<script>window.KWIGZ_LEADS_ENDPOINT = 'https://kwigz-website.onrender.com/api/leads';</script>
```

The admin dashboard would then live at the Render URL.

## Where leads go

Every form on the site (`See If You Qualify` business + advertiser flows, and
the contact page) POSTs to `/api/leads`. Each lead is appended to:

| File | Purpose |
|---|---|
| `DATA_DIR/leads.jsonl` | one JSON object per line — the full record |
| `DATA_DIR/leads.csv` | spreadsheet-friendly export (also downloadable from `/admin`) |
| `DATA_DIR/lead-meta.json` | status (new / contacted / won / lost) + your notes per lead |
| `DATA_DIR/campaigns.json` | advertiser campaigns created in `/admin` |
| `DATA_DIR/qr-tracking.sqlite` | QR links and scan events |
| `DATA_DIR/uploads/` | advertiser banner images |
| `DATA_DIR/prospects.json` | outbound prospects found with Clay (see *Prospecting*) |
| `DATA_DIR/prospect-runs.json`, `prospect-excluded.json`, `logos/`, `art/` | lead-search history, businesses ruled out, cached logos, AI banner art |
| `DATA_DIR/prospect-imports.json`, `imports/` | manual list imports and the original uploaded files |

`DATA_DIR` defaults to `server/data/` locally and `/data` on Render.

Nothing is emailed automatically yet. If a submission cannot be saved, its form
remains visible with an explicit retry/direct-email message. Success is displayed
only after the server confirms storage.

Export leads regularly and back up the entire persistent data directory using
Render's disk snapshot/backup facilities. A persistent disk is not an offsite backup.

## Admin dashboard (`/admin`)

Password-protected, single-page, no build step. Four pages:

- **Machines** — the main screen. Machines are listed on the left (slots used,
  live revenue, open units); pick one and the right panel shows its advertisers
  as numbered slot cards, one per ad category: advertiser, budget, rotation
  units, a progress bar for the campaign (green live, amber pending, red when
  ≤ 7 days remain), payment / creative badges, and the next action right on the
  card (*Send pay link / Mark paid → Approve creative → Activate → Renew / End*).
  Open slots have **Book advertiser**. Chips filter the grid (*All · Live ·
  Pending · Open · Needs attention*), **Slots / Timeline** toggles a month
  calendar of all campaigns, and past / cancelled campaigns sit in a collapsible
  table underneath. **+ Book advertiser** opens the campaign form, which has a
  *From a lead* picker that fills in the business from your Leads list and links
  the two (`campaign.prospectId` / `prospect.campaignId`).
- **Leads** — one centralized list with three segments: **Advertisers**,
  **Machine locations** (venues to put a machine in) and **Website inbound**
  (form submissions). Every row has tick-boxes for the points of contact —
  **Email · Text · LinkedIn · Call · Visit** — a follow-up date and a status
  dropdown. Tick a box to log that touch (the follow-up reminder sets itself);
  untick to clear its contacted status without deleting history. The ↗ next to Email / Text / LinkedIn opens your mail app /
  Messages / their profile with the draft filled in and ticks the box for you.
  Click a row for the full detail: editable company / venue fields, extra emails
  and numbers, decision-makers, notes, history, and *Won → Book campaign* /
  *Machine placed*. Advertiser details include personalized ad previews, example
  ads, one saved script, and selectable templates. Company-field review
  checkboxes are saved separately from contacted-channel checkboxes and do not
  log outreach.
  Advertiser company details put the business, phone, email and website first;
  use the + dropdowns beside phone, email and Social media to manage additional
  numbers, email addresses and profiles.
  The lead header also has independent outcome labels (called with no answer,
  left voicemail, left message, DM with no answer, and maybe). Filter by one
  outcome at a time; these labels do not log a touch or schedule a follow-up.
  On mobile, advertiser details start with company information, distance,
  personalized ad previews and script, followed by horizontally scrolling
  outcome and outreach checklists.
   The directions card lists every machine without changing the lead's assigned
   machine. Choose a machine to open its route in Google Maps. When the lead and
   machines have saved coordinates, known straight-line distances are listed
   nearest first; machines without a known distance appear afterward. Driving
   distances can differ, and addresses alone are not converted to coordinates.
   Without distances, the initial selection uses a unique city or state match, or
   the assigned machine when it does not conflict with the lead's state.
  Business searches use the city and state in the address or lead fields;
  approximate street addresses use the business name and location in Maps.
  Enter or correct the lead's state under Company, or import a State column.
   Coordinates are still needed to determine which town or machine is actually
   closest. See *Leads page · filters* below.
  The **Find** buttons next to contact fields check the lead's saved business
  website for published email, phone, structured address and social profile
  information. Review the value and source before saving; existing values are
  not replaced without confirmation. Address results may belong to another
  branch. The adjacent **Search** button opens a Google search when a website
  is missing or yields no result. Website and Maps links themselves are found
  through search, not inferred. No email addresses are guessed, and some sites
  block automated access or do not publish their contact information.
- **Import** — a step-by-step import page: what the list is (advertisers or
  machine locations), category + machine, file or paste, column check, import.
  Past imports are listed underneath. See *Import a list* below.
- **QR Analytics** — create a unique code, match it to an advertiser, machine
   and business type, download a PNG, update its destination, disable or re-enable it, and view
   recorded scans by advertiser, code, day, device, and UTC hour/day of week.
   Location is not currently available.

## QR tracking setup

QR links use the existing Node server and its persistent `DATA_DIR`; no separate
service or DNS change is needed when `kwigz.com` already points to that server.
Node 22.13 or later is required. Set `SITE_URL` to `https://kwigz.com` in
production and make sure `DATA_DIR` is on a persistent disk. Render's Blueprint
specifies both; verify the live service uses that configuration. GitHub Pages
alone cannot serve these redirects or store scan data.

In **Admin → QR Analytics**, enter a link name and destination, then download the
PNG. A link like `Breezy Cousins` becomes `https://kwigz.com/go/breezy-cousins`.
Use **Match to** to assign or change its advertiser, machine, and business type;
no campaign is required. Make separate codes for different machines or ads.
Changing a match does not split existing scan history: all scans stay with the
code. A link name cannot be reused, even if its code is disabled. A destination
can be changed without replacing the QR image.

Before printing, deploy the server to the final domain and scan a test PNG on a
phone. Verify its redirect and scan count, edit the destination and test again,
then verify the code and count survive a redeploy. Never print codes generated
with a temporary local or hosting-provider URL. `SITE_URL` controls the domain
encoded in downloaded images; it must stay reachable for the life of each code.

The server returns temporary, non-cached redirects. Disabled codes show an
unavailable message. If recording a scan fails after the destination is read,
the redirect still works; if the server or database lookup is unavailable, it
may not. The `qr-tracking.sqlite` database is created on first use and must be
backed up together with the rest of `DATA_DIR`. Use consistent disk snapshots
or SQLite's backup facility, keep an offsite copy, and test restores. An
ephemeral disk will lose links and counts on redeploy; losing the database can
break already-printed codes. This uses the existing hosting plan, which may have
its own charges and availability limits.

Counts represent recorded requests, not guaranteed people or conversions.
Known automated previews and HEAD requests are excluded on a best-effort basis;
other bots and repeat visits can still be counted. Unique visitors are not
currently measured. Scan events store a timestamp and coarse device type, not
raw IP addresses or tracking cookies. Location is not collected. Events are
retained until removed from the database. Review hosting-provider logging,
establish a retention policy, and update the site's privacy disclosures before launch.
Reports use UTC for scan dates, weekdays and hours. Advertiser totals group
matching advertiser names, so keep names consistent across campaigns.

The QR test uses an isolated temporary database and never edits production data.

### Campaign workflow

1. Advertiser applies on the site → shows up under **Leads → Website inbound**.
2. **Create campaign from this application** (prefilled) in the lead's detail panel. Status `pending`
   immediately **reserves the category** on that machine — the public site
   pulls `/api/availability` and shows it as taken.
   **+ Add campaign**, **+ Book**, and **Renew** create separate records, even
   after editing another campaign. Only **Edit** updates an existing record;
   new records do not inherit another campaign's payment link or subscription.
3. Collect payment → **Send payment link** (Stripe, see below) or **Mark paid**
   for cash/check. Check the banner → **Approve creative**.
4. Assign the banner in VapeTM, then **Activate**. The dashboard tracks dates;
   campaigns auto-flip to `ended` the day after their end date, which frees
   the slot again.
5. Two campaigns can't hold the same category on the same machine for
   overlapping dates — the server rejects the conflicting booking. End or cancel
   the old campaign or choose non-overlapping dates.

## Prospecting — "Generate leads" (Clay)

The prospecting pipeline finds local businesses to sell ad slots to, writes the
outreach, and reminds you to follow up (surfaced on the **Leads** page). It talks to Clay's Public API
(`api.clay.com/public/v0`) directly from the server — zero npm dependencies.

### Setup (once)

1. Get a Clay Public API key: with the Clay CLI, `clay api-keys create --name kwigz`
   (the key prints once), or in Clay → Settings → Account → API keys.
2. Set `CLAY_API_KEY` on Render (the Blueprint prompts for it) or in a local `.env`
   (see `.env.example`; `npm run dev` loads it).
3. Make sure each machine in `ads-config.js` has `lat`/`lng`/`address` — the radius
   filter needs them. Chopper John's is already filled in.

Everything the generator does per category — Clay industries, keywords, company
sizes, which job titles count as decision-makers, the pitch line used in the
templates, and the metro city list — lives in `server/prospecting-config.js`.
Outreach copy lives in `server/outreach-templates.js`. Edit both freely.

### Step 1 · Generate leads

Pick a category, machine, how many leads (5–20) and a radius (10–35 mi), then click
**Generate leads**. The server:

1. Searches Clay's company database for businesses headquartered in the metro
   city list matching the category's industries/keywords/sizes (free).
2. Runs Clay's **Enrich Company** on each candidate (0.5 credit) → street address,
   coordinates, logo, specialties, revenue.
3. Drops anything outside the radius of the machine, scores the rest (distance,
   local-sized, keyword matches, website, revenue) and keeps the best N.
4. Finds owners / partners / managers via a Clay people search (free), ranked by
   the category's title list — up to 2 per business.
5. Looks up the primary contact's **Work Email** (1.1 credits; optional checkbox).
6. Reads the business phone number off their website (homepage → /contact; free).

Typical cost: ~2.5–4 credits per saved lead. The run's progress and credit use
show live in the tab; businesses already saved or ruled out are never paid for
twice. Clay's search filters by city, not radius, so the metro list in the config
should cover every city inside the radius you use.

### Leads page · filters

The admin no longer shows Clay's "Generate leads" controls (lists are built by
hand in Clay / Google Maps and imported); the server endpoints remain for API use.
Each segment of the Leads page is one list with a filter bar: **status** chips with
live counts (All, New, Ready to send, Follow-up due, Contacted, Replied, Won,
Lost), **Category** (or **Venue type** for machine locations), **Machine**, **Place**
(city, from the lead or its address), **Touched** (not contacted yet / contacted /
emailed / texted / LinkedIn / called / visited / followed up, and "not emailed
yet" etc.), **Contact info** (has email / phone / both / LinkedIn / a named
contact, missing email, nothing), **From import**, **Sort** (newest, follow-up
date, best fit, top rated, name, closest, most touched, most reviews) and free-text **Search** across
name, contacts, emails, phones, address and notes. Filters persist in the browser;
*Clear filters* resets them. *Generate outreach* applies to the new leads in the
current view; **Export CSV** downloads the current view.
**Top rated (Google)** sorts by Google star rating, with review count breaking
ties and unrated leads last. Ratings are not a prediction that a lead will say
yes. The sort is also available on mobile and uses the ratings on file.

### Import a list

Use **Find leads with an AI search** to choose a machine, business types, radius
and result count, then create and copy an editable prompt. The prompt includes
existing prospect names and locations to help avoid duplicates, so review it
before pasting into a third-party AI tool. Nothing is sent automatically. Long
lists may exceed an AI tool's input limit, and AI results can be incomplete or
incorrect; verify sources and details before importing. Upload the resulting
CSV or paste the CSV text into the import form below.

The **Import** page walks through it: pick whether the list is advertisers or
machine locations, then choose auto-sort or select a category (or venue type)
and machine manually. Auto-sort uses each row's type and coordinates or city;
it never uses the manual selections as fallbacks. Unrecognized types use the
chosen list type and an Other category or Host Venue; unmatched machines remain
unassigned. New leads needing review are marked in their details; check both the
Advertisers and Locations tabs for mixed imports and mark each reviewed once
verified. City matches are approximate, not a measured nearest-machine search.
Choose a CSV/TSV file or
paste from Google Maps / a spreadsheet — any columns, with or without a header row.
Columns are auto-matched (business name, phone, website, address, email, owner,
contact title, LinkedIn, lat/lng, rating, reviews, category, notes, logo URL, Maps
URL) and you can fix the mapping in the preview before clicking **Import**. Several
columns may feed the same field — Clay exports like "Find Work Email", "Find Work
Email (2)"… all map to *Email* and the first real address wins; cells such as
"❌ No email found" or "✅ a@b.com (status: accept_all)" are parsed, not taken
literally. "Person – Brand" names ("Chrissy Davault – Missouri Farm Bureau
Insurance") lift the person out as the contact. The preview tells you how many
rows actually carry an email / phone before you import. Rows
become prospects (badged *Imported*) using the auto-sorted or manually selected category and machine, and
flow through exactly the same Step 2: drafts, preview page, AI art, touch tick-boxes.
Businesses already in your list are **merged, not duplicated**. Matching is by
name (ignoring "LLC / PLLC / The / Law Firm"…, and "Rinehart Insurance" ⊂
"Rinehart Insurance Agency"), or by website domain *when the names also line
up* — franchise agents who share one domain (Farm Bureau, State Farm, Shelter…)
stay separate leads, and agent-style names only merge on an exact match. When
merged, every blank on the
existing lead is filled from the new row — phone, website, address, lat/lng,
rating, logo, company LinkedIn — and the contact's email / LinkedIn / title are
filled or a new contact is added. Existing values are never overwritten. The
import record reports `imported` (new), `merged` (filled in) and what was filled
(`mergedFields`). Distance is computed when lat/lng
are present; missing phones are read off their websites in the background; the
logo is pulled from the business's site. Every import is kept as a record with the
original file (`DATA_DIR/imports/`) — **View leads** filters the table to that
import, **Open file** shows the raw upload, × removes the record (leads stay).
API: `POST /api/prospecting/imports {categoryId, machineId, rows:[{business,…}], raw, filename}`.

### Editing a lead's details · extra emails & numbers

Open a prospect: every **Company** field (name, website, address, city, company
LinkedIn, Google Maps link, business phone) is an inline input that saves on blur.
**Extra phone numbers** and **Extra emails** are lists with a free-text label
(office, billing, owner…). **Decision-makers** are fully editable — name, title,
work email, mobile, LinkedIn — with *+ Add decision-maker*, *Make primary* and
remove. The Email and Text drafts' **To** field becomes a dropdown of every
address / number on file; your pick is remembered (`preferredEmail` /
`preferredPhone`) and used by the Send buttons and the row tick-boxes. Imports feed
these lists too: a *different* email or number for a business you already have is
added as an extra rather than dropped. Website leads (the *Website inbound* segment) get the same
*Extra emails / Extra phone numbers* editors, stored in `lead-meta.json`.

### Touch tick-boxes & follow-ups

Every row on the Leads page has tick-boxes for **Email · Text · LinkedIn · Call ·
Visit**, the next follow-up date and a status dropdown. Tick a box to log that
touch (sets the follow-up reminder `followUpDays` out); untick to clear the
contacted indicator while preserving outreach history and follow-up reminders.
The ↗ next to Email / Text /
LinkedIn opens your mail app / Messages / their profile with the draft filled in
and ticks the box for you; Call and Visit are logged from the detail panel with an
optional note. Any touch after the first counts as a follow-up. Leads with no
generated drafts yet get sensible default copy so they can still be contacted.
**Export CSV** downloads the current segment with all tick counts.

### Booking from a lead

On the **Machines** page, **Book advertiser** on an open slot (or **+ Book
advertiser** at the top) opens the campaign form with a *From a lead* picker
listing Replied / Won / contacted advertiser leads not already on a machine.
Choosing one fills in the business, contact, email, phone and website and links
the records (`campaign.prospectId` / `prospect.campaignId`); the lead is marked
Won when its campaign is live and goes back to Replied if the campaign is
cancelled or deleted. *Won → Book campaign* in a lead's detail panel does the
same from the Leads side. The server refuses a booking if that category is
already taken on that machine for overlapping dates.

### Step 2 · Generate outreach & send

**Generate outreach** writes, for every new lead: an email, a text, a LinkedIn
connection note + follow-up message, follow-up versions of each, and a public
**mockup page** (`/preview/<token>`) showing their ad composited onto the real
machine photo (banner auto-designed from their name, specialty, phone and logo).
The reference photo is `yucca-installed-web.jpg` (the installed machine at Yucca
Tap Room); only the dark header strip above the product grid is replaced — the
rest of the screen is the real photo. To swap the photo, replace that file and
update `SCREEN_QUAD` / `PHOTO_SIZE` / `CLOSEUP` at the top of `mockup.js`
(corners of the header strip in photo pixels).
Advertiser details show a personalized banner and machine mockup above the
editable per-lead script and template selector. Download the banner as a
1080 × 440 PNG and the square machine crop as a 1080 × 1080 PNG; these are
rendered from the lead's current details. The machine photo is upscaled from
its 573 × 768 source, so its detail is limited by the original image. The original
ad examples remain available in the expandable examples section. The lead table
retains the channel-specific send actions:

- **Send email** opens your mail app with to/subject/body filled in.
- **Send text** opens Messages with the text filled in (Mac/iPhone).
- **Copy note & open LinkedIn** copies the connection note and opens their profile —
  LinkedIn has no messaging API, so pasting is the one manual step.
- The call checkbox records a phone call.

Each of those logs the touch, flips the lead to *Contacted*, and sets a follow-up
date (`followUpDays`, default 2). Due follow-ups are counted on the **Leads**
page and highlighted under the *Follow-up due* filter; the drafts switch to their
follow-up versions automatically. **Won → Book campaign** opens the normal campaign
form prefilled. **Find mobile** runs Clay's mobile lookup (~10 credits) on demand.

Nothing is sent automatically: there is no email/SMS provider wired up yet, so
every message goes out from your own accounts. The public preview pages expose
only the business name, tagline, phone and the machine — never contact details.

### AI banner art (OpenAI, optional)

Under a lead's ad previews, **Generate new ad version** asks an OpenAI GPT Image
image model to paint a background. Edit the complete suggested prompt before
generating; the business's PNG, JPEG or WebP logo may be sent to OpenAI as a colour reference.
The model is asked to paint no text or logos: the site draws the business name,
phone, logo and call-to-action on top. Verify the resulting artwork and details
before sharing. The Classic design is available without AI. Each generated
background is saved separately; select a thumbnail to use it in the previews,
downloads and public preview. Generation does not change the current selection.
Up to six versions are retained per lead; delete one before adding another.
Generated background files live in `DATA_DIR/art/`; banner and machine images
are rendered from the selected background and current lead data, not saved as
immutable image snapshots. Prompt edits are kept in the current browser session;
the submitted prompt is stored with its generated version and can be restored
with **Use selected version's prompt**.

Setup: create an API key in the [OpenAI developer platform](https://platform.openai.com/api-keys)
and set `OPENAI_API_KEY` on Render or in `.env`. Keep it server-side and never
commit or share it in chat. OpenAI API billing is separate from ChatGPT
subscriptions; check [API pricing](https://developers.openai.com/api/docs/pricing/)
and usage limits before generating. API organization verification may be required.
The default model is `gpt-image-2.6-sunburst` at medium quality, generating a
1440×592 PNG. `OPENAI_IMAGE_MODEL` can override the model with one that supports
these image API settings. Existing Gemini-generated versions remain available.

To develop without spending credits: `npm run fake-clay` in one terminal (it also
fakes OpenAI), then
`CLAY_API_KEY=test-clay-key CLAY_API_BASE=http://127.0.0.1:<port> OPENAI_API_KEY=test-openai-key OPENAI_API_BASE=http://127.0.0.1:<port>/v1 npm run dev`.

## Payments & recurring billing (Stripe)

Advertisers pay through a Stripe **Payment Link** that sets up a monthly
subscription. The server creates one link per campaign (single use, never
expires, prefilled with the advertiser's email) and Stripe webhooks keep the
dashboard in sync — no manual "Mark paid" needed. Stripe sends receipts,
monthly invoices, and failed-card emails itself. Zero npm dependencies: the
server calls Stripe's REST API directly.

Payment-link requests explicitly set `managed_payments[enabled]=false` to use
standard Stripe Payments for advertising subscriptions. Managed Payments is a
separate merchant-of-record offering for eligible digital products; Stripe lists
marketing/professional services as unsupported. This override applies to these
links only and does not change the account-wide setting. KWIGZ remains responsible
for applicable taxes and customer obligations; this integration does not configure
tax calculation or collection. Billing and creative-approval details remain in
the editable payment-link email.

### One-time setup

1. **Finish Stripe's account review** (Dashboard banner: "Review in progress").
   Until it's done you can only use *test mode* — which is exactly right for
   your first self-test.
2. **API key** → Stripe Dashboard → Developers → API keys. Copy the **Secret
   key** (`sk_test_…` for now). In Render → your service → Environment, set
   `STRIPE_SECRET_KEY`.
3. **Webhook** → Developers → Webhooks → *Add endpoint*:
   - URL: `https://kwigz.com/api/stripe/webhook` (or your `onrender.com` URL
     until DNS is switched)
   - Events: `checkout.session.completed`, `invoice.paid`,
     `invoice.payment_failed`, `customer.subscription.updated`,
     `customer.subscription.deleted`
   - Copy the **Signing secret** (`whsec_…`) → Render env `STRIPE_WEBHOOK_SECRET`.
4. **Customer emails** → Settings → Business → Customer emails: turn on
   *Successful payments* and *Refunds*. Settings → Billing → Subscriptions and
   emails: turn on *Smart Retries* and the failed-payment / card-expiring emails.
5. **Branding** → Settings → Business → Branding: upload the KWIGZ logo and set
   the brand color so the checkout page looks like you.
6. Redeploy (Render restarts automatically when env vars change). The startup
   log prints `Stripe: test mode` / `live mode`.

### Everyday flow

1. Create the campaign (needs the advertiser's **email**).
2. On the slot card (Machines page) click **Send pay link**. A
   dialog shows the link plus a ready-to-send email — **Open in Mail** opens it
   in your mail app prefilled; edit and send. Links are reused on *Resend*.
3. Advertiser pays on Stripe's hosted page → lands on `payment-complete.html`
   → the webhook flips the campaign to **paid** and attaches the subscription.
   Approve creative, load the banner in VapeTM, **Activate**.
4. Each month Stripe charges the card and the campaign's **end date extends
   30 days** automatically (`invoice.paid`). A declined card marks it
   **past-due** and surfaces a *Payment failed* item while Stripe retries.
5. **Stop billing** on a slot card cancels the subscription at the end of the
   paid period (they keep what they paid for). Setting a campaign to
   *Ended*/*Cancelled* does the same automatically, and deactivates an unused
   payment link so nobody pays for a dead slot.

### Test run, then go live

- Test mode: create a campaign for yourself, send the link, pay with card
  `4242 4242 4242 4242` (any future expiry, any CVC). Watch the dashboard flip
  to paid, then click **Stop billing** to exercise cancellation. In Stripe →
  Developers → Webhooks you can see each delivery and its response.
- Go live once the review completes: switch `STRIPE_SECRET_KEY` to `sk_live_…`,
  create a **second webhook endpoint in live mode** (same URL + events) and
  set its `whsec_…` as `STRIPE_WEBHOOK_SECRET`. Existing test-mode links are
  automatically regenerated as live links the next time you click *Resend*.
- Don't run your self-test in live mode: Stripe keeps its processing fee when
  you refund a real charge.

Campaign records gain `paymentUrl`, `stripeCustomerId`, `stripeSubscriptionId`,
`subscriptionStatus`, `billingEndsAt`, `paidAt`, `lastInvoiceAt`. Only webhooks
and the billing endpoints write these; the admin form can't.

## Advertising config

Machines, categories, budgets and the play formula live in
[`ads-config.js`](./ads-config.js):

- `machines[]` — add a machine with its `adHoursPerDay`. (`takenCategories` is a
  static fallback; the public availability API also lists machines added in
  `/admin` and their live campaign availability. The site must be connected to
  the same server and data directory as the admin; if the API is unavailable,
  only the configured machines are shown and availability needs confirmation.)
- `slider` and `budgets[]` — new plans are $100 per slot per month, from
   one slot at $100/month to five slots at $500/month. Existing campaigns keep
   their saved prices and slot counts; new renewals use the current slot pricing.
- `estimatedLeadsPerSlot` — the planning range of 5–10 leads per slot per
  month is based on one slot's experience over approximately one month.
  Additional slots scale this estimate linearly; results are not guaranteed.
- `revenueExamples` — editable service-price examples for tattoo shops, Arizona
   DUI defense, barbering, HVAC, plumbing, roofing, med spas and cosmetic
   dentistry, with links to their pricing references. These cover specific
   services, not every customer or business. Other categories and locations
   without a suitable example have no default value. The revenue scenario uses
   the lead range, a user-editable value, and a user-editable conversion rate;
   the initial 20% conversion is hypothetical, not measured Kwigz performance.
   The result is gross illustrative revenue, not a forecast or profit.
- `potentialImpressionsPerSlot` — the planning estimate starts at 10,000
  potential local impressions per slot per month and scales with slots. It is
  not a measurement of actual views or unique people and is not guaranteed.
- `bannerSeconds` (15), `maxUnits` (33), `campaignDays` (30), `approvalDays` (3), `bannerSize` (1080 × 441).

Estimated scheduled plays shown to advertisers:

```
adHoursPerDay × 3600 / (bannerSeconds × max(maxUnits, units)) × units × campaignDays
```

With 15-second banners, 14 ad hours/day and a fully booked 33-slot rotation,
the one- through five-slot plans estimate 3,055, 6,109, 9,164, 12,218 and 15,273
scheduled plays per 30 days, respectively. These estimates assume continuous
playback and are not guarantees of delivery or views. The admin API prevents
bookings that would exceed 33 slots on any overlapping campaign date.

Pricing configuration applies to newly created campaigns. Existing stored
campaign allocations, quoted plays, and Stripe subscriptions are not
automatically migrated; review existing agreements before editing them.
Stripe mode detection supports both standard (`sk_live_…`) and restricted
(`rk_live_…`) live keys. Restricted keys still need permissions for the API
operations used by the integration.

## API

Public: `POST /api/leads` · `GET /api/availability` · `GET /healthz` ·
`POST /api/stripe/webhook` (Stripe-signed)
Admin (`Authorization: Bearer <ADMIN_PASSWORD>`): `GET /api/leads` ·
`PATCH /api/leads/:id` · `GET /api/leads.csv` · `GET|POST /api/campaigns` ·
`PATCH|DELETE /api/campaigns/:id` · `POST /api/campaigns/:id/payment-link` ·
`POST /api/campaigns/:id/stop-billing` (`{"immediately":true}` to cancel now) ·
`GET /api/uploads/<file>`

## Icons

Monochrome SVG icons live in [`icons.svg`](./icons.svg), styled by
[`icons.css`](./icons.css). Use
`<svg class="site-icon" aria-hidden="true" focusable="false"><use href="icons.svg#check"></use></svg>`.
Advertising category `icon` values are symbol ids from that file.
