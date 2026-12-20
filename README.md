# Epic Cleaning Rewards / VIP setup

The public Rewards and VIP pages are static informational content. Separate account and privileged backend functions remain in Firebase; do not rely on them until the project setup below is complete. Public browser configuration is not a service credential; never commit service-account files, private keys, or API secrets.

## Current public customer flow

The public Rewards and VIP pages are informational only. They have no customer sign-up/sign-in forms, online dashboard, Firebase configuration banner, live balance, photo upload, or online membership request. Customers can choose one of four plans on the VIP page and open a prefilled text to `650-333-9477`; they must add their service address and contact phone and send it themselves. Enrollment and cash/check payment are arranged directly with the business.

Points, redemptions, and VIP stamps are recorded and confirmed manually by the business. The Firebase account, reminder, photo, and membership-request functions described below remain in the repository, but are not exposed by the public Rewards/VIP pages. Do not promise online balances, photo uploads, account deletion, signup notifications, or reminder enrollment/opt-out through this public site. Existing Firebase records are not deleted by the UI change. Verify the Firebase project and deployment separately before relying on any backend automation.

## Firebase project setup

1. Create a Firebase project and register a web app. Create a Firestore database and a Storage bucket in the project.
2. If retaining private Firebase account/admin workflows, enable **Email/Password** in Authentication and set the password policy minimum to **8 characters** in enforcement mode. The public website does not currently provide customer sign-up or sign-in.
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

Create and verify the owner's Firebase Authentication user through a trusted owner-controlled process; the public `rewards.html` page no longer creates accounts. The public admin page also has no sign-in form, so its web actions are unavailable until a private owner sign-in flow is restored. Find the user's Firebase Authentication UID in Firebase Console. Using an owner-controlled Google Cloud identity with permission to set Firebase Auth custom claims, grant the `admin` claim:

```sh
gcloud auth application-default login
cd functions
GOOGLE_CLOUD_PROJECT=your-project-id npm run set-admin -- FIREBASE_AUTH_UID
```

In PowerShell, set the project first with `$env:GOOGLE_CLOUD_PROJECT = "your-project-id"` and then run `npm run set-admin -- FIREBASE_AUTH_UID`. The script refuses any account except the verified allowlisted owner. Sign out and back in to refresh the ID token. Never grant the claim manually to another account.

If a customer profile is created through a trusted Firebase account flow, a Firestore-created-account trigger is configured to send the owner only the customer's first name, last name, optional phone number, and signup time (UTC) by email and SMS. It does not send the customer's email or password. The public site has no customer signup flow, so it does not initiate these signup notifications.

The existing scheduled `monthlyReminders` function checks daily for eligible Firebase profiles with reminder opt-in enabled. It is not connected to the public pages, which no longer have reminder preference controls. Verify project deployment and each customer's preference before relying on reminders; SMS STOP handling remains in the backend. A completed, paid job resets the 30-day clock. Legacy profiles use their newest existing paid-job record as the clock anchor; accounts with no completed, paid job do not use signup date as a substitute.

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

- Firebase Authentication owns password hashes and email sign-in for any retained private account workflow. Firestore stores only customer names, optional phone, rewards/VIP state, and related customer records. Direct client writes are denied by Firestore rules; changes go through authenticated callable functions. The public Rewards/VIP pages do not expose these account features.
- Admin functions expose only account ID, name, phone, signup date, active VIP status, points, and pending cash/check plan requests. They do not return email addresses, passwords, card/payment details, or photo data. The admin UI has no photo viewer.
- The retained backend supports private photo uploads for authenticated accounts, limited to JPEG/PNG/WebP under 8 MB, immutable after upload, and limited to one before/after record per UTC day. The public pages do not offer photo uploads. A server-side SHA-256 index rejects image reuse. Photos are personal records only: there is no automatic cleanliness/identity model, no owner photo review requirement, and photos do not approve or award rewards.
- The public VIP page shows four separate contact actions: Base Monthly ($30/month), Base Yearly ($300/year), VIP Monthly ($45/month total), and VIP Yearly ($480/year total). Each opens a prefilled SMS draft; it does not send automatically. At click time the draft uses the device's local date as the requested period start and adds one calendar month/year, clamping to the target month's final day where needed. This is a requested eligibility period only; enrollment remains pending until arranged and paid by cash/check. Base includes a 5% discount and points; VIP includes points and a 10% total discount that replaces the Base 5%. A confirmed VIP enrollment starts with one stamp, and each completed, paid service adds one. At five stamps, the 30% stamp reward plus the VIP 10% discount gives 40% off one service; after redemption the card restarts at one stamp for that completed service. The public pages do not submit Firebase membership requests; enrollment and points/stamps are managed manually.
- The retained backend can issue a unique 30% stamp-reward coupon at five VIP stamps, expiring in 30 days. In one Firestore transaction it validates VIP status, the unused/unexpired coupon, and unique job reference; applies the total 40% discount; marks the coupon used; and resets the card to one stamp for the just-completed service. This online coupon workflow is not connected to the public contact-based flow; the public site describes manual tracking and confirmation. Public point-redemption tiers are $5/500, $10/1,000, $25/2,500, $50/5,000, and $100/10,000.
- The retained scheduled reminder function can send email and optional SMS after each 30-day period for deployed, opted-in profiles. The public pages have no reminder preference controls, so do not promise automated reminders or online opt-out; customers should contact the business about their preferences. SMS STOP handling remains in the backend.
- `cookies.html` describes necessary browser storage for the consent choice. There are no analytics or advertising tags.
- The account-deletion callable requires a recent sign-in and removes the customer profile and nested rewards records, private uploaded photos, photo hashes, coupon indexes, and Firebase Auth user. There is no public self-service deletion page; existing customers must contact the business to request help.

## Before launch

GitHub Pages is configured to publish the repository root from `main`; merging a reviewed change through the normal GitHub workflow is what publishes the static pages. Do not deploy directly around repository protections. Firebase Functions, secrets, and rules are separate from GitHub Pages and require the owner to provision the Firebase project and deploy them using the steps above. The public contact-based Rewards/VIP flow works without Firebase; account-based backend features are not offered through those public pages and must not be represented as active without verified configuration and deployment.

Review the privacy notice and membership terms for applicable local law. Before relying on any retained account/backend features, test them in a non-production Firebase project, verify the site domain in App Check, and confirm the owner custom claim. Firebase web configuration and the reCAPTCHA site key are public identifiers; all privileged credentials must remain in Google Cloud/Firebase IAM and never in this repository.
