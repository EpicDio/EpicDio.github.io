const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

const OWNER_ADMIN_EMAIL = "diogomigueldelgadopereira@gmail.com";

async function main() {
  const uid = process.argv[2];
  if (!uid) throw new Error("Usage: npm run set-admin -- FIREBASE_AUTH_UID");
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const user = await auth.getUser(uid);
  if (!user.email || user.email.toLowerCase() !== OWNER_ADMIN_EMAIL || user.emailVerified !== true) {
    throw new Error(`Only the verified owner account (${OWNER_ADMIN_EMAIL}) can receive the administrator claim.`);
  }
  await auth.setCustomUserClaims(uid, { ...user.customClaims, admin: true });
  console.log(`Administrator claim set for the verified owner account. Sign out and back in to refresh the claim.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
