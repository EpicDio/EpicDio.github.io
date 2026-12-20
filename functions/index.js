const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const { initializeApp } = require("firebase-admin/app");
const { getAuth } = require("firebase-admin/auth");
const { getFirestore, FieldValue, Timestamp } = require("firebase-admin/firestore");
const { getStorage } = require("firebase-admin/storage");
const { defineSecret } = require("firebase-functions/params");
const { createHash, randomBytes } = require("node:crypto");
const nodemailer = require("nodemailer");

initializeApp();
setGlobalOptions({ region: "us-central1", maxInstances: 10 });

const db = getFirestore();
const auth = getAuth();
const bucket = getStorage().bucket();
const OWNER_ADMIN_EMAIL = "diogomigueldelgadopereira@gmail.com";
const OWNER_NOTIFICATION_PHONE = "+16503339477";
const brevoSmtpLogin = defineSecret("BREVO_SMTP_LOGIN");
const brevoSmtpKey = defineSecret("BREVO_SMTP_KEY");
const brevoSenderEmail = defineSecret("BREVO_SENDER_EMAIL");
const twilioAccountSid = defineSecret("TWILIO_ACCOUNT_SID");
const twilioAuthToken = defineSecret("TWILIO_AUTH_TOKEN");
const twilioFromNumber = defineSecret("TWILIO_FROM_NUMBER");
const REWARD_TIERS = new Map([[500, 5], [1000, 10], [2500, 25], [5000, 50], [10000, 100]]);
const PHOTO_LIMIT = 8 * 1024 * 1024;
const ALLOWED_IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);
const REMINDER_INTERVAL_MS = 30 * 24 * 60 * 60 * 1000;

function fail(code, message) {
  throw new HttpsError(code, message);
}

function requireUser(request) {
  if (!request.auth) fail("unauthenticated", "Sign in to continue.");
  return request.auth.uid;
}

function requireAdmin(request) {
  const uid = requireUser(request);
  const email = typeof request.auth.token.email === "string" ? request.auth.token.email.toLowerCase() : "";
  if (
    request.auth.token.admin !== true ||
    request.auth.token.email_verified !== true ||
    email !== OWNER_ADMIN_EMAIL
  ) {
    fail("permission-denied", "Administrator access is restricted to the verified owner account.");
  }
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

function phoneForSms(value) {
  const raw = typeof value === "string" ? value.trim() : "";
  const digits = raw.replace(/\D/g, "");
  if (raw.startsWith("+") && digits.length >= 8 && digits.length <= 15) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}

function customerRef(uid) {
  return db.collection("customers").doc(uid);
}

function subscriptionIsActive(profile, now = Date.now()) {
  const expiresAt = profile.subscriptionExpiresAt || profile.vipExpiresAt;
  return (profile.subscriptionActive === true || profile.vipActive === true)
    && (!expiresAt || expiresAt.toMillis() > now);
}

function vipIsActive(profile, now = Date.now()) {
  return subscriptionIsActive(profile, now)
    && (profile.vipAddOnActive === true || profile.vipActive === true)
    && (!profile.vipExpiresAt || profile.vipExpiresAt.toMillis() > now);
}

function addCouponWrites(transaction, uid, code, amount, description, now, rewardType = "points") {
  const couponRef = customerRef(uid).collection("coupons").doc(code);
  const codeRef = db.collection("coupon-index").doc(code);
  const expiresAt = Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000);
  transaction.set(couponRef, {
    amount,
    rewardType,
    description,
    used: false,
    createdAt: now,
    expiresAt
  });
  transaction.create(codeRef, { uid, createdAt: now });
  return expiresAt;
}

