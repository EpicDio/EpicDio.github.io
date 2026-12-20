const { initializeApp, applicationDefault } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");

async function main() {
  const uid = process.argv[2];
  if (!uid) throw new Error("Usage: npm run set-admin -- FIREBASE_AUTH_UID");
  initializeApp({ credential: applicationDefault() });
  const auth = getAuth();
  const user = await auth.getUser(uid);
  await auth.setCustomUserClaims(uid, { ...user.customClaims, admin: true });
  console.log(`Administrator claim set for Firebase Auth UID ${uid}. Sign out and back in to refresh the claim.`);
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
