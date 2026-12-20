# Epic Cleaning Rewards / VIP setup

The site remains static HTML, but rewards data and privileged actions run in Firebase. Do not deploy the rewards pages publicly until the project setup below is complete. Public browser configuration is not a service credential; never commit service-account files, private keys, or API secrets.

## Firebase project setup

1. Create a Firebase project and register a web app. Create a Firestore database and a Storage bucket in the project.
2. In Authentication, enable **Email/Password**. Set the password policy minimum to **8 characters** and use enforcement mode. Email/password is the credential supported by the account and password-reset flows; the customer's phone number is optional contact information, not a phone/password login.
3. Configure Firebase App Check for the web app with reCAPTCHA Enterprise. Add the production domain and any local preview domain. Copy the public site key into `firebase-config.js`. Enable App Check enforcement for Cloud Functions, Firestore, and Storage in Firebase Console. Callable functions also set `enforceAppCheck: true`; they will reject calls until a valid App Check token is available.
4. Replace the `YOUR_*` values in `firebase-config.js` with the Firebase web app's public configuration. These values identify the project and are expected to be visible to browsers. Do not put an Admin SDK credential or Vision API key in this file.
5. Install the Firebase CLI, sign in, and select the project (`firebase use --add`). Install the function dependencies and deploy from the repository root:

   ```sh
   npm --prefix functions install
   firebase deploy --only hosting,functions,firestore:rules,storage
   ```

   Cloud Functions and the monthly scheduled reminder require a billing-enabled Firebase project. Review Firebase/Google Cloud pricing, budgets, and regional data handling before launch.

## Owner administration and signup notifications

The only allowlisted administrator is the verified Firebase Authentication account `diogomigueldelgadopereira@gmail.com`. The callable backend checks both that exact email and the `admin` claim on every administrative action. Firestore rules repeat the owner check and only permit reads of customer profile fields explicitly allowlisted in `firestore.rules`; all direct writes, customer subcollection access by admins, and all other data reads remain denied. Customer email/password authentication records and payment-card details are not read by the admin page.

Create the owner's ordinary rewards account through `rewards.html` and verify the owner email using Firebase Authentication. Find that user's Firebase Authentication UID in Firebase Console. Using an owner-controlled Google Cloud identity with permission to set Firebase Auth custom claims, grant the `admin` claim:

```sh
gcloud auth application-default login
cd functions
GOOGLE_CLOUD_PROJECT=your-project-id npm run set-admin -- FIREBASE_AUTH_UID
```

In PowerShell, set the project first with `$env:GOOGLE_CLOUD_PROJECT = "your-project-id"` and then run `npm run set-admin -- FIREBASE_AUTH_UID`. The script refuses any account except the verified allowlisted owner. Sign out and back in to refresh the ID token. Never grant the claim manually to another account.

After a customer profile is created, a Firestore-created-account trigger sends the owner only the customer's first name, last name, optional phone number, and signup time (UTC) by email and SMS. It does not send the customer's email or password. The function records per-channel delivery state in a server-only collection and retries failed sends.

Customers may opt in to service reminders in their dashboard. The existing scheduled `monthlyReminders` function now checks daily and sends an email and, when a valid phone number is present and has not texted STOP, an SMS after each full 30-day period since the last completed, paid job. Recording a new paid job resets the 30-day clock. Legacy profiles use their newest existing paid-job record as the clock anchor. Accounts with no completed, paid job do not receive a reminder; signup date is not used as a substitute. Reminder records are keyed by service timestamp and 30-day period so a daily schedule retry does not intentionally create a second reminder for the same period. Customers can turn off both channels in the dashboard or stop SMS by replying STOP.

The owner must complete these provider-console steps; no provider credentials belong in chat, the website, or this repository:

1. In Brevo, create/verify a sender address and enable SMTP. Use the Brevo SMTP login and SMTP key for the function secrets below. Brevo offers a free transactional-email tier subject to its current account limits.
2. In Twilio, configure an SMS-capable sender and any US A2P 10DLC registration/recipient verification required for the account. The SMS destination is the public business phone `+1 650-333-9477`; Twilio SMS is paid and has no long-term free tier.
3. From an owner-controlled terminal, set each secret with the Firebase CLI. The CLI prompts for each value; do not put values in command history:

   ```sh
   firebase functions:secrets:set BREVO_SMTP_LOGIN
   firebase functions:secrets:set BREVO_SMTP_KEY
   firebase functions:secrets:set BREVO_SENDER_EMAIL
   firebase functions:secrets:set TWILIO_ACCOUNT_SID
   firebase functions:secrets:set TWILIO_AUTH_TOKEN
   firebase functions:secrets:set TWILIO_FROM_NUMBER
   ```