async function ensureVipStampReward(uid) {
  const profileRef = customerRef(uid);
  const code = couponCode();
  const now = Timestamp.now();
  await db.runTransaction(async transaction => {
    const profileSnapshot = await transaction.get(profileRef);
    if (!profileSnapshot.exists || !vipIsActive(profileSnapshot.data(), now.toMillis())
      || (profileSnapshot.get("stampCount") || 0) < 5) {
      return;
    }

    const currentCode = profileSnapshot.get("stampRewardCode");
    const currentCouponRef = currentCode ? profileRef.collection("coupons").doc(currentCode) : null;
    const currentCouponSnapshot = currentCouponRef ? await transaction.get(currentCouponRef) : null;
    const currentExpiry = currentCouponSnapshot && currentCouponSnapshot.get("expiresAt");
    if (currentCouponSnapshot && currentCouponSnapshot.exists
      && currentCouponSnapshot.get("used") !== true
      && currentExpiry && currentExpiry.toMillis() > now.toMillis()) {
      return;
    }

    if (currentCouponSnapshot && currentCouponSnapshot.exists && currentCouponSnapshot.get("used") !== true) {
      transaction.update(currentCouponRef, { used: true, status: "expired" });
    }
    const expiresAt = Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000);
    transaction.create(profileRef.collection("coupons").doc(code), {
      rewardType: "vip-stamp",
      percent: 30,
      description: "VIP five-stamp reward: 30% off one service, stacked with the 10% VIP discount",
      used: false,
      createdAt: now,
      expiresAt
    });
    transaction.create(db.collection("coupon-index").doc(code), { uid, createdAt: now });
    transaction.update(profileRef, { stampRewardCode: code, stampRewardExpiresAt: expiresAt });
  });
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
      subscriptionActive: false,
      subscriptionExpiresAt: null,
      vipActive: false,
      vipAddOnActive: false,
      vipExpiresAt: null,
      vipStampSeeded: false,
      membershipPending: false,
      reminderOptIn: false,
      smsReminderOptOut: false
    });
  });
  return { ok: true };
});

async function claimNotificationChannel(notificationRef, channel) {
  const now = Timestamp.now();
  const leaseExpiresAt = Timestamp.fromMillis(now.toMillis() - 10 * 60 * 1000);
  return db.runTransaction(async transaction => {
    const snapshot = await transaction.get(notificationRef);
    const status = snapshot.get(`${channel}.status`);
    if (status === "sent") return false;
    const claimedAt = snapshot.get(`${channel}.claimedAt`);
    if (status === "sending" && claimedAt && claimedAt.toMillis() > leaseExpiresAt.toMillis()) {
      return "busy";
    }
    transaction.set(notificationRef, {
      [channel]: {
        status: "sending",
        claimedAt: now,
        attempts: FieldValue.increment(1)
      }
    }, { merge: true });
    return true;
  });
}

async function sendOwnerSignupEmail(firstName, lastName, phone, signupTime) {
  const transporter = nodemailer.createTransport({
    host: "smtp-relay.brevo.com",
    port: 587,
    secure: false,
    auth: { user: brevoSmtpLogin.value(), pass: brevoSmtpKey.value() }
  });
  const phoneLine = phone ? `Phone: ${phone}` : "Phone: not provided";
  await transporter.sendMail({
    from: brevoSenderEmail.value(),
    to: OWNER_ADMIN_EMAIL,
    subject: "New Epic Rewards signup",
    text: [
      "A new Epic Rewards account was created.",
      `First name: ${firstName}`,
      `Last name: ${lastName}`,
      phoneLine,
      `Signup time (UTC): ${signupTime}`
    ].join("\n")
  });
}

async function sendOwnerSignupSms(firstName, lastName, phone, signupTime) {
  const accountSid = twilioAccountSid.value();
  const credentials = Buffer.from(`${accountSid}:${twilioAuthToken.value()}`).toString("base64");
  const body = new URLSearchParams({
    To: OWNER_NOTIFICATION_PHONE,
    From: twilioFromNumber.value(),
    Body: `Epic Rewards signup: ${firstName} ${lastName}. Phone: ${phone || "not provided"}. Time UTC: ${signupTime}`
  });
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    }
  );
  if (!response.ok) {
    throw new Error(`SMS provider returned HTTP ${response.status}.`);
  }
}

