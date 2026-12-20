const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { createHash, randomBytes } = require("node:crypto");

initializeApp();
setGlobalOptions({ region: "us-central1", maxInstances: 10 });

const db = getFirestore();
const auth = getAuth();
const bucket = getStorage().bucket();
const REWARD_TIERS = new Map([[500, 5], [1000, 10], [2500, 25], [5000, 50], [10000, 100]]);
const PHOTO_LIMIT = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

function fail(code, message) {
  throw new HttpsError(code, message);
}

function requireUser(request) {
  if (!request.auth) fail("unauthenticated", "Sign in to continue.");
  return request.auth.uid;
}

function requireAdmin(request) {
  const uid = requireUser(request);
  if (request.auth.token.admin !== true) fail("permission-denied", "Administrator access is required.");
  return uid;
}

function requiredText(value, label, maxLength) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maxLength) {
    fail("invalid-argument", `${label} is required and must be at most ${maxLength} characters.`);
  }
  return value.trim();
}

function iso(value) {
  return value && typeof value.toDate === "function" ? value.toDate().toISOString() : null;
}

function couponCode() {
  return randomBytes(8).toString("hex").toUpperCase();
}

function dayKey(date = new Date()) {
  return date.toISOString().slice(0, 10);
}

function customerRef(uid) {
  return db.collection("customers").doc(uid);
}

function addCouponWrites(transaction, uid, code, amount, description, now) {
  const couponRef = customerRef(uid).collection("coupons").doc(code);
  const codeRef = db.collection("coupon-index").doc(code);
  const expiresAt = Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000);
  transaction.set(couponRef, {
    amount,
    description,
    used: false,
    createdAt: now,
    expiresAt
  });
  transaction.create(codeRef, { uid, createdAt: now });
  return expiresAt;
}

exports.createCustomerProfile = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const firstName = requiredText(request.data.firstName, "First name", 60);
  const lastName = requiredText(request.data.lastName, "Last name", 60);
  const phone = typeof request.data.phone === "string" ? request.data.phone.trim() : "";
  if (phone.length > 24 || (phone && !/^[+()\d.\-\s]+$/.test(phone))) {
    fail("invalid-argument", "Enter a valid phone number or leave it blank.");
  }
  const user = await auth.getUser(uid);
  if (!user.email) fail("failed-precondition", "An email/password account is required.");
  const profileRef = customerRef(uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(profileRef);
    if (snapshot.exists) return;
    transaction.create(profileRef, {
      firstName,
      lastName,
      phone,
      createdAt: FieldValue.serverTimestamp(),
      pointsBalance: 0,
      stampCount: 0,
      vipActive: false,
      vipExpiresAt: null,
      membershipPending: false,
      reminderOptIn: false
    });
  });
  return { ok: true };
});

exports.getCustomerDashboard = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const profileSnap = await customerRef(uid).get();
  if (!profileSnap.exists) fail("failed-precondition", "Your profile is still being set up. Refresh in a moment.");
  const profile = profileSnap.data();
  const [historySnap, couponsSnap] = await Promise.all([
    customerRef(uid).collection("points-history").orderBy("createdAt", "desc").limit(30).get(),
    customerRef(uid).collection("coupons").orderBy("createdAt", "desc").limit(30).get()
  ]);
  const reminderSnap = await customerRef(uid).collection("reminders").orderBy("createdAt", "desc").limit(1).get();
  return {
    profile: {
      firstName: profile.firstName,
      phone: profile.phone || "",
      pointsBalance: profile.pointsBalance || 0,
      stampCount: profile.stampCount || 0,
      vipActive: profile.vipActive === true && (!profile.vipExpiresAt || profile.vipExpiresAt.toMillis() > Date.now()),
      vipExpiresAt: iso(profile.vipExpiresAt),
      membershipPending: profile.membershipPending === true,
      reminderOptIn: profile.reminderOptIn === true,
      rewardExpiresAt: iso(profile.rewardExpiresAt)
    },
    history: historySnap.docs.map(document => ({
      points: document.get("points"),
      description: document.get("description"),
      createdAt: iso(document.get("createdAt"))
    })),
    coupons: couponsSnap.docs.map(document => ({
      code: document.id,
      amount: document.get("amount"),
      used: document.get("used") === true,
      expiresAt: iso(document.get("expiresAt"))
    })),
    reminder: reminderSnap.empty ? null : { message: reminderSnap.docs[0].get("message") }
  };
});