4. Deploy the Firebase Functions and rules after the project configuration in the previous section. Email/SMS provider secrets are mounted only into the backend signup-notification and customer-reminder functions. The owner must configure these provider accounts/secrets in Firebase Console/Secret Manager before notifications can be delivered.

## Data and privacy behavior

- Firebase Authentication owns password hashes and email sign-in. Firestore stores only customer names, optional phone, rewards/VIP state, and related customer records. Direct client writes are denied by Firestore rules; changes go through authenticated callable functions.
- Admin functions expose only account ID, name, phone, signup date, active VIP status, points, and pending cash/check plan requests. They do not return email addresses, passwords, card/payment details, or photo data. The admin UI has no photo viewer.
- Photo uploads are private to the owning authenticated account, limited to JPEG/PNG/WebP under 8 MB, immutable after upload, and limited to one before/after record per UTC day. A server-side SHA-256 index rejects image reuse. Photos are personal records only: there is no automatic cleanliness/identity model, no owner photo review requirement, and photos do not approve or award rewards. Only a server/admin-recorded completed, paid service can award points or a VIP stamp; duplicate job references do not award twice.
- The public VIP page shows four separate, selectable plan IDs before sign-in: `regular-monthly` ($30/month), `regular-yearly` ($300/year), `vip-monthly` ($45/month total), and `vip-yearly` ($480/year total). The backend maps these IDs to the canonical monthly/yearly cadence, VIP status, and price; it does not trust a client-supplied price. Regular plans include 5% off eligible services plus 5 points per $1 of service charges after discount, excluding tax/tip. VIP plans include the regular subscription and VIP; VIP gives 10% total service discount instead of the regular 5%. A newly paid VIP subscription starts at one stamp; each completed, paid service adds one stamp until five.
- At five VIP stamps, a unique 30% stamp-reward coupon is issued and expires in 30 days. If it expires before use, the next dashboard load replaces it while the member keeps five stamps. The admin applies it only when recording a completed, paid job for that customer. In one Firestore transaction, the backend validates ownership, VIP status, five stamps, unused/unexpired coupon and unique job reference; applies 40% total discount (10% VIP plus 30% stamp reward); marks the coupon used; and resets the card to one stamp for the just-completed service. Replays or concurrent use cannot redeem the same coupon twice. Points accrue at 5 per $1 for all active subscribers, based on the discounted service subtotal; tax/tip are excluded. Points redemption tiers remain $5/500, $10/1,000, $25/2,500, $50/5,000, and $100/10,000. Cash/check membership requests stay pending until an administrator confirms payment.
- Opted-in customers receive email and optional SMS reminders after each 30-day period since their last paid job. There is no signup-date reminder if the customer has never completed a paid service. SMS opt-out is honored separately from email; the scheduled job does not expose customer emails or phone numbers in the admin UI. Call/text actions are direct links to 650-333-9477.
- `cookies.html` describes necessary authentication/browser storage and the consent choice. There are no analytics or advertising tags. Declining consent does not disable necessary sign-in storage.
- Account deletion requires a recent sign-in and removes the customer profile and nested rewards records, private uploaded photos, photo hashes, coupon indexes, and Firebase Auth user.

## Before launch

GitHub Pages is configured to publish the repository root from `main`; merging a reviewed change through the normal GitHub workflow is what publishes the static pages. Do not deploy directly around repository protections. Firebase Functions, secrets, and rules are separate from GitHub Pages and require the owner to provision the Firebase project and deploy them using the steps above. Until Firebase web configuration, App Check, and provider secrets are supplied, account services and owner notifications cannot run.

Review the privacy notice and membership terms for applicable local law, test the full flow in a non-production Firebase project, verify the site domain in App Check, and confirm the owner custom claim. Firebase web configuration and the reCAPTCHA site key are public identifiers; all privileged credentials must remain in Google Cloud/Firebase IAM and never in this repository.
