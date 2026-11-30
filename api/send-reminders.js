// Runs once per minute (external cron, e.g. cron-job.org).
// Finds due reminders in Firestore and delivers Web Push notifications.
//
// Required Vercel env vars:
//   CRON_SECRET              - shared secret; cron sends ?key=<secret> or x-cron-key header
//   FIREBASE_SERVICE_ACCOUNT - Firebase service-account JSON (single-line string)
//   VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY / VAPID_SUBJECT
import admin from "firebase-admin";
import webpush from "web-push";

// All repeat arithmetic ("same wall-clock time tomorrow") must happen in the
// user's timezone, incl. DST — Node respects TZ for local Date methods.
process.env.TZ = "Asia/Jerusalem";

// Next occurrence of a repeating reminder, strictly after `now`.
// monthly = same date each month (clamped to month length);
// monthly-weekday = same nth-weekday (e.g. first Saturday).
function nextOccurrence(at, repeat, now) {
  const orig = new Date(at);
  const origDay = orig.getDate();
  const weekday = orig.getDay();
  const nth = Math.ceil(origDay / 7);
  const d = new Date(at);
  const step = () => {
    if (repeat === "hourly") d.setTime(d.getTime() + 3600e3);
    else if (repeat === "daily") d.setDate(d.getDate() + 1);
    else if (repeat === "weekly") d.setDate(d.getDate() + 7);
    else if (repeat === "monthly") {
      d.setDate(1); d.setMonth(d.getMonth() + 1);
      const dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      d.setDate(Math.min(origDay, dim));
    } else if (repeat === "monthly-weekday") {
      d.setDate(1); d.setMonth(d.getMonth() + 1);
      let day = 1 + ((weekday - d.getDay() + 7) % 7) + (nth - 1) * 7;
      const dim = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      if (day > dim) day -= 7; // no 5th such weekday this month — use the last
      d.setDate(day);
    } else if (repeat === "yearly") d.setFullYear(d.getFullYear() + 1);
    else return false;
    return true;
  };
  let guard = 0;
  do { if (!step() || ++guard > 500) return null; } while (d.getTime() <= now);
  return d.getTime();
}

function init() {
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)),
    });
  }
  webpush.setVapidDetails(
    process.env.VAPID_SUBJECT || "mailto:admin@ideaflow.app",
    process.env.VAPID_PUBLIC_KEY,
    process.env.VAPID_PRIVATE_KEY
  );
}