exports.requestMembership = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const plan = request.data.plan;
  const planInfo = plan === "monthly"
    ? { price: 30, months: 1 }
    : plan === "yearly" ? { price: 300, months: 12 } : null;
  if (!planInfo) fail("invalid-argument", "Choose a monthly or yearly plan.");
  if (request.data.acknowledgedPayment !== true) {
    fail("failed-precondition", "Confirm cash/check payment terms before requesting membership.");
  }
  const profile = customerRef(uid);
  const membershipRef = profile.collection("memberships").doc(randomBytes(12).toString("hex"));
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(profile);
    if (!snapshot.exists) fail("failed-precondition", "Create your customer profile first.");
    if (snapshot.get("membershipPending") === true) fail("already-exists", "You already have a pending membership request.");
    transaction.create(membershipRef, {
      plan,
      price: planInfo.price,
      months: planInfo.months,
      acknowledgedPayment: true,
      status: "pending",
      paymentMethod: "cash-or-check",
      requestedAt: FieldValue.serverTimestamp()
    });
    transaction.update(profile, { membershipPending: true });
  });
  return { status: "pending" };
});

exports.redeemPoints = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const points = Number(request.data.points);
  const amount = REWARD_TIERS.get(points);
  if (!amount) fail("invalid-argument", "Choose one of the listed reward tiers.");
  const code = couponCode();
  const now = Timestamp.now();
  const profileRef = customerRef(uid);
  let expiresAt;
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(profileRef);
    if (!snapshot.exists || (snapshot.get("pointsBalance") || 0) < points) {
      fail("failed-precondition", "You do not have enough points for this reward.");
    }
    transaction.update(profileRef, { pointsBalance: FieldValue.increment(-points) });
    expiresAt = addCouponWrites(transaction, uid, code, amount, `${points} point redemption`, now);
    transaction.create(profileRef.collection("points-history").doc(), {
      points: -points,
      description: `Redeemed $${amount} reward`,
      createdAt: now
    });
  });
  return { code, amount, expiresAt: expiresAt.toDate().toISOString() };
});

