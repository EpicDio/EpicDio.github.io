import { configured, auth, functions, storage, db } from "./firebase-client.js";
import {
  createUserWithEmailAndPassword, signInWithEmailAndPassword, sendPasswordResetEmail,
  signOut, onAuthStateChanged, updateProfile
} from "https://www.gstatic.com/firebasejs/10.12.5/firebase-auth.js";
import { httpsCallable } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-functions.js";
import { ref, uploadBytes } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-storage.js";
import { doc, getDoc } from "https://www.gstatic.com/firebasejs/10.12.5/firebase-firestore.js";

const call = (name, data = {}) => httpsCallable(functions, name)(data).then(result => result.data);
const byId = id => document.getElementById(id);
const formData = form => Object.fromEntries(new FormData(form).entries());

function message(element, text, isError = false) {
  if (!element) return;
  element.textContent = text;
  element.classList.toggle("error", isError);
  element.classList.toggle("success", !isError && Boolean(text));
}

function errorText(error) {
  const code = error?.code || "";
  if (code.includes("email-already-in-use")) return "That email already has an account. Log in or reset your password.";
  if (code.includes("weak-password")) return "Choose a password with at least 8 characters.";
  if (code.includes("invalid-credential") || code.includes("wrong-password")) return "Email or password is incorrect.";
  if (code.includes("too-many-requests")) return "Too many attempts. Please wait and try again.";
  if (code.includes("app-check")) return "App Check is not configured for this site yet. Ask the site owner to finish Firebase setup.";
  return error?.message || "Something went wrong. Please try again.";
}

function onSubmit(formId, messageId, handler) {
  const form = byId(formId);
  if (!form) return;
  form.addEventListener("submit", async event => {
    event.preventDefault();
    const status = byId(messageId);
    message(status, "Working…");
    try {
      await handler(formData(form), form);
    } catch (error) {
      message(status, errorText(error), true);
    }
  });
}

if (!configured) {
  const notice = byId("firebase-notice");
  if (notice) notice.hidden = false;
  const dashboardNotice = byId("dashboard-notice");
  if (dashboardNotice) dashboardNotice.textContent = "Rewards services are not configured. See the Firebase setup guide in README.md.";
  const adminNotice = byId("admin-notice");
  if (adminNotice) adminNotice.textContent = "Administrator tools are unavailable until Firebase is configured.";
  onSubmit("membership-form", "membership-message", async () => {
    throw new Error("You can view and select a plan now, but membership requests are unavailable until Firebase is configured.");
  });
}