export default async function handler(req, res) {
  const key = req.query?.key || req.headers["x-cron-key"];
  if (!process.env.CRON_SECRET || key !== process.env.CRON_SECRET) {
    return res.status(401).json({ error: "unauthorized" });
  }

  try {
    init();
    const db = admin.firestore();
    const now = Date.now();
    let fired = 0, sent = 0, pruned = 0;

    const due = await db.collection("reminders").where("at", "<=", now).limit(200).get();

    // Group by uid so each user's subscriptions are fetched once.
    const byUid = {};
    due.forEach(d => {
      const r = d.data();
      if (!r?.uid) return;
      (byUid[r.uid] = byUid[r.uid] || []).push({ ref: d.ref, ...r });
    });

    for (const [uid, reminders] of Object.entries(byUid)) {
      const subsSnap = await db.collection("pushSubs").where("uid", "==", uid).get();
      const subs = subsSnap.docs;

      for (const r of reminders) {
        const payload = JSON.stringify({
          title: r.repeat ? "🔁 תזכורת חוזרת — IdeaFlow" : "💡 תזכורת — IdeaFlow",
          body: (r.text || "").slice(0, 180) || "תזכורת",
          ideaId: r.ideaId,
          uid, // enables the SW's background-snooze action buttons
          kind: "reminder",
          url: `/?idea=${encodeURIComponent(r.ideaId)}`,
        });

        await Promise.all(subs.map(async sd => {
          const sub = sd.data();
          if (!sub?.endpoint || !sub?.keys) return;
          try {
            await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
            sent++;
          } catch (e) {
            if (e.statusCode === 404 || e.statusCode === 410) {
              await sd.ref.delete();
              pruned++;
            }
          }
        }));

        // Repeating reminders reschedule instead of dying; the idea doc is
        // updated too so the card chip shows the next occurrence. Always compute
        // from the immutable anchor (the original time), so a snooze that moved
        // `at` never drifts the recurring rhythm.
        const next = r.repeat ? nextOccurrence(r.anchor || r.at, r.repeat, now) : null;
        if (next) {
          await r.ref.update({ at: next });
          try {
            await db.doc(`users/${uid}/ideas/${r.ideaId}`).update({ remindAt: next, updatedAt: now });
          } catch {
            await r.ref.delete(); // idea was deleted — stop repeating
          }
        } else {
          await r.ref.delete();
        }
        fired++;
      }
    }

    // ── Nightly digest at 20:00 Israel time ──────────────────────────────────
    // "You have N unassigned ideas in your inbox" — once per day per user,
    // deduped via /digests/{uid} so overlapping cron calls can't double-send.
    // OFF since 30.11.2026: the inbox tab is retired (notes are the capture
    // surface), so the digest nagged about ideas nobody could see. Flip to re-enable.
    const DIGEST_ON = false;
    let digests = 0;
    const ilTime = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Jerusalem", hour: "2-digit", minute: "2-digit", hour12: false,
    }).format(new Date());
    if (DIGEST_ON && ilTime === "20:00") {
      const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Jerusalem" }).format(new Date());
      const subsAll = await db.collection("pushSubs").get();
      const subsByUid = {};
      subsAll.forEach(d => {
        const s = d.data();
        if (s?.uid) (subsByUid[s.uid] = subsByUid[s.uid] || []).push(d);
      });

      for (const [uid, subs] of Object.entries(subsByUid)) {
        const marker = db.collection("digests").doc(uid);
        const m = await marker.get();
        if (m.exists && m.data().date === today) continue;
        await marker.set({ date: today });

        const inbox = await db.collection("users").doc(uid)
          .collection("ideas").where("status", "==", "inbox").get();
        const n = inbox.size;
        if (n === 0) continue;

        const payload = JSON.stringify({
          title: "💡 IdeaFlow",
          body: n === 1
            ? "יש לך רעיון אחד באינבוקס שמחכה לשיוך"
            : `יש לך ${n} רעיונות באינבוקס שמחכים לשיוך`,
          ideaId: "digest",
          url: "/",
        });
        await Promise.all(subs.map(async sd => {
          const sub = sd.data();
          if (!sub?.endpoint || !sub?.keys) return;
          try {
            await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
          } catch (e) {
            if (e.statusCode === 404 || e.statusCode === 410) await sd.ref.delete();
          }
        }));
        digests++;
      }
    }

    // ── Share notifications (comments / new shared ideas) ────────────────────
    // Queued by clients in /notifications. Delivered here; unmatched ones are
    // kept for a retry window (a guest's device may register moments later).
    let notified = 0, notifUnmatched = 0;
    const nSnap = await db.collection("notifications").limit(100).get();
    const notifQueued = nSnap.size;
    for (const nd of nSnap.docs) {
      const n = nd.data() || {};
      let subs = [];
      if (n.toUid) {
        subs = (await db.collection("pushSubs").where("uid", "==", n.toUid).get()).docs;
      } else if (n.toEmail) {
        subs = (await db.collection("pushSubs").where("email", "==", n.toEmail).get()).docs;
      }

      if (!subs.length) {
        notifUnmatched++;
        // No registered device (yet) — retry for up to 6 hours, then give up.
        if ((n.createdAt || 0) < now - 6 * 3600e3) await nd.ref.delete();
        continue;
      }

      const payload = JSON.stringify({
        title: n.title || "IdeaFlow",
        body: (n.body || "").slice(0, 180),
        ideaId: n.ideaId || "share",
        url: n.url || "/",
      });
      await Promise.all(subs.map(async sd => {
        const sub = sd.data();
        if (!sub?.endpoint || !sub?.keys) return;
        try {
          await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, payload);
          notified++;
        } catch (e) {
          if (e.statusCode === 404 || e.statusCode === 410) await sd.ref.delete();
        }
      }));
      await nd.ref.delete();
    }

    // Diagnostics: ?diag=1 adds a masked summary of registered devices,
    // so "why didn't X get a push" is answerable without guessing.
    let diag;
    if (req.query?.diag === "1") {
      const all = await db.collection("pushSubs").get();
      const mask = s => (s || "").replace(/^(.{2}).*(@.*)$/, "$1***$2") || "(אין)";
      diag = {
        devices: all.docs.map(d => {
          const s = d.data();
          return { uid: (s.uid || "").slice(0, 6) + "…", email: mask(s.email), hasEmail: !!s.email };
        }),
      };
    }

    return res.status(200).json({ ok: true, now, fired, sent, pruned, digests, notified, notifQueued, notifUnmatched, diag });
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
}