exports.completePaidJob = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const uid = requiredText(request.data.uid, "Customer account ID", 128);
  const jobId = requiredText(request.data.jobId, "Job reference", 80);
  if (!/^[A-Za-z0-9._-]{6,80}$/.test(jobId)) fail("invalid-argument", "Use a unique job reference with 6–80 letters or numbers.");
  const amountCents = Number(request.data.amountCents);
  if (!Number.isSafeInteger(amountCents) || amountCents < 1 || amountCents > 2000000) {
    fail("invalid-argument", "Enter a service charge from $0.01 to $20,000, excluding tax and tip.");
  }
  const profileRef = customerRef(uid);
  const jobRef = profileRef.collection("jobs").doc(jobId);
  const today = dayKey();
  const dailyStampRef = profileRef.collection("stamp-days").doc(today);
  const now = Timestamp.now();
  const code = couponCode();
  let result;
  await db.runTransaction(async transaction => {
    const [profileSnap, jobSnap, dailySnap] = await Promise.all([
      transaction.get(profileRef), transaction.get(jobRef), transaction.get(dailyStampRef)
    ]);
    if (!profileSnap.exists) fail("not-found", "Customer account was not found.");
    if (jobSnap.exists) {
      result = { alreadyRecorded: true, message: "This job reference was already recorded; no duplicate points or stamp were issued." };
      return;
    }
    const currentCount = profileSnap.get("stampCount") || 0;
    const membershipExpiry = profileSnap.get("vipExpiresAt");
    const isVip = profileSnap.get("vipActive") === true
      && (!membershipExpiry || membershipExpiry.toMillis() > now.toMillis());
    const discountCents = isVip ? Math.round(amountCents * 0.075) : 0;
    const paidServiceCents = amountCents - discountCents;
    const points = Math.floor(paidServiceCents * 5 / 100);
    const earnsStamp = !dailySnap.exists;
    const nextCount = earnsStamp ? currentCount + 1 : currentCount;
    const earnsStampReward = nextCount >= 5;
    const storedCount = earnsStampReward ? 0 : nextCount;
    const writes = {
      pointsBalance: FieldValue.increment(points),
      stampCount: storedCount
    };
    if (earnsStampReward) writes.rewardExpiresAt = Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000);
    transaction.update(profileRef, writes);
    transaction.create(jobRef, {
      serviceSubtotalCents: amountCents,
      vipDiscountCents: discountCents,
      paidServiceCents,
      points,
      status: "paid",
      stampAwarded: earnsStamp,
      createdAt: now
    });
    transaction.create(profileRef.collection("points-history").doc(), {
      points,
      description: `Paid service job ${jobId}`,
      createdAt: now
    });
    if (earnsStamp) transaction.create(dailyStampRef, { jobId, createdAt: now });
    if (earnsStampReward) {
      const expiresAt = addCouponWrites(transaction, uid, code, 5, "Five-stamp reward", now);
      writes.rewardExpiresAt = expiresAt;
    }
    result = {
      alreadyRecorded: false,
      points,
      discountCents,
      stampAwarded: earnsStamp,
      rewardCode: earnsStampReward ? code : null,
      message: earnsStampReward
        ? `Job recorded; ${discountCents ? `$${(discountCents / 100).toFixed(2)} VIP discount applied, ` : ""}${points} points and a five-stamp reward coupon (${code}) issued.`
        : earnsStamp
          ? `Job recorded; ${discountCents ? `$${(discountCents / 100).toFixed(2)} VIP discount applied, ` : ""}${points} points and one stamp awarded.`
          : `Job recorded; ${discountCents ? `$${(discountCents / 100).toFixed(2)} VIP discount applied, ` : ""}${points} points awarded. A stamp was already earned today.`
    };
  });
  return result;
});

exports.savePhotoRecord = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const beforePath = requiredText(request.data.beforePath, "Before photo path", 300);
  const afterPath = requiredText(request.data.afterPath, "After photo path", 300);
  const prefix = `customer-uploads/${uid}/`;
  if (![beforePath, afterPath].every(path => path.startsWith(prefix)) || beforePath === afterPath) {
    fail("permission-denied", "Photos must belong to your signed-in account.");
  }
  const fileInfo = await Promise.all([beforePath, afterPath].map(async path => {
    const file = bucket.file(path);
    const [metadata] = await file.getMetadata().catch(() => fail("not-found", "An uploaded photo could not be found."));
    if (!ALLOWED_IMAGE_TYPES.has(metadata.contentType) || Number(metadata.size) > PHOTO_LIMIT) {
      fail("invalid-argument", "Photos must be JPEG, PNG, or WebP and smaller than 8 MB.");
    }
    const [buffer] = await file.download();
    return { path, hash: createHash("sha256").update(buffer).digest("hex") };
  }));
  if (fileInfo[0].hash === fileInfo[1].hash) fail("invalid-argument", "Before and after photos must be different files.");

  const date = dayKey();
  const claimRef = customerRef(uid).collection("photo-records").doc(date);
  const hashRefs = fileInfo.map(info => db.collection("photo-hashes").doc(info.hash));
  try {
    await db.runTransaction(async transaction => {
      const [claimSnap, ...hashSnaps] = await Promise.all([
        transaction.get(claimRef), ...hashRefs.map(reference => transaction.get(reference))
      ]);
      if (claimSnap.exists) fail("resource-exhausted", "Only one photo record can be saved per day.");
      if (hashSnaps.some(snapshot => snapshot.exists)) {
        fail("already-exists", "A photo in this submission has already been used. Use a new photo.");
      }
      transaction.create(claimRef, {
        beforePath,
        afterPath,
        status: "private-customer-record",
        createdAt: FieldValue.serverTimestamp()
      });
      hashRefs.forEach(reference => transaction.create(reference, { uid, createdAt: FieldValue.serverTimestamp() }));
    });
  } catch (error) {
    await Promise.all(fileInfo.map(info => bucket.file(info.path).delete({ ignoreNotFound: true }).catch(cleanupError => {
      console.error("Could not remove a rejected photo upload.", cleanupError);
    })));
    throw error;
  }
  return { message: "Photos saved privately to your account. They are not reviewed or used to approve rewards." };
});