if (configured) {
  let smsReminderOptOut = false;
  const offerPanel = byId("current-offer");
  if (offerPanel) getDoc(doc(db, "offers", "current")).then(snapshot => {
    if (!snapshot.exists() || snapshot.get("enabled") !== true) return;
    const title = document.createElement("strong");
    title.textContent = snapshot.get("title");
    const description = document.createElement("span");
    description.textContent = ` — ${snapshot.get("description")}`;
    offerPanel.replaceChildren(title, description);
    offerPanel.hidden = false;
  }).catch(error => console.error("Could not load current offer.", error));

  onSubmit("signup-form", "signup-message", async values => {
    if (values.password.length < 8) throw new Error("Choose a password with at least 8 characters.");
    const credential = await createUserWithEmailAndPassword(auth, values.email.trim(), values.password);
    await updateProfile(credential.user, { displayName: `${values.firstName.trim()} ${values.lastName.trim()}` });
    await call("createCustomerProfile", {
      firstName: values.firstName.trim(),
      lastName: values.lastName.trim(),
      phone: values.phone.trim()
    });
    window.location.href = "dashboard.html";
  });

  onSubmit("login-form", "login-message", async values => {
    await signInWithEmailAndPassword(auth, values.email.trim(), values.password);
    window.location.href = "dashboard.html";
  });

  onSubmit("reset-form", "reset-message", async values => {
    await sendPasswordResetEmail(auth, values.email.trim());
    message(byId("reset-message"), "If this email has an account, a password-reset message will arrive shortly.");
  });

  onSubmit("membership-form", "membership-message", async values => {
    if (!auth.currentUser) throw new Error("Please log in from the Epic Rewards page first.");
    const result = await call("requestMembership", {
      planId: values.plan,
      acknowledgedPayment: values.cashCheck === "on"
    });
    message(byId("membership-message"), `Request received (${result.status}) for ${result.planLabel}. It remains pending until cash/check payment is marked paid.`);
  });

  onSubmit("redeem-form", "redeem-message", async values => {
    const result = await call("redeemPoints", { points: Number(values.tier) });
    message(byId("redeem-message"), `Reward issued: ${result.code} for $${result.amount}. Use within 30 days.`);
    await loadDashboard();
  });

  onSubmit("evidence-form", "evidence-message", async (values, form) => {
    const user = auth.currentUser;
    if (!user) throw new Error("Please log in first.");
    const files = [form.elements.before.files[0], form.elements.after.files[0]];
    if (files.some(file => !file || file.size > 8 * 1024 * 1024)) throw new Error("Choose two photos smaller than 8 MB each.");
    if (files.some(file => !["image/jpeg", "image/png", "image/webp"].includes(file.type))) throw new Error("Use JPEG, PNG, or WebP images.");
    const nonce = crypto.randomUUID();
    const paths = [];
    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      const extension = file.type === "image/jpeg" ? "jpg" : file.type.split("/")[1];
      const path = `customer-uploads/${user.uid}/${Date.now()}-${nonce}-${index}.${extension}`;
      await uploadBytes(ref(storage, path), file, { contentType: file.type });
      paths.push(path);
    }
    const result = await call("savePhotoRecord", { beforePath: paths[0], afterPath: paths[1] });
    message(byId("evidence-message"), result.message);
    form.reset();
  });

  const logout = byId("logout-button") || byId("admin-logout");
  if (logout) logout.addEventListener("click", () => signOut(auth).then(() => { window.location.href = "rewards.html"; }));

  const optIn = byId("reminder-opt-in");
  if (optIn) optIn.addEventListener("change", async () => {
    try {
      await call("setReminderPreference", { enabled: optIn.checked });
      message(byId("dashboard-message"), optIn.checked ? "30-day cleaning reminders enabled." : "Cleaning reminders disabled.");
      renderReminderPreference({
        reminderOptIn: optIn.checked,
        smsReminderOptOut
      });
    } catch (error) {
      optIn.checked = !optIn.checked;
      message(byId("dashboard-message"), errorText(error), true);
    }
  });

  const deleteButton = byId("delete-account-button");
  if (deleteButton) deleteButton.addEventListener("click", async () => {
    if (!window.confirm("Permanently delete your account, rewards, and private photos? This cannot be undone.")) return;
    try {
      await call("deleteCustomerAccount");
      window.location.href = "index.html";
    } catch (error) {
      message(byId("dashboard-message"), errorText(error), true);
    }
  });

  async function loadDashboard() {
    if (!byId("dashboard-content") || !auth.currentUser) return;
    try {
      const data = await call("getCustomerDashboard");
      const profile = data.profile;
      byId("dashboard-greeting").textContent = `Welcome, ${profile.firstName}.`;
      byId("points-balance").textContent = String(profile.pointsBalance || 0);
      byId("vip-status").textContent = profile.subscriptionActive
        ? `Subscription active through ${dateText(profile.subscriptionExpiresAt)}${profile.membershipPending ? " · renewal pending payment" : ""}`
        : (profile.membershipPending ? "Subscription request pending cash/check payment confirmation." : "No active subscription");
      byId("discount-status").textContent = profile.vipAddOnActive
        ? `VIP add-on active through ${dateText(profile.vipExpiresAt)} · 10% service discount`
        : profile.subscriptionActive ? "Regular subscriber · 5% service discount" : "Subscribe to earn 5 points per $1 and receive the regular 5% service discount.";
      byId("reminder-opt-in").checked = Boolean(profile.reminderOptIn);
      smsReminderOptOut = Boolean(profile.smsReminderOptOut);
      renderReminderPreference(profile);
      const reminder = byId("monthly-reminder");
      if (reminder && data.reminder && profile.reminderOptIn) {
        reminder.textContent = data.reminder.message;
        reminder.hidden = false;
      } else if (reminder) {
        reminder.hidden = true;
      }
      byId("stamp-card").replaceChildren(...Array.from({ length: 5 }, (_, index) => {
        const stamp = document.createElement("span");
        stamp.className = `stamp${index < (profile.stampCount || 0) ? " filled" : ""}`;
        stamp.textContent = index < (profile.stampCount || 0) ? "★" : String(index + 1);
        return stamp;
      }));
      byId("stamp-card").setAttribute("aria-label", `${profile.stampCount || 0} of 5 VIP stamps`);
      byId("stamp-explanation").textContent = profile.vipAddOnActive
        ? "VIP starts with one stamp. Each completed, paid service adds one. At five stamps, redeem your 30% stamp reward with the 10% VIP discount for 40% off one service."
        : "The five-stamp card is included with the VIP add-on. VIP starts with one stamp; each completed, paid service adds one.";
      const stampStatus = byId("stamp-status");
      if (profile.stampCount >= 5) {
        const stampCoupon = data.coupons.find(coupon => coupon.rewardType === "vip-stamp" && !coupon.used);
        stampStatus.textContent = !profile.vipAddOnActive
          ? "Five VIP stamps are saved. Reactivate the VIP add-on to redeem your 30% stamp reward with the 10% VIP discount."
          : stampCoupon
            ? `Stamp reward ready: ${stampCoupon.code} · 30% + 10% VIP = 40% off one service · expires ${dateText(stampCoupon.expiresAt)}. Give this code to the owner when booking.`
            : "Five stamps reached. Your reward coupon is being prepared.";
      } else {
        stampStatus.textContent = profile.vipAddOnActive
          ? `${5 - (profile.stampCount || 0)} more completed service${5 - (profile.stampCount || 0) === 1 ? "" : "s"} until your 30% stamp reward.`
          : "Activate VIP to start the stamp card.";
      }
      const coupons = byId("coupon-list");
      coupons.replaceChildren();
      for (const coupon of data.coupons) {
        const row = document.createElement("li");
        row.innerHTML = '<span class="coupon-code"></span> — ';
        row.querySelector(".coupon-code").textContent = coupon.code;
        const reward = document.createElement("span");
        reward.textContent = coupon.rewardType === "vip-stamp"
          ? "30% stamp reward + 10% VIP (40% off one service)"
          : `$${Number(coupon.amount).toFixed(2)} points reward`;
        const detail = document.createElement("span");
        detail.textContent = ` · ${coupon.status === "expired" ? "expired" : coupon.used ? "used" : `expires ${dateText(coupon.expiresAt)}`}`;
        row.append(reward, detail);
        coupons.append(row);
      }
      if (!data.coupons.length) coupons.textContent = "No coupons yet.";
      const history = byId("points-history");
      history.replaceChildren();
      for (const item of data.history) {
        const row = document.createElement("li");
        row.textContent = `${item.points > 0 ? "+" : ""}${item.points} points · ${item.description} · ${dateText(item.createdAt)}`;
        history.append(row);
      }
      if (!data.history.length) history.textContent = "No points activity yet.";
      const rewardTimer = byId("reward-timer");
      rewardTimer.dataset.expiresAt = profile.stampRewardExpiresAt || "";
      renderRewardTimer();
      byId("dashboard-content").hidden = false;
      byId("dashboard-notice").hidden = true;
    } catch (error) {
      message(byId("dashboard-notice"), errorText(error), true);
    }
  }

  function dateText(value) {
    if (!value) return "—";
    const date = value.seconds ? new Date(value.seconds * 1000) : new Date(value);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString();
  }

  function countdownText(value) {
    const expires = new Date(value).getTime();
    const remaining = Math.max(0, expires - Date.now());
    const days = Math.floor(remaining / 86400000);
    const hours = Math.floor((remaining % 86400000) / 3600000);
    const minutes = Math.floor((remaining % 3600000) / 60000);
    return remaining ? `${days}d ${hours}h ${minutes}m remaining` : "expired";
  }

  function renderRewardTimer() {
    const rewardTimer = byId("reward-timer");
    if (!rewardTimer) return;
    const expiry = rewardTimer.dataset.expiresAt;
    rewardTimer.textContent = expiry
      ? `Your VIP 30% stamp reward expires ${dateText(expiry)} (${countdownText(expiry)}).`
      : "Five VIP stamps unlock 30% off one service, stacked with the 10% VIP discount.";
  }

  if (byId("reward-timer")) window.setInterval(renderRewardTimer, 60000);

  function renderReminderPreference(profile) {
    const status = byId("reminder-channel-status");
    if (!status) return;
    if (!profile.reminderOptIn) {
      status.textContent = "Email and SMS reminders are off.";
    } else if (profile.smsReminderOptOut) {
      status.textContent = "Email reminders are on. SMS reminders are off because this number replied STOP.";
    } else {
      status.textContent = "Email reminders are on. SMS reminders will be sent if a valid phone number is on your account.";
    }
  }

  if (byId("dashboard-content")) {
    onAuthStateChanged(auth, user => {
      if (!user) {
        byId("dashboard-notice").innerHTML = 'You are not signed in. <a class="text-link" href="rewards.html#login">Log in</a> to continue.';
        return;
      }
      loadDashboard();
    });
  }

  const adminNotice = byId("admin-notice");
  if (adminNotice) onAuthStateChanged(auth, async user => {
    if (!user) {
      adminNotice.innerHTML = 'Sign in with the owner account at <a class="text-link" href="rewards.html#login">Epic Rewards</a>, then return here.';
      return;
    }
    try {
      await call("adminListCustomers");
      byId("admin-content").hidden = false;
      adminNotice.textContent = "Administrator access verified.";
      await refreshAdmin();
    } catch (error) {
      adminNotice.textContent = error.code?.includes("permission-denied")
        ? "This signed-in account does not have administrator access."
        : errorText(error);
    }
  });

  async function refreshAdmin() {
    const [customers, memberships] = await Promise.all([
      call("adminListCustomers"), call("adminListMembershipRequests")
    ]);
    const customerRows = byId("customer-rows");
    customerRows.replaceChildren();
    for (const customer of customers.customers) {
      const row = document.createElement("tr");
      const values = [customer.uid, `${customer.firstName} ${customer.lastName}`, customer.phone || "—", dateText(customer.createdAt), customer.vipActive ? "Active" : "No", customer.pointsBalance];
      for (const value of values) {
        const cell = document.createElement("td");
        cell.textContent = String(value);
        row.append(cell);
      }
      customerRows.append(row);
    }
    const membershipRows = byId("membership-rows");
    membershipRows.replaceChildren();
    for (const membership of memberships.requests) {
      const row = document.createElement("tr");
      const membershipPlan = membership.planLabel;
      const membershipPrice = `$${membership.price}${membership.plan === "monthly" ? " / month" : " / year"}`;
      [membership.customerName, membership.phone || "—", membershipPlan, membershipPrice, membership.status].forEach(value => {
        const cell = document.createElement("td");
        cell.textContent = value;
        row.append(cell);
      });
      const action = document.createElement("td");
      if (membership.status === "pending") {
        const button = document.createElement("button");
        button.className = "btn btn-primary";
        button.type = "button";
        button.textContent = "Mark cash/check paid";
        button.addEventListener("click", async () => {
          try {
            await call("markMembershipPaid", { uid: membership.uid, membershipId: membership.id });
            await refreshAdmin();
          } catch (error) { window.alert(errorText(error)); }
        });
        action.append(button);
      } else action.textContent = "—";
      row.append(action);
      membershipRows.append(row);
    }
  }

  const refresh = byId("refresh-customers");
  if (refresh) refresh.addEventListener("click", () => refreshAdmin().catch(error => message(adminNotice, errorText(error), true)));

  onSubmit("job-form", "job-message", async values => {
    const result = await call("completePaidJob", {
      uid: values.uid.trim(),
      amountCents: Math.round(Number(values.amount) * 100),
    jobId: values.jobId.trim(),
    stampCouponCode: values.stampCoupon.trim()
    });
    message(byId("job-message"), result.message);
    await refreshAdmin();
  });
  onSubmit("points-form", "points-message", async values => {
    await call("adminAddPoints", { uid: values.uid.trim(), points: Number(values.points), reason: values.reason.trim() });
    message(byId("points-message"), "Points added.");
    await refreshAdmin();
  });
  onSubmit("coupon-form", "coupon-message", async values => {
    await call("adminMarkCouponUsed", { code: values.code.trim() });
    message(byId("coupon-message"), "Coupon marked used.");
  });
  onSubmit("offer-form", "offer-message", async values => {
    await call("adminUpdateOffer", { title: values.title.trim(), description: values.description.trim(), enabled: values.enabled === "on" });
    message(byId("offer-message"), "Offer saved.");
  });
}