exports.notifyOwnerOfSignup = onDocumentCreated({
  document: "customers/{uid}",
  retry: true,
  secrets: [
    brevoSmtpLogin,
    brevoSmtpKey,
    brevoSenderEmail,
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber
  ]
}, async event => {
  const profile = event.data && event.data.data();
  if (!profile) return;
  const firstName = requiredText(profile.firstName, "First name", 60);
  const lastName = requiredText(profile.lastName, "Last name", 60);
  const phone = typeof profile.phone === "string" ? profile.phone.trim() : "";
  const signupTime = event.data.createTime.toDate().toISOString();
  const notificationRef = db.collection("signup-notifications").doc(event.params.uid);

  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(notificationRef);
    if (!snapshot.exists) {
      transaction.create(notificationRef, {
        firstName,
        lastName,
        phone,
        signupTime,
        createdAt: FieldValue.serverTimestamp()
      });
    }
  });

  const deliveries = [
    ["email", () => sendOwnerSignupEmail(firstName, lastName, phone, signupTime)],
    ["sms", () => sendOwnerSignupSms(firstName, lastName, phone, signupTime)]
  ];
  const failures = [];
  for (const [channel, deliver] of deliveries) {
    const claim = await claimNotificationChannel(notificationRef, channel);
    if (claim === false) continue;
    if (claim === "busy") {
      failures.push(`${channel} delivery is already in progress`);
      continue;
    }
    try {
      await deliver();
      await notificationRef.update({
        [`${channel}.status`]: "sent",
        [`${channel}.sentAt`]: FieldValue.serverTimestamp(),
        [`${channel}.claimedAt`]: FieldValue.delete()
      });
    } catch (error) {
      console.error(`Owner signup ${channel} notification failed.`, error.code || "provider error");
      const httpStatus = typeof error.message === "string" ? error.message.match(/HTTP \d+/) : null;
      await notificationRef.update({
        [`${channel}.status`]: "pending",
        [`${channel}.claimedAt`]: FieldValue.delete(),
        [`${channel}.lastError`]: httpStatus ? `Delivery failed (${httpStatus[0]})` : "Delivery failed"
      });
      failures.push(`${channel} delivery failed`);
    }
  }
  if (failures.length) {
    throw new Error(`Owner signup notifications need retry: ${failures.join(", ")}.`);
  }
});

exports.getCustomerDashboard = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  await ensureVipStampReward(uid);
  const profileSnap = await customerRef(uid).get();
  if (!profileSnap.exists) fail("failed-precondition", "Your profile is still being set up. Refresh in a moment.");
  const profile = profileSnap.data();
  const subscriptionActive = subscriptionIsActive(profile);
  const vipAddOnActive = vipIsActive(profile);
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
      subscriptionActive,
      subscriptionExpiresAt: iso(profile.subscriptionExpiresAt || profile.vipExpiresAt),
      vipAddOnActive,
      vipActive: vipAddOnActive,
      vipExpiresAt: iso(profile.vipExpiresAt),
      membershipPending: profile.membershipPending === true,
      reminderOptIn: profile.reminderOptIn === true,
      smsReminderOptOut: profile.smsReminderOptOut === true,
      lastCleanAt: iso(profile.lastCleanAt),
      stampRewardCode: profile.stampRewardCode || null,
      stampRewardExpiresAt: iso(profile.stampRewardExpiresAt)
    },
    history: historySnap.docs.map(document => ({
      points: document.get("points"),
      description: document.get("description"),
      createdAt: iso(document.get("createdAt"))
    })),
    coupons: couponsSnap.docs.map(document => ({
      code: document.id,
      amount: document.get("amount"),
      rewardType: document.get("rewardType") || "points",
      percent: document.get("percent") || null,
      used: document.get("used") === true,
      status: document.get("status") || null,
      expiresAt: iso(document.get("expiresAt"))
    })),
    reminder: reminderSnap.empty ? null : { message: reminderSnap.docs[0].get("message") }
  };
});