exports.setReminderPreference = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  if (typeof request.data.enabled !== "boolean") fail("invalid-argument", "Choose whether reminders are enabled.");
  await customerRef(uid).update({ reminderOptIn: request.data.enabled });
  return { enabled: request.data.enabled };
});

exports.adminListCustomers = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const snapshot = await db.collection("customers").limit(500).get();
  return {
    customers: snapshot.docs.map(document => {
      const profile = document.data();
      return {
        uid: document.id,
        firstName: profile.firstName || "",
        lastName: profile.lastName || "",
        phone: profile.phone || "",
        createdAt: iso(profile.createdAt),
        vipActive: profile.vipActive === true && (!profile.vipExpiresAt || profile.vipExpiresAt.toMillis() > Date.now()),
        pointsBalance: profile.pointsBalance || 0
      };
    })
  };
});

exports.adminListMembershipRequests = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const snapshot = await db.collectionGroup("memberships").where("status", "==", "pending").limit(100).get();
  const requests = await Promise.all(snapshot.docs.map(async document => {
    const uid = document.ref.parent.parent.id;
    const profile = await customerRef(uid).get();
    if (!profile.exists) return null;
    const data = document.data();
    return {
      uid,
      id: document.id,
      customerName: `${profile.get("firstName") || ""} ${profile.get("lastName") || ""}`.trim(),
      phone: profile.get("phone") || "",
      plan: data.plan,
      status: data.status
    };
  }));
  return { requests: requests.filter(Boolean) };
});

exports.markMembershipPaid = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const uid = requiredText(request.data.uid, "Customer account ID", 128);
  const membershipId = requiredText(request.data.membershipId, "Membership request ID", 100);
  const profileRef = customerRef(uid);
  const membershipRef = profileRef.collection("memberships").doc(membershipId);
  const now = Timestamp.now();
  await db.runTransaction(async transaction => {
    const [profileSnap, membershipSnap] = await Promise.all([
      transaction.get(profileRef), transaction.get(membershipRef)
    ]);
    if (!profileSnap.exists || !membershipSnap.exists) fail("not-found", "Membership request was not found.");
    if (membershipSnap.get("status") !== "pending") fail("failed-precondition", "This membership request is no longer pending.");
    const months = membershipSnap.get("months");
    const priorExpiry = profileSnap.get("vipExpiresAt");
    const startsAt = priorExpiry && priorExpiry.toMillis() > now.toMillis() ? priorExpiry.toDate() : now.toDate();
    startsAt.setMonth(startsAt.getMonth() + months);
    transaction.update(profileRef, { vipActive: true, vipExpiresAt: Timestamp.fromDate(startsAt), membershipPending: false });
    transaction.update(membershipRef, { status: "paid", paidAt: now });
  });
  return { ok: true };
});

