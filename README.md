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

## Owner administration

Create the owner's ordinary rewards account through `rewards.html`. Find that user's Firebase Authentication UID in Firebase Console. Using an owner-controlled Google Cloud identity with permission to set Firebase Auth custom claims, grant the `admin` claim:

```sh
gcloud auth application-default login
cd functions
GOOGLE_CLOUD_PROJECT=your-project-id npm run set-admin -- FIREBASE_AUTH_UID
```

In PowerShell, set the project first with `$env:GOOGLE_CLOUD_PROJECT = "your-project-id"` and then run `npm run set-admin -- FIREBASE_AUTH_UID`. Sign out and back in to refresh the ID token. The admin page is not a security boundary by itself: every admin callable verifies the custom claim on the server. Never grant the claim to a customer account.

## Data and privacy behavior

- Firebase Authentication owns password hashes and email sign-in. Firestore stores only customer names, optional phone, rewards/VIP state, and related customer records. Direct client writes are denied by Firestore rules; changes go through authenticated callable functions.
- Admin functions expose only account ID, name, phone, signup date, active VIP status, points, and pending cash/check plan requests. They do not return email addresses, passwords, card/payment details, or photo data. The admin UI has no photo viewer.
- Photo uploads are private to the owning authenticated account, limited to JPEG/PNG/WebP under 8 MB, immutable after upload, and limited to one before/after record per UTC day. A server-side SHA-256 index rejects image reuse. Photos are personal records only: there is no automatic cleanliness/identity model, no owner photo review requirement, and photos do not approve or award rewards. A stamp is issued only when an admin records a completed, paid service, at most once per customer per day.
- Each five stamps yields a single-use $5 coupon expiring in 30 days. Points accrue at 5 per $1 of service charges after any VIP discount and excluding tax/tip. Redemption tiers are $5/500, $10/1,000, $25/2,500, $50/5,000, and $100/10,000 points. The server applies the 7.5% VIP discount to the eligible service subtotal; cash/check membership stays pending until an administrator confirms payment.
- The scheduled function creates a private in-account monthly reminder only for customers who opt in. It does not send SMS/email or give customer contacts to the admin. Call/text actions are direct links to 650-333-9477.
- `cookies.html` describes necessary authentication/browser storage and the consent choice. There are no analytics or advertising tags. Declining consent does not disable necessary sign-in storage.
- Account deletion requires a recent sign-in and removes the customer profile and nested rewards records, private uploaded photos, photo hashes, coupon indexes, and Firebase Auth user.

## Before launch

Review the privacy notice and membership terms for applicable local law, test the full flow in a non-production Firebase project, verify the site domain in App Check, and confirm the owner custom claim. Firebase web configuration and the reCAPTCHA site key are public identifiers; all privileged credentials must remain in Google Cloud/Firebase IAM and never in this repository.