exports.requestMembership = onCall({ enforceAppCheck: true }, async request => {
  const uid = requireUser(request);
  const planId = request.data.planId;
  const plans = {
    "regular-monthly": { plan: "monthly", planLabel: "Regular Monthly", vipAddOn: false, price: 30, months: 1 },
    "regular-yearly": { plan: "yearly", planLabel: "Regular Yearly", vipAddOn: false, price: 300, months: 12 },
    "vip-monthly": { plan: "monthly", planLabel: "VIP Monthly", vipAddOn: true, price: 45, months: 1 },
    "vip-yearly": { plan: "yearly", planLabel: "VIP Yearly", vipAddOn: true, price: 480, months: 12 }
  };
  const planInfo = Object.hasOwn(plans, planId) ? plans[planId] : null;
  if (!planInfo) fail("invalid-argument", "Choose one of the four available subscription plans.");
  if (request.data.acknowledgedPayment !== true) {
    fail("failed-precondition", "Confirm cash/check payment terms before requesting membership.");
  }
  const { plan, planLabel, vipAddOn } = planInfo;
  const profile = customerRef(uid);
  const membershipRef = profile.collection("memberships").doc(randomBytes(12).toString("hex"));
  await db.runTransaction(async transaction => {
    const snapshot = await transaction.get(profile);
    if (!snapshot.exists) fail("failed-precondition", "Create your customer profile first.");
    if (snapshot.get("membershipPending") === true) fail("already-exists", "You already have a pending membership request.");
    transaction.create(membershipRef, {
      plan,
      planId,
      planLabel,
      vipAddOn,
      price: planInfo.price,
      months: planInfo.months,
      acknowledgedPayment: true,
      status: "pending",
      paymentMethod: "cash-or-check",
      requestedAt: FieldValue.serverTimestamp()
    });
    transaction.update(profile, { membershipPending: true });
  });
  return {
    status: "pending",
    plan,
    planId,
    planLabel,
    vipAddOn,
    price: planInfo.price
  };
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
  const now = Timestamp.now();
  const stampCouponCode = typeof request.data.stampCouponCode === "string"
    ? request.data.stampCouponCode.trim().toUpperCase()
    : "";
  if (stampCouponCode && !/^[A-F0-9]{16}$/.test(stampCouponCode)) {
    fail("invalid-argument", "Enter a valid 16-character VIP stamp reward code.");
  }
  const stampCouponIndexRef = stampCouponCode
    ? db.collection("coupon-index").doc(stampCouponCode)
    : null;
  let stampCouponIndexSnapshot = null;
  if (stampCouponIndexRef) stampCouponIndexSnapshot = await stampCouponIndexRef.get();
  let stampCouponRef = null;
  if (stampCouponIndexSnapshot && stampCouponIndexSnapshot.exists) {
    if (stampCouponIndexSnapshot.get("uid") !== uid) {
      fail("permission-denied", "This stamp reward coupon belongs to a different customer.");
    }
    stampCouponRef = profileRef.collection("coupons").doc(stampCouponCode);
  } else if (stampCouponCode) {
    fail("not-found", "Stamp reward coupon was not found.");
  }
  const nextStampCouponCode = couponCode();
  let result;
  await db.runTransaction(async transaction => {
    const reads = [transaction.get(profileRef), transaction.get(jobRef)];
    if (stampCouponRef) reads.push(transaction.get(stampCouponRef));
    const snapshots = await Promise.all(reads);
    const [profileSnap, jobSnap, stampCouponSnap] = snapshots;
    if (!profileSnap.exists) fail("not-found", "Customer account was not found.");
    if (jobSnap.exists) {
      result = { alreadyRecorded: true, message: "This job reference was already recorded; no duplicate points or stamp were issued." };
      return;
    }
    const currentCount = profileSnap.get("stampCount") || 0;
    const profileData = profileSnap.data();
    const subscriptionActive = subscriptionIsActive(profileData, now.toMillis());
    const isVip = vipIsActive(profileData, now.toMillis());
    const stampCount = Math.min(5, currentCount);
    if (stampCouponCode) {
      if (!isVip || stampCount < 5) fail("failed-precondition", "An active VIP membership and five stamps are required to use this reward.");
      if (!stampCouponSnap || !stampCouponSnap.exists) fail("not-found", "Stamp reward coupon was not found.");
      if (stampCouponSnap.get("rewardType") !== "vip-stamp" || stampCouponSnap.get("percent") !== 30) {
        fail("failed-precondition", "This is not a VIP stamp reward coupon.");
      }
      if (stampCouponSnap.get("used") === true) fail("failed-precondition", "This stamp reward coupon has already been used.");
      if (stampCouponSnap.get("expiresAt").toMillis() <= now.toMillis()) fail("failed-precondition", "This stamp reward coupon has expired.");
    }
    const discountRate = stampCouponCode ? 0.4 : isVip ? 0.1 : subscriptionActive ? 0.05 : 0;
    const discountCents = Math.round(amountCents * discountRate);
    const paidServiceCents = amountCents - discountCents;
    const points = subscriptionActive ? Math.floor(paidServiceCents * 5 / 100) : 0;
    const earnsStamp = isVip && stampCount < 5;
    const storedCount = stampCouponCode
      ? 1
      : earnsStamp ? stampCount + 1 : stampCount;
    const earnsStampReward = isVip && storedCount === 5 && stampCount < 5 && !stampCouponCode;
    const writes = {
      pointsBalance: FieldValue.increment(points),
      stampCount: storedCount,
      lastCleanAt: now
    };
    if (stampCouponCode) {
      writes.stampRewardExpiresAt = null;
      writes.stampRewardCode = null;
    }
    const stampRewardExpiresAt = earnsStampReward
      ? Timestamp.fromMillis(now.toMillis() + 30 * 24 * 60 * 60 * 1000)
      : null;
    if (earnsStampReward) writes.stampRewardExpiresAt = stampRewardExpiresAt;
    transaction.update(profileRef, writes);
    transaction.create(jobRef, {
      serviceSubtotalCents: amountCents,
      discountPercent: discountRate * 100,
      discountCents,
      paidServiceCents,
      points,
      status: "paid",
      stampAwarded: earnsStamp || Boolean(stampCouponCode && isVip),
      stampRewardCouponCode: stampCouponCode || null,
      createdAt: now
    });
    if (subscriptionActive && points > 0) {
      transaction.create(profileRef.collection("points-history").doc(), {
        points,
        description: `Paid service job ${jobId}`,
        createdAt: now
      });
    }
    if (stampCouponCode) {
      transaction.update(stampCouponRef, {
        used: true,
        status: "redeemed",
        usedAt: now,
        redeemedJobId: jobId
      });
    }
    if (earnsStampReward) {
      transaction.create(profileRef.collection("coupons").doc(nextStampCouponCode), {
        rewardType: "vip-stamp",
        percent: 30,
        description: "VIP five-stamp reward: 30% off one service, stacked with the 10% VIP discount",
        used: false,
        createdAt: now,
        expiresAt: stampRewardExpiresAt
      });
      transaction.create(db.collection("coupon-index").doc(nextStampCouponCode), {
        uid,
        createdAt: now
      });
      writes.stampRewardCode = nextStampCouponCode;
    }
    result = {
      alreadyRecorded: false,
      points,
      discountCents,
      discountPercent: discountRate * 100,
      stampAwarded: earnsStamp,
      stampCount: storedCount,
      rewardCode: earnsStampReward ? nextStampCouponCode : null,
      message: earnsStampReward
        ? `Job recorded; ${discountRate * 100}% discount applied, ${points} points awarded, and VIP stamp reward code ${nextStampCouponCode} issued.`
        : stampCouponCode
          ? `Job recorded; 40% total discount applied, stamp coupon consumed, and your VIP stamp card reset to one stamp.`
          : `Job recorded; ${discountRate * 100}% discount applied, ${points} points awarded${earnsStamp ? " and one VIP stamp added." : ""}`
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
        subscriptionActive: subscriptionIsActive(profile),
        vipAddOnActive: vipIsActive(profile),
        vipActive: vipIsActive(profile),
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
      planId: data.planId || `${data.vipAddOn === true ? "vip" : "regular"}-${data.plan}`,
      planLabel: data.planLabel || `${data.vipAddOn === true ? "VIP" : "Regular"} ${data.plan === "monthly" ? "Monthly" : "Yearly"}`,
      vipAddOn: data.vipAddOn === true,
      price: data.price,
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
    const vipAddOn = membershipSnap.get("vipAddOn") === true;
    const profileData = profileSnap.data();
    const priorSubscriptionExpiry = profileData.subscriptionExpiresAt || profileData.vipExpiresAt;
    const subscriptionStart = priorSubscriptionExpiry && priorSubscriptionExpiry.toMillis() > now.toMillis()
      ? priorSubscriptionExpiry.toDate()
      : now.toDate();
    subscriptionStart.setMonth(subscriptionStart.getMonth() + months);
    const priorVipExpiry = profileData.vipExpiresAt;
    const priorVipActive = (profileData.vipAddOnActive === true || profileData.vipActive === true)
      && (!priorVipExpiry || priorVipExpiry.toMillis() > now.toMillis());
    const vipExpiry = vipAddOn
      ? (priorVipActive && priorVipExpiry ? priorVipExpiry.toDate() : now.toDate())
      : priorVipActive && priorVipExpiry && priorVipExpiry.toMillis() > now.toMillis()
        ? priorVipExpiry.toDate()
        : null;
    if (vipAddOn) vipExpiry.setMonth(vipExpiry.getMonth() + months);
    const vipRemainsActive = vipAddOn || (priorVipActive && (!priorVipExpiry || priorVipExpiry.toMillis() > now.toMillis()));
    const update = {
      subscriptionActive: true,
      subscriptionExpiresAt: Timestamp.fromDate(subscriptionStart),
      vipAddOnActive: vipRemainsActive,
      vipActive: vipRemainsActive,
      vipExpiresAt: vipExpiry ? Timestamp.fromDate(vipExpiry) : null,
      membershipPending: false
    };
    const hadVip = priorVipActive;
    if (vipAddOn && !hadVip && profileData.vipStampSeeded !== true) {
      update.stampCount = 1;
      update.vipStampSeeded = true;
    } else if (profileData.vipStampSeeded !== true && hadVip) {
      update.vipStampSeeded = true;
    }
    transaction.update(profileRef, update);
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
    if (couponSnap.get("rewardType") === "vip-stamp") {
      fail("failed-precondition", "VIP stamp rewards can only be redeemed against a completed service.");
    }
    if (couponSnap.get("used") === true) fail("failed-precondition", "This coupon has already been used.");
    if (couponSnap.get("expiresAt").toMillis() <= Date.now()) fail("failed-precondition", "This coupon has expired.");
    transaction.update(couponRef, { used: true, status: "used", usedAt: FieldValue.serverTimestamp() });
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

async function sendCustomerCleaningReminder(uid, profileRef, now) {
  const initialProfile = await profileRef.get();
  if (!initialProfile.exists || initialProfile.get("reminderOptIn") !== true) return;

  let lastCleanAt = initialProfile.get("lastCleanAt");
  if (!lastCleanAt) {
    const priorJobs = await profileRef.collection("jobs").orderBy("createdAt", "desc").limit(1).get();
    if (priorJobs.empty) return;
    lastCleanAt = priorJobs.docs[0].get("createdAt");
    if (!lastCleanAt) return;
  }

  const lastCleanMillis = lastCleanAt.toMillis();
  const reminderPeriod = Math.floor((now.toMillis() - lastCleanMillis) / REMINDER_INTERVAL_MS);
  if (reminderPeriod < 1) return;
  const reminderRef = profileRef.collection("reminders").doc(`clean-${lastCleanMillis}-${reminderPeriod}`);
  const created = await db.runTransaction(async transaction => {
    const [profileSnapshot, reminderSnapshot] = await Promise.all([
      transaction.get(profileRef),
      transaction.get(reminderRef)
    ]);
    if (!profileSnapshot.exists || profileSnapshot.get("reminderOptIn") !== true) return false;
    const currentLastCleanAt = profileSnapshot.get("lastCleanAt");
    if (currentLastCleanAt && currentLastCleanAt.toMillis() !== lastCleanMillis) return false;
    if (reminderSnapshot.exists) return true;
    transaction.update(profileRef, { lastCleanAt });
    transaction.create(reminderRef, {
      title: "Your car has been missing us!",
      message: "Your car has been missing us! It may be time for another clean. Call or text 650-333-9477 to book.",
      lastCleanAt,
      createdAt: FieldValue.serverTimestamp()
    });
    return true;
  });
  if (!created) return;

  const profileSnapshot = await profileRef.get();
  if (!profileSnapshot.exists || profileSnapshot.get("reminderOptIn") !== true) return;
  const phone = phoneForSms(profileSnapshot.get("phone"));
  const smsReminderOptOut = profileSnapshot.get("smsReminderOptOut") === true;
  let email;
  try {
    const user = await auth.getUser(uid);
    email = user.email;
  } catch (error) {
    console.error("Could not retrieve customer authentication record for a reminder.", error.code || "Auth error");
    throw new Error("Could not retrieve customer account for reminder delivery.");
  }
  if (!email) throw new Error("Customer account has no email address for reminder delivery.");

  const reminderMessage = "Your car has been missing us! It may be time for another clean. Call or text 650-333-9477 to book.";
  const deliveries = [
    ["email", () => sendCustomerReminderEmail(email, reminderMessage)],
    ["sms", phone && !smsReminderOptOut
      ? () => sendCustomerReminderSms(phone, reminderMessage)
      : async () => ({ skipped: true })]
  ];
  const failures = [];
  for (const [channel, deliver] of deliveries) {
    const claim = await claimNotificationChannel(reminderRef, channel);
    if (claim === false) continue;
    if (claim === "busy") {
      failures.push(`${channel} delivery is already in progress`);
      continue;
    }
    try {
      const result = await deliver();
      if (result && result.optOut) {
        await profileRef.update({ smsReminderOptOut: true });
      }
      await reminderRef.update({
        [`${channel}.status`]: result && result.skipped ? "skipped" : "sent",
        [`${channel}.sentAt`]: FieldValue.serverTimestamp(),
        [`${channel}.claimedAt`]: FieldValue.delete()
      });
    } catch (error) {
      console.error(`Customer cleaning reminder ${channel} delivery failed.`, error.code || "provider error");
      const httpStatus = typeof error.message === "string" ? error.message.match(/HTTP \d+/) : null;
      await reminderRef.update({
        [`${channel}.status`]: "pending",
        [`${channel}.claimedAt`]: FieldValue.delete(),
        [`${channel}.lastError`]: httpStatus ? `Delivery failed (${httpStatus[0]})` : "Delivery failed"
      });
      failures.push(`${channel} delivery failed`);
    }
  }
  if (failures.length) {
    throw new Error(`Customer cleaning reminder needs retry: ${failures.join(", ")}.`);
  }
}

async function sendCustomerReminderEmail(email, message) {
  const transporter = nodemailer.createTransport({
    host: "smtp-relay.brevo.com",
    port: 587,
    secure: false,
    auth: { user: brevoSmtpLogin.value(), pass: brevoSmtpKey.value() }
  });
  await transporter.sendMail({
    from: brevoSenderEmail.value(),
    to: email,
    subject: "Your car has been missing us!",
    text: `${message}\n\nEpic Cleaning\nCall or text 650-333-9477.`
  });
}

async function sendCustomerReminderSms(phone, message) {
  const accountSid = twilioAccountSid.value();
  const credentials = Buffer.from(`${accountSid}:${twilioAuthToken.value()}`).toString("base64");
  const body = new URLSearchParams({
    To: phone,
    From: twilioFromNumber.value(),
    Body: `${message} Reply STOP to opt out.`
  });
  const response = await fetch(
    `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`,
    {
      method: "POST",
      headers: {
        Authorization: `Basic ${credentials}`,
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body
    }
  );
  if (!response.ok) {
    const responseText = await response.text();
    let responseCode;
    try {
      responseCode = JSON.parse(responseText).code;
    } catch (error) {
      responseCode = null;
    }
    if (responseCode === 21610) return { skipped: true, optOut: true };
    throw new Error(`SMS provider returned HTTP ${response.status}.`);
  }
  return { sent: true };
}

exports.monthlyReminders = onSchedule({
  schedule: "0 10 * * *",
  timeZone: "America/Los_Angeles",
  timeoutSeconds: 540,
  secrets: [
    brevoSmtpLogin,
    brevoSmtpKey,
    brevoSenderEmail,
    twilioAccountSid,
    twilioAuthToken,
    twilioFromNumber
  ]
}, async () => {
  const now = Timestamp.now();
  const customers = await db.collection("customers").where("reminderOptIn", "==", true).get();
  const failures = [];
  for (const customer of customers.docs) {
    try {
      await sendCustomerCleaningReminder(customer.id, customer.ref, now);
    } catch (error) {
      console.error(`Cleaning reminder processing failed for customer ${customer.id}.`, error.message);
      failures.push(customer.id);
    }
  }
  if (failures.length) {
    throw new Error(`Cleaning reminders failed for ${failures.length} opted-in customer(s); the next daily run can retry.`);
  }
});
