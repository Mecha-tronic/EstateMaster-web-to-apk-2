# Deploy the EstateMaster server (so the Android app can sign in)

The Android app is only the screens. Accounts, passwords, invoices and payments live on the **server in this repo**.
If the server is not running, is private, or is an older version, the app shows
"Cannot reach the EstateMaster server".

The address built into the app (`DEFAULT_PRODUCTION_API_URL` in `src/lib/api.ts`) is
`https://estatemaster-web-to-apk-2.onrender.com`, so a freshly installed APK connects to it by itself and nobody has to
open **Server settings**. If your server has a different address, change that line (or set the `API_BASE_URL` repository
variable, step 2) and build again. An address typed into Server settings on a phone overrides the built-in one on that phone.

These steps use Google Cloud Run because the project already lived in Google Cloud; any host that runs a Docker image
works the same way (the free Render + Firebase route is described further down).

## 1. Deploy to Cloud Run (about 10 minutes, from a browser)

Open **Cloud Shell** (https://shell.cloud.google.com), signed in to the Google account that owns the project, then:

```bash
git clone https://github.com/Mecha-tronic/EstateMaster-web-to-apk-2
cd EstateMaster-web-to-apk-2
git checkout claude/security-audit-bank-integration     # skip once this branch is merged into main

gcloud config set project horizontal-disk-2ds98
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com

# Random key that signs the expiring receipt links. Keep it; changing it invalidates old links.
SECRET=$(openssl rand -hex 48)

gcloud run deploy estatemaster --source . --region europe-west1 --allow-unauthenticated \
  --set-env-vars "DATA_STORE=firestore,FIREBASE_PROJECT_ID=horizontal-disk-2ds98,FIREBASE_DATABASE_ID=ai-studio-estatemasterwebt-68079c9a-d004-4a14-abfd-07d4b87adab1,LINK_SIGNING_SECRET=$SECRET,TRUST_PROXY_HOPS=1,APP_URL=https://placeholder.invalid"

# APP_URL must be the service's own address: set it now that it exists.
URL=$(gcloud run services describe estatemaster --region europe-west1 --format='value(status.url)')
gcloud run services update estatemaster --region europe-west1 --update-env-vars "APP_URL=$URL"

echo $URL
curl $URL/api/health
```

The last command must print `{"status":"ok","service":"estatemaster","apiVersion":2,...}`. If it does not, see
**Troubleshooting**.

Notes
- `--allow-unauthenticated` is required. Without it Cloud Run answers every request from the phone with 403.
  The server still requires sign-in for everything except login, registration and payment/bank callbacks.
- The Firestore database id above is the one from the project's original `firebase-applet-config.json`.
  Change it if you use a different database.
- Existing data from the old app is upgraded automatically on first start. Accounts that still use a weak or demo
  password are deactivated and owners must use "Forgot password" (needs e-mail, see step 3).

## 2. Point the app at the server

Either:

- **In the app (no rebuild):** on the sign-in screen tap **Server settings**, paste the address printed above,
  tap **Test**, then **Save**. Test shows a green "Connected" only for a server running this version of the code.
- **In the build (every install uses it):** GitHub repo > Settings > Secrets and variables > Actions > **Variables** >
  New repository variable `API_BASE_URL` = the address, then run the "Build Android Debug APK" workflow again.

## 3. Turn on e-mail (needed for sign-in codes, password resets, invoices and receipts)

**On Render's free plan use Brevo (free, no card).** Render blocks the ports Gmail and normal SMTP use, so only an
e-mail service that works over the normal web port can send from there. Brevo's free plan allows 300 e-mails a day.

1. **Sign up:** go to <https://www.brevo.com>, choose **Sign up free**, enter your e-mail and a password, then open the
   e-mail Brevo sends and confirm it. Fill in the company details it asks for (name, address, phone). No card is needed.
2. **Add a sender:** bottom-left **Settings** > **Senders, Domains, IPs** > **Senders** tab > **Add a sender**. Type a
   **From name** (for example `EstateMaster`) and a **From email** you can open. Click **Save**. Brevo e-mails a 6-digit
   code to that address: type it in and click **Verify sender**. Only a verified sender can be used.
3. **Create the key:** **Settings** > **SMTP & API** > **API Keys & MCP** > **Generate API key**. Enter the code Brevo
   sends you, name it `estatemaster`, set the expiry to **No expiration** (a key that expires makes e-mail stop), set
   access to **Full**, and **copy the key** (it starts with `xkeysib-`). It is shown only once. Then click **I've saved my
   key**. Treat it like a password: paste it only into Render.
4. **Allow your server:** **Settings** > **Security** > **Authorized IPs**. In the **Blocking unauthorized IP addresses**
   section, find the **API keys** row. If it says **Activated**, click **Deactivate for API** and confirm with
   **Deactivate blocking**. Brevo switches this blocking on by itself about 30 days after you start, and a free Render
   server's address changes, so without this step e-mail stops working about a month later.
5. **Give the server the key:** on Render open the service > **Environment** > **Add Environment Variable**, add both
   below (no quotation marks around the values), then save and deploy, and wait for **Live**:
   - `BREVO_API_KEY` = the key
   - `EMAIL_FROM` = `EstateMaster <the-sender-you-verified@example.com>`
6. **Check it works:** open `<your server address>/api/health`. It must show `"emailConfigured": true` and
   `"emailProvider": "brevo"`. In the app, **Server settings** > **Test** shows "Email Service: Active (BREVO)". Then sign in
   as a landlord, open **Security & 2FA** and tap **Send Test Email Now**: the e-mail should arrive within seconds (check
   Spam too).

If something is wrong the app says exactly what to change (for example a blocked IP, an unverified sender, a refused key, or a
brand-new Brevo account that Brevo has not activated yet: Brevo checks new accounts by hand, so finish any verification it
asks for in its dashboard, or contact Brevo support, and sending starts working once they confirm).
A sender at gmail.com works for a pilot but many inboxes put it in spam; for real use verify an address on your own
domain in Brevo (it then asks you to add two DNS records).

Other ways to send, if your host allows outgoing mail ports (not Render's free plan): Gmail (`GMAIL_USER`,
`GMAIL_APP_PASSWORD`), any SMTP server (`SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, `SMTP_FROM`),
or Resend (`RESEND_API_KEY` + `EMAIL_FROM`, needs a verified domain).

After every payment (whether recorded by the landlord, verified from the bank, or paid by M-Pesa) the tenant is e-mailed once:
the message shows the updated arrears (or "NIL" / credit), with two separate PDF files attached: the receipt for that payment,
and the statement of account listing every payment since move-in. Both can also be downloaded from the app (Payment ledger >
Receipt PDF / Statement PDF) and from buttons in the e-mail (links valid for 7 days).

How sending works: each e-mail is sent as soon as the action happens (a receipt when a payment posts, an invoice when it is
sent) with a time limit of about 15 seconds, so nothing hangs. If the e-mail service is temporarily unavailable the server
retries after 30 seconds and 3 minutes and the in-app inbox shows "Sending, retrying", then "Delivered" or "Not delivered"
with the reason. Sign-in codes are never retried, because a code that arrives minutes late is useless.

Other optional settings (M-Pesa, Equity/KCB/Co-op, Gemini AI, platform paybills) are listed in `.env.example`.
Put real secrets in Google Secret Manager rather than plain environment variables once you are live.

## If step 1 says PERMISSION_DENIED ("Permission denied to enable service")

`horizontal-disk-2ds98` was created automatically by AI Studio, and your Google account is not allowed to administer it
(it cannot enable services or deploy to it). Use a project you own instead. This needs a Google billing account
(Cloud Run is only available with billing on; small apps normally stay inside the free allowance). Old data in the
AI Studio database is not copied across: the new server starts with an empty database.

```bash
cd ~/EstateMaster-web-to-apk-2
PROJECT=estatemaster-$RANDOM$RANDOM
gcloud projects create $PROJECT --name="EstateMaster"

gcloud billing accounts list        # note the ACCOUNT_ID. If the list is empty, create one at https://console.cloud.google.com/billing
gcloud billing projects link $PROJECT --billing-account=ACCOUNT_ID

gcloud config set project $PROJECT
gcloud services enable run.googleapis.com cloudbuild.googleapis.com artifactregistry.googleapis.com firestore.googleapis.com
gcloud firestore databases create --location=europe-west1

SECRET=$(openssl rand -hex 48)
gcloud run deploy estatemaster --source . --region europe-west1 --allow-unauthenticated \
  --set-env-vars "DATA_STORE=firestore,FIREBASE_PROJECT_ID=$PROJECT,LINK_SIGNING_SECRET=$SECRET,TRUST_PROXY_HOPS=1,APP_URL=https://placeholder.invalid"
```

Then continue from "APP_URL must be the service's own address" in step 1. In the later commands replace
`horizontal-disk-2ds98` with `$PROJECT`. Do not set `FIREBASE_DATABASE_ID` for the new project (it uses the default database).

## No payment card? Free route: Firebase (database) + Render (server)

Google Cloud Run needs billing. This route needs no card: Firebase's free Spark plan for the database and Render's
free web service for the server (as documented by Firebase and Render when this was written; check their pricing pages).

**A. Firebase (database)**
1. https://console.firebase.google.com > Add project > name it `estatemaster` > turn Google Analytics off > Create.
2. Build > Firestore Database > Create database > location `europe-west1` > Production mode > Enable.
3. Project settings (gear) > General: copy the **Project ID**. Then Service accounts > **Generate new private key**.
   A `.json` file downloads. It is a password to your database: never post it, commit it or send it to anyone.

**B. Render (server)**
1. https://render.com > sign up with GitHub.
2. New > **Web Service** > connect this repo > Branch `claude/security-audit-bank-integration` (or `main` once merged) >
   Language **Docker** > Region Frankfurt > Instance type **Free** > Advanced > Health Check Path `/api/health`.
3. Environment variables (Add):
   - `DATA_STORE` = `firestore`
   - `FIREBASE_PROJECT_ID` = the Project ID from A3
   - `FIREBASE_SERVICE_ACCOUNT` = the whole contents of the `.json` file
   - `LINK_SIGNING_SECRET` = a random string of 48+ characters (Cloud Shell: `openssl rand -hex 48`)
   - `TRUST_PROXY_HOPS` = `1`
   - `APP_URL` = `https://placeholder.invalid` (replaced in the next step)
4. Create Web Service. When the first deploy is live, copy the address at the top (`https://....onrender.com`), set
   `APP_URL` to it (Environment tab, Save; Render redeploys) and open `<address>/api/health`.

Limits of the free plans
- The free server sleeps after 15 minutes without traffic and takes about a minute to wake. The app waits up to 75 seconds.
- **Bank and M-Pesa callbacks sent while it sleeps can be missed.** Fine for testing; for real payments use an
  always-on plan.
- Render's free plan blocks outgoing SMTP ports (25, 465, 587), so Gmail and plain SMTP cannot send from it. Use Brevo
  (step 3), which sends over the normal web port. Until it is set up, forgot-password, e-mailed sign-in codes and approving
  payout-detail changes do not work; password sign-in, tenants, invoices and payment verification do not need e-mail.
- A sleeping free server cannot send anything on a schedule; e-mails go out when someone uses the app.
- Firebase's free quota is 20,000 writes and 50,000 reads per day.

## Rent goes into each landlord's own Paybill / Till

EstateMaster never receives or holds tenants' rent. Each landlord connects **their own** Safaricom Daraja app:

1. The landlord saves their Paybill or Till under **Profile > payout details**.
2. They create an app at https://developer.safaricom.co.ke for that Paybill/Till and, when ready for real money, apply for
   **Go Live** in their own name (business registration, KRA PIN, signatory ID; Safaricom reviews it). Sandbox keys work
   for testing straight away.
3. In **Profile > Collect rent into your own Paybill / Till** they enter the Consumer Key, Consumer Secret and Passkey and
   confirm with their password (or an emailed code if they use 2FA). The server checks the keys with Safaricom before
   saving anything, and stores them encrypted. They are never shown again.
4. Optional but recommended: press **Turn on automatic confirmations** so payments tenants make by typing the Paybill and
   account number are recorded automatically too.

What this guarantees (all covered by automated tests):
- A tenant's M-Pesa prompt uses the **invoice owner's** shortcode, keys and callback address. There is no fallback to the
  platform's shortcode: if the landlord has not connected, the tenant sees the Paybill/Till and no prompt is offered.
- The confirmation is checked with Safaricom using the same landlord's keys before any money is recorded.
- The connected number must equal the Paybill/Till on the landlord's profile, and two landlords cannot connect the same
  number. If the profile number changes, prompts stop until it is reconnected.
- Connecting, replacing and disconnecting need re-authentication, are written to the landlord's security audit trail and
  trigger a security e-mail.
- Money received on a landlord's own number can never activate a licence (the licence is paid only to the platform).
- Keys from the Safaricom **sandbox** produce receipts labelled "SAFARICOM SANDBOX - no real money was received". Keys
  cannot be connected in production mode while `PAYMENT_TEST_MODE=true`.

Server settings: `LINK_SIGNING_SECRET` (already required) also encrypts the landlords' keys. To keep the two separate, set
`CREDENTIALS_ENCRYPTION_KEY`. Do not change either value casually: stored keys would become unreadable and landlords would
need to enter them again (to rotate, put the old value in `CREDENTIALS_ENCRYPTION_KEY_PREVIOUS`). `APP_URL` (or
`MPESA_CALLBACK_BASE_URL`) must be the server's public https address, because it is what Safaricom is told to call back.
The `MPESA_*` variables are now only for the licence fee and can be left empty if licences are paid by bank.

## Testing without real money (TEST MODE)

Set `PAYMENT_TEST_MODE=true` on the server (Render: Environment > Add > Save; it restarts). Payments are then simulated,
but they are posted through the real ledger, so invoice matching, partial payments, carry-forward, receipts and
duplicate protection all behave exactly as in production. The app shows an amber **TEST MODE** banner (tap it for these
instructions).

| What you test | How |
|---|---|
| Tenant pays rent by M-Pesa | Press Pay as normal. No prompt is sent; it completes by itself in about 3 seconds with a `TST...` receipt code. |
| A cancelled M-Pesa payment | Use a phone number ending in `0000`. Nothing is posted. |
| Landlord pays the licence | Pay the subscription by M-Pesa as normal. It activates the same way. |
| Tenant pays by bank | In Pay by bank enter a reference starting with `TEST`. `TEST-2500-A1` pays KSh 2,500 (a partial payment); `TESTFULL1` pays the whole balance. Each reference works once; reusing it, or using it for a different tenant, is refused. |

Safety rules built in:
- Off by default. The server **refuses to start** if test mode is on together with `MPESA_ENVIRONMENT=production` or any
  live bank credential (`JENGA_*`, `KCB_*`, `COOP_*`, `PESALINK_*` keys and secrets).
- Test payments are labelled "TEST MODE" on the receipt and in the audit trail, and are never signature-verified.
- Keep test data in its own database and delete the variable (and the test database) before real use.

The other option, with no code change, is Safaricom's own sandbox (free developer account at
https://developer.safaricom.co.ke): leave `MPESA_ENVIRONMENT` unset and set the sandbox `MPESA_CONSUMER_KEY`,
`MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY` and `MPESA_CALLBACK_SECRET`. That exercises Safaricom's real
callback flow, but only for M-Pesa, and the sandbox is sometimes unreliable. Bank rails have no equivalent without
each bank's own sandbox account.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| App: "Cannot reach the EstateMaster server (host)" | Wrong or private address. Open the address + `/api/health` in a browser; it must show JSON, not a Google sign-in page. |
| Server settings Test: "older EstateMaster version" | The address runs the old server. Deploy this repo (step 1). |
| Test: "not an EstateMaster server" | The address is some other site. Check for typos. |
| Cloud Run revision fails to start | `gcloud run services logs read estatemaster --region europe-west1 --limit 50`. The log lists any missing required setting ("Refusing to start ..."). |
| Logs show Firestore `PERMISSION_DENIED` | Give the service's account database access: `gcloud projects add-iam-policy-binding horizontal-disk-2ds98 --member="serviceAccount:$(gcloud projects describe horizontal-disk-2ds98 --format='value(projectNumber)')-compute@developer.gserviceaccount.com" --role=roles/datastore.user` (that is the default account Cloud Run uses) |