exports.adminAddPoints = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const uid = requiredText(request.data.uid, "Customer account ID", 128);
  const points = Number(request.data.points);
  const reason = requiredText(request.data.reason, "Reason", 160);
  if (!Number.isSafeInteger(points) || points < 1 || points > 50000) fail("invalid-argument", "Points must be an integer from 1 to 50,000.");
  const profileRef = customerRef(uid);
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(profileRef);
    if (!snapshot.exists) fail("not-found", "Customer account was not found.");
    transaction.update(profileRef, { pointsBalance: FieldValue.increment(points) });
    transaction.create(profileRef.collection("points-history").doc(), {
      points,
      description: reason,
      createdAt: FieldValue.serverTimestamp()
    });
  });
  return { ok: true };
});

exports.adminMarkCouponUsed = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const code = requiredText(request.data.code, "Coupon code", 32).toUpperCase();
  const indexRef = db.collection("coupon-index").doc(code);
  const indexSnap = await indexRef.get();
  if (!indexSnap.exists) fail("not-found", "Coupon code was not found.");
  const uid = indexSnap.get("uid");
  const couponRef = customerRef(uid).collection("coupons").doc(code);
  await db.runTransaction(async transaction => {
    const couponSnap = await transaction.get(couponRef);
    if (!couponSnap.exists) fail("not-found", "Coupon record was not found.");
    if (couponSnap.get("used") === true) fail("failed-precondition", "This coupon has already been used.");
    if (couponSnap.get("expiresAt").toMillis() <= Date.now()) fail("failed-precondition", "This coupon has expired.");
    transaction.update(couponRef, { used: true, usedAt: FieldValue.serverTimestamp() });
  });
  return { ok: true };
});

exports.adminUpdateOffer = onCall({ enforceAppCheck: true }, async request => {
  requireAdmin(request);
  const title = requiredText(request.data.title, "Offer title", 80);
  const description = requiredText(request.data.description, "Offer description", 240);
  if (typeof request.data.enabled !== "boolean") fail("invalid-argument", "Offer status is required.");
  await db.collection("offers").doc("current").set({
    title,
    description,
    enabled: request.data.enabled,
    updatedAt: FieldValue.serverTimestamp()
  });
  return { ok: true };
});

exports.deleteCustomerAccount = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  if (Date.now() / 1000 - request.auth.token.auth_time > 300) {
    fail("failed-precondition", "For account deletion, sign in again and retry within five minutes.");
  }
  const profileRef = customerRef(uid);
  const bucketFiles = await bucket.getFiles({ prefix: `customer-uploads/${uid}/` });
  await Promise.all(bucketFiles[0].map(file => file.delete({ ignoreNotFound: true })));
  const [couponCodes, photoHashes] = await Promise.all([
    db.collection("coupon-index").where("uid", "==", uid).get(),
    db.collection("photo-hashes").where("uid", "==", uid).get()
  ]);
  const removals = [...couponCodes.docs, ...photoHashes.docs];
  for (let offset = 0; offset < removals.length; offset += 400) {
    const batch = db.batch();
    removals.slice(offset, offset + 400).forEach(document => batch.delete(document.ref));
    await batch.commit();
  }
  await db.recursiveDelete(profileRef);
  await auth.deleteUser(uid);
  return { ok: true };
});

exports.monthlyReminders = onSchedule({
  schedule: "0 10 1 * *",
  timeZone: "America/Los_Angeles"
}, async () => {
  const monthId = new Date().toISOString().slice(0, 7);
  const customers = await db.collection("customers").where("reminderOptIn", "==", true).get();
  for (let offset = 0; offset < customers.docs.length; offset += 400) {
    const batch = db.batch();
    customers.docs.slice(offset, offset + 400).forEach(profile => {
      const reminder = profile.ref.collection("reminders").doc(monthId);
      batch.set(reminder, {
        title: "Your monthly Epic Cleaning reminder",
        message: "Ready to schedule a cleaning? Call or text 650-333-9477.",
        createdAt: FieldValue.serverTimestamp()
      }, { merge: true });
    });
    await batch.commit();
  }
});
