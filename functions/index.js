const { onDocumentCreated, onDocumentUpdated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const { onSchedule } = require("firebase-functions/v2/scheduler");
const { setGlobalOptions } = require("firebase-functions/v2");
const { defineSecret } = require("firebase-functions/params");
// Les événements Firebase Auth (création / suppression de compte) n'existent qu'en v1.
const functionsV1 = require("firebase-functions/v1");
const admin = require("firebase-admin");

admin.initializeApp();
const db = admin.firestore();

// Europe/Paris : garde les fonctions près des chauffeurs, ça réduit la latence.
// maxInstances 30 : notifyNewRide occupe une instance pendant les 30 s de priorité, il en
// faut assez pour que plusieurs courses postées en même temps ne retardent pas les notifications.
setGlobalOptions({ region: "europe-west1", maxInstances: 30 });

// Doit correspondre exactement à l'email admin utilisé dans firestore.rules et App.jsx.
const ADMIN_EMAIL = "taxi-vsl67@hotmail.com";

// --- Ces valeurs doivent rester alignées avec celles de src/App.jsx ---
const PRIORITY_WINDOW_MS = 30 * 1000;
const PRIORITY_RADIUS_KM = 1.0;
const PRIORITY_MAX_DRIVERS = 3;

// Une position n'est prise en compte que si elle est récente : un chauffeur
// dont le téléphone n'a rien envoyé depuis 15 min n'est probablement plus
// en service, inutile de lui réserver une course en priorité.
const POSITION_FRESH_MS = 15 * 60 * 1000;

function distanceKm(a, b) {
  if (!a || !b || a.lat == null || a.lng == null || b.lat == null || b.lng == null) return null;
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.sin(dLng / 2) ** 2 * Math.cos(lat1) * Math.cos(lat2);
  return 2 * R * Math.asin(Math.sqrt(h));
}

function ridePickupCoords(ride) {
  if (ride.departLat != null && ride.departLng != null) {
    return { lat: ride.departLat, lng: ride.departLng };
  }
  if (ride.lat != null && ride.lng != null) return { lat: ride.lat, lng: ride.lng };
  return null;
}

// Seul calcul de priorité (l'appli lit le résultat, ride.priorityDrivers) : les
// chauffeurs situés à moins de PRIORITY_RADIUS_KM de la prise en charge, les plus
// proches d'abord, plafonné à 3. Si personne n'est dans le rayon, la liste est vide et la course part
// tout de suite à tout le monde.
function computePriorityDrivers(ride, positions) {
  const origin = ridePickupCoords(ride);
  if (!origin) return [];
  const now = Date.now();
  const candidates = [];
  for (const [name, pos] of Object.entries(positions)) {
    if (name === ride.postedBy) continue;
    if (pos.updatedAt && now - pos.updatedAt > POSITION_FRESH_MS) continue;
    const d = distanceKm(origin, pos);
    if (d != null && d <= PRIORITY_RADIUS_KM) candidates.push({ name, dist: d });
  }
  candidates.sort((a, b) => a.dist - b.dist);
  return candidates.slice(0, PRIORITY_MAX_DRIVERS);
}

// Seulement les chauffeurs en service : relire toutes les positions (y compris celles des
// chauffeurs partis depuis des heures) à chaque course coûterait une lecture par inscrit.
async function loadPositions() {
  const snap = await db.collection("positions").where("updatedAt", ">=", Date.now() - POSITION_FRESH_MS).get();
  const positions = {};
  snap.forEach((d) => {
    positions[d.id] = d.data();
  });
  return positions;
}

// Un chauffeur a un jeton par appareil (map "devices" : identifiant d'appareil -> { token },
// écrite par registerFcmToken). "tokens" (map par jeton) et "token" (champ unique) sont les
// anciens formats, encore présents chez ceux qui n'ont pas rouvert l'appli depuis.
function tokensOf(data) {
  if (!data) return [];
  const set = new Set(Object.keys(data.tokens || {}));
  Object.values(data.devices || {}).forEach((d) => d && d.token && set.add(d.token));
  if (data.token) set.add(data.token);
  return [...set];
}

async function tokensFor(driverNames) {
  const out = [];
  await Promise.all(
    driverNames.map(async (name) => {
      const doc = await db.collection("fcmTokens").doc(name).get();
      const tokens = doc.exists ? tokensOf(doc.data()) : [];
      // Log temporaire pour diagnostiquer les push qui n'arrivent jamais : permet de
      // voir si le token existe côté serveur avant même d'essayer l'envoi FCM.
      console.log(`tokensFor: "${name}" -> doc exists=${doc.exists}, ${tokens.length} appareil(s)`);
      tokens.forEach((token) => out.push({ name, token }));
    })
  );
  return out;
}

// Tous les chauffeurs ayant activé les notifications, qu'ils partagent leur
// position ou non. C'est volontairement plus large que la liste des positions :
// un chauffeur qui n'a pas activé le GPS ne peut pas être prioritaire, mais il
// doit quand même être prévenu qu'une course est disponible.
async function allTokensExcept(excludedNames) {
  const snap = await db.collection("fcmTokens").get();
  const out = [];
  snap.forEach((d) => {
    if (excludedNames.includes(d.id)) return;
    tokensOf(d.data()).forEach((token) => out.push({ name: d.id, token }));
  });
  return out;
}

// Envoie le push et nettoie au passage les jetons devenus invalides
// (appli désinstallée, navigateur réinitialisé...), sinon la collection
// se remplit de jetons morts au fil des mois.
async function sendTo(entries, payload) {
  if (entries.length === 0) {
    console.log("sendTo: no token entries, nothing to send.");
    return;
  }
  const res = await admin.messaging().sendEachForMulticast({
    tokens: entries.map((e) => e.token),
    notification: payload.notification,
    data: payload.data,
    webpush: {
      // Sans l'en-tête Urgency, le service de push (celui de Chrome sur Android
      // en particulier) traite la notification comme "normal" et peut la
      // retarder de plusieurs minutes en mode Doze/économie de batterie. "high"
      // force une livraison immédiate même téléphone en veille.
      headers: { Urgency: "high" },
      notification: {
        icon: "/icon-192.png",
        // Android n'affiche que la transparence du badge (barre d'état) : il faut un
        // dessin blanc sur fond transparent, sinon on obtient un carré blanc.
        badge: "/badge-96.png",
        requireInteraction: payload.requireInteraction === true,
        tag: payload.data.rideId,
        // Fait re-sonner une notif qui remplace la précédente de la même course (prise,
        // départ, fin…) — c'est désormais Firebase qui l'affiche, plus le service worker.
        renotify: true,
      },
      fcmOptions: { link: "/" },
    },
  });

  console.log(
    `sendTo: ${res.successCount} succeeded, ${res.failureCount} failed, for [${entries.map((e) => e.name).join(", ")}]`
  );
  const stale = [];
  res.responses.forEach((r, i) => {
    const code = r.error && r.error.code;
    if (code) {
      console.log(`sendTo: failure for "${entries[i].name}": ${code} — ${r.error.message}`);
    }
    if (
      code === "messaging/registration-token-not-registered" ||
      code === "messaging/invalid-registration-token"
    ) {
      stale.push(entries[i]);
    }
  });
  // On ne retire que le jeton mort : les autres appareils du chauffeur restent abonnés.
  await Promise.all(
    stale.map(async ({ name, token }) => {
      const ref = db.collection("fcmTokens").doc(name);
      try {
        const snap = await ref.get();
        if (!snap.exists) return;
        const del = admin.firestore.FieldValue.delete();
        const data = snap.data();
        const args = [new admin.firestore.FieldPath("tokens", token), del];
        if (data.token === token) args.push("token", del);
        for (const [deviceId, d] of Object.entries(data.devices || {})) {
          if (d && d.token === token) args.push(new admin.firestore.FieldPath("devices", deviceId), del);
        }
        await ref.update(...args);
      } catch {}
    })
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rideData = (rideId, ride) => ({
  rideId,
  depart: String(ride.depart || ""),
  arrivee: String(ride.arrivee || ""),
  heure: String(ride.heure || ""),
});

// Course envoyée à un ou plusieurs chauffeurs choisis (assignees ; anciennes courses : un
// seul, assignedTo). assignRefused : ceux qui l'ont refusée ou relâchée. Mêmes helpers
// que rideAssignees / rideAssigneesPending dans src/firebase.js.
const assigneesOf = (r) => (Array.isArray(r?.assignees) ? r.assignees : r?.assignedTo ? [r.assignedTo] : []);
const refusedOf = (r) => (Array.isArray(r?.assignRefused) ? r.assignRefused
  : r?.assignStatus === "refusee" && r?.assignedTo ? [r.assignedTo] : []);
const pendingOf = (r) => assigneesOf(r).filter((n) => !refusedOf(r).includes(n));

// Qui peut lire la course (règles Firestore) : "*" = tous les chauffeurs ; course envoyée à
// des chauffeurs choisis = le posteur et ces chauffeurs seulement. Champ tenu UNIQUEMENT par le
// serveur (à la création et à chaque changement des chauffeurs choisis) : l'appli ne l'écrit
// jamais, les règles le lui interdisent. Le posteur et le preneur lisent de toute façon la
// course (règles : postedBy / takenBy), même dans la seconde où le champ n'est pas encore écrit.
function visibleToFor(ride) {
  const a = assigneesOf(ride);
  return a.length ? [...new Set([ride.postedBy, ...a].filter(Boolean))] : ["*"];
}
function visibleToStale(ride) {
  const want = visibleToFor(ride);
  const have = Array.isArray(ride.visibleTo) ? ride.visibleTo : null;
  return !have || have.length !== want.length || have.some((n, i) => n !== want[i]);
}

async function notifyAssignees(rideId, ride, names) {
  if (names.length === 0) return;
  const others = assigneesOf(ride).length - 1;
  await sendTo(await tokensFor(names), {
    notification: {
      title: ride.urgent ? "🚨 Course urgente pour toi" : "📨 Course pour toi",
      body: `${ride.postedBy} t'envoie : ${ride.depart} → ${ride.arrivee}${ride.heure ? ` — ${ride.heure}` : ""}`
        + (others > 0 ? ` (proposée à ${others + 1} chauffeurs, le premier qui accepte l'obtient)` : ""),
    },
    data: { ...rideData(rideId, ride), priority: "true", shared: String(others > 0) },
    requireInteraction: true,
  });
}

// Course (r)envoyée ou relâchée : le chrono des relances repart de zéro. Cette écriture
// redéclenche notifyRideStatusChange, qui n'y voit aucun changement à notifier.
function restartAssignClock(rideId) {
  return db.collection("rides").doc(rideId).update({
    assignSentAt: Date.now(),
    assignNudgedAt: admin.firestore.FieldValue.delete(),
    assignPosterAlertedAt: admin.firestore.FieldValue.delete(),
  }).catch((e) => console.error(`chrono relance ${rideId}:`, e.message));
}

// Réponses des chauffeurs choisis et changements de destinataires.
// Renvoie true si l'événement a été entièrement traité ici.
async function handleAssignmentChange(rideId, before, after) {
  if (after.deleted) return false;

  // Un des chauffeurs choisis accepte (le premier) : on prévient le posteur.
  if (before.status === "disponible" && after.status === "prise" && assigneesOf(after).includes(after.takenBy)) {
    await sendTo(await tokensFor([after.postedBy]), {
      notification: { title: "✅ Course acceptée", body: `${after.takenBy} prend ${after.depart} → ${after.arrivee}` },
      data: rideData(rideId, after),
    });
    return true;
  }
  if (after.status !== "disponible") return false;

  // Relâchée par celui qui l'avait acceptée : elle repart aux autres choisis. Le posteur
  // est prévenu du relâchement par la suite de notifyRideStatusChange (return false).
  if (before.status === "prise" && assigneesOf(after).length > 0) {
    await restartAssignClock(rideId);
    await notifyAssignees(rideId, after, pendingOf(after));
    return false;
  }
  if (before.status !== "disponible") return false;

  const wasAssigned = assigneesOf(before).length > 0;
  const isAssigned = assigneesOf(after).length > 0;
  // Le posteur la publie à tous : annoncée comme une nouvelle course, sans priorité.
  if (wasAssigned && !isAssigned) {
    const others = await allTokensExcept([after.postedBy]);
    await sendTo(others, {
      notification: {
        title: after.urgent ? "🚨 Course urgente disponible" : "Nouvelle course disponible",
        body: `${after.depart} → ${after.arrivee} — ${after.heure || ""}`.trim(),
      },
      data: { ...rideData(rideId, after), priority: "false", shared: "false" },
    });
    return true;
  }
  if (!isAssigned) return false;

  // Le posteur la (r)envoie : on prévient ceux à qui elle vient d'être proposée.
  const newlyPending = pendingOf(after).filter((n) => !pendingOf(before).includes(n));
  if (newlyPending.length > 0) {
    await restartAssignClock(rideId);
    await notifyAssignees(rideId, after, newlyPending);
    return true;
  }
  // Le dernier chauffeur choisi encore en lice vient de refuser : elle revient au posteur.
  if (pendingOf(before).length > 0 && pendingOf(after).length === 0) {
    const refused = refusedOf(after);
    await sendTo(await tokensFor([after.postedBy]), {
      notification: {
        title: "❌ Course refusée",
        body: `${refused.length > 1 ? "Tous les chauffeurs choisis ont refusé" : `${refused[0]} ne prend pas`} ${after.depart} → ${after.arrivee} — à toi de choisir la suite.`,
      },
      data: rideData(rideId, after),
    });
    return true;
  }
  return false;
}

exports.notifyNewRide = onDocumentCreated(
  // La fonction attend toute la fenêtre de priorité (30 s) avant de prévenir les autres : marge large.
  { document: "rides/{rideId}", timeoutSeconds: 120 },
  async (event) => {
    const snap = event.data;
    if (!snap) return;
    const ride = snap.data();
    if (!ride) return;
    const visibleTo = visibleToFor(ride);
    if (ride.status !== "disponible") {
      // La course a pu être effacée entre-temps (admin) : rien à faire alors.
      await snap.ref.update({ visibleTo }).catch((e) => console.warn(`visibleTo ${event.params.rideId}:`, e.message));
      return;
    }

    // Course envoyée par le posteur à des chauffeurs choisis : pas de priorité géographique,
    // on ne prévient qu'eux. priorityDrivers vide = ouverte à tous tout de suite si le
    // posteur la publie plus tard (les règles exigent que le champ existe).
    if (assigneesOf(ride).length > 0) {
      // assignSentAt : départ du chrono des relances (sendAssignmentNudges).
      await snap.ref.update({ priorityDrivers: [], priorityUntil: 0, assignSentAt: ride.createdAt || Date.now(), visibleTo });
      await notifyAssignees(event.params.rideId, ride, pendingOf(ride));
      return;
    }

    const positions = await loadPositions();
    const priority = computePriorityDrivers(ride, positions);
    const priorityNames = priority.map((p) => p.name);
    const shared = priority.length > 1;

    // Écrit la liste des chauffeurs prioritaires (et la fin de la fenêtre) directement sur le
    // document, le plus tôt possible après la création. C'est cette valeur, écrite par une
    // Cloud Function de confiance (donc jamais falsifiable par un client), que les règles de
    // sécurité Firestore utilisent pour interdire réellement à un chauffeur non prioritaire de
    // prendre la course avant tout le monde — l'app cliente ne faisait jusqu'ici que masquer le
    // bouton, sans empêcher la prise via un appel direct à Firestore.
    await snap.ref.update({
      priorityDrivers: priorityNames,
      priorityUntil: (ride.createdAt || Date.now()) + PRIORITY_WINDOW_MS,
      visibleTo,
    });

    const route = `${ride.depart} → ${ride.arrivee}`;
    const baseData = {
      rideId: event.params.rideId,
      depart: String(ride.depart || ""),
      arrivee: String(ride.arrivee || ""),
      heure: String(ride.heure || ""),
    };

    // 1) Les chauffeurs prioritaires sont prévenus tout de suite.
    if (priorityNames.length > 0) {
      const entries = await tokensFor(priorityNames);
      await sendTo(entries, {
        notification: {
          title: "⭐ Course prioritaire pour toi",
          body: shared
            ? `${route} — premier arrivé, premier servi !`
            : `${route} — tu es le plus proche.`,
        },
        data: { ...baseData, priority: "true", shared: String(shared) },
        requireInteraction: true,
      });
    }

    // 2) Après la fenêtre de priorité, la course s'ouvre à tout le monde.
    //    On attend ici plutôt que de tout envoyer d'un coup : prévenir les
    //    autres immédiatement reviendrait à leur annoncer une course qu'ils
    //    n'ont pas encore le droit de prendre.
    //    S'il n'y avait aucun chauffeur prioritaire (personne en service à
    //    proximité), inutile d'attendre : la course est ouverte tout de suite.
    if (priorityNames.length > 0) {
      await sleep(PRIORITY_WINDOW_MS);

      // La course a pu être prise (ou mise à la corbeille) pendant l'attente : on n'envoie rien.
      const fresh = await snap.ref.get();
      if (!fresh.exists || fresh.data().status !== "disponible" || fresh.data().deleted) return;
    }

    const others = await allTokensExcept([ride.postedBy, ...priorityNames]);
    if (others.length === 0) return;

    await sendTo(others, {
      notification: {
        title: ride.urgent ? "🚨 Course urgente disponible" : "Nouvelle course disponible",
        body: `${route} — ${ride.heure || ""}`.trim(),
      },
      data: { ...baseData, priority: "false", shared: "false" },
    });
  }
);

// Prévient le posteur quand sa course démarre ou se termine. Reprend ce que faisait
// l'ancien onRideWrite (index.js.js, racine, jamais nettoyé de la prod) — portée ici pour
// pouvoir enfin supprimer ce doublon.
exports.notifyRideStatusChange = onDocumentUpdated(
  { document: "rides/{rideId}", timeoutSeconds: 30 },
  async (event) => {
    const before = event.data.before.data();
    const after = event.data.after.data();
    if (!after || !before) return;
    // Chauffeurs choisis modifiés (renvoi à d'autres, publication à tous) : visibilité à jour.
    if (visibleToStale(after)) await event.data.after.ref.update({ visibleTo: visibleToFor(after) });
    if (await handleAssignmentChange(event.params.rideId, before, after)) return;
    if (before.status === after.status) return;

    // "disponible" ne doit déclencher une notif que dans le cas précis d'un relâchement
    // (prise -> disponible) : un refus de demande (en_attente -> disponible) est déjà
    // l'action du posteur lui-même, inutile de le notifier de son propre geste.
    const isRelease = before.status === "prise" && after.status === "disponible";
    if (!isRelease && !["en_attente", "en_cours", "terminee"].includes(after.status)) return;

    const titles = {
      disponible: "😬 Un chauffeur a relâché ta course",
      en_attente: "🙋 Un chauffeur veut prendre ta course",
      en_cours: "🚗 Ta course a démarré",
      terminee: "✅ Ta course est terminée",
    };
    const bodies = {
      disponible: `${before.takenBy || "?"} — ${after.depart} → ${after.arrivee}`,
      en_attente: `${after.pendingBy} — ${after.depart} → ${after.arrivee}`,
      en_cours: `${after.depart} → ${after.arrivee} — prise par ${after.takenBy || "?"}`,
      terminee: `${after.depart} → ${after.arrivee} — prise par ${after.takenBy || "?"}`,
    };

    const entries = await tokensFor([after.postedBy]);
    await sendTo(entries, {
      notification: {
        title: titles[after.status],
        body: bodies[after.status],
      },
      data: {
        rideId: event.params.rideId,
        depart: String(after.depart || ""),
        arrivee: String(after.arrivee || ""),
        heure: String(after.heure || ""),
      },
    });
  }
);

// --- Rappel avant la prise en charge ---
// Toutes les 5 min, rappelle au chauffeur qui a pris une course (statut "prise", pas encore
// démarrée) que la prise en charge approche. Un seul rappel par course (reminderSentAt).
const REMINDER_BEFORE_MS = 30 * 60 * 1000;
// Pas de rappel si la prise en charge est dans moins de 2 min : le chauffeur est déjà dessus.
const REMINDER_MIN_LEAD_MS = 2 * 60 * 1000;

// ride.date ("AAAA-MM-JJ") + ride.heure ("HH:MM") sont saisis à l'heure de Paris ; le serveur
// tourne en UTC. On calcule le décalage de Paris à cette date (heure d'été/hiver comprise).
function parisTimeToUtcMs(dateStr, timeStr) {
  const [y, m, d] = String(dateStr).split("-").map(Number);
  const [hh, mm] = String(timeStr).split(":").map(Number);
  if ([y, m, d, hh, mm].some((n) => !Number.isFinite(n))) return null;
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Paris", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date(guess));
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  const guessAsParis = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"));
  return guess - (guessAsParis - guess);
}

async function sendPickupReminders(now = Date.now()) {
  const snap = await db.collection("rides").where("status", "==", "prise").get();
  const due = [];
  snap.forEach((doc) => {
    const r = doc.data();
    if (!r.takenBy || !r.date || !r.heure || r.reminderSentAt || r.deleted) return;
    const pickupAt = parisTimeToUtcMs(r.date, r.heure);
    if (pickupAt == null) return;
    const lead = pickupAt - now;
    if (lead > REMINDER_MIN_LEAD_MS && lead <= REMINDER_BEFORE_MS) due.push({ doc, r, lead });
  });

  for (const { doc, r, lead } of due) {
    // Marqué AVANT l'envoi : si l'envoi échoue, on ne spamme pas le chauffeur toutes les 5 min.
    await doc.ref.update({ reminderSentAt: now });
    const minutes = Math.max(1, Math.round(lead / 60000));
    const entries = await tokensFor([r.takenBy]);
    // Patient : fiche privée rides/{id}/prive/patient (anciennes courses : dans la fiche).
    let patient = r.patient || "";
    if (!patient && r.hasPatient) {
      const p = await doc.ref.collection("prive").doc("patient").get().catch(() => null);
      patient = p?.exists ? p.data().patient || "" : "";
    }
    await sendTo(entries, {
      notification: {
        title: `⏰ Prise en charge dans ${minutes} min`,
        body: `${r.heure} — ${r.depart} → ${r.arrivee}${patient ? ` (${patient})` : ""}`,
      },
      data: {
        rideId: doc.id,
        depart: String(r.depart || ""),
        arrivee: String(r.arrivee || ""),
        heure: String(r.heure || ""),
      },
      requireInteraction: true,
    }).catch((e) => console.error(`rappel ${doc.id}:`, e.message));
  }
  return due.map((d) => d.doc.id);
}

// --- Relances des courses envoyées à des chauffeurs choisis, restées sans réponse ---
// 1) Les choisis qui n'ont pas répondu reçoivent un rappel ; 2) plus tard, le posteur est
// prévenu, pour qu'il la renvoie à d'autres ou la publie à tous. Jamais de publication
// automatique : c'est toujours le posteur qui décide (choix de l'utilisateur, 2026-10-27).
// Délais comptés depuis l'envoi (assignSentAt, remis à zéro à chaque renvoi/relâchement),
// raccourcis quand la prise en charge approche. Une seule relance de chaque type par envoi.
const ASSIGN_NUDGE_MS = 10 * 60 * 1000;
const ASSIGN_POSTER_ALERT_MS = 20 * 60 * 1000;
const ASSIGN_SOON_LEAD_MS = 60 * 60 * 1000; // prise en charge dans moins d'1 h : délais ÷ 2
const ASSIGN_URGENT_LEAD_MS = 30 * 60 * 1000; // dans moins de 30 min : posteur prévenu sans attendre...
const ASSIGN_MIN_WAIT_MS = 5 * 60 * 1000; // ...mais pas avant 5 min, il vient peut-être de l'envoyer

async function sendAssignmentNudges(now = Date.now()) {
  const snap = await db.collection("rides").where("status", "==", "disponible").get();
  const done = [];
  for (const doc of snap.docs) {
    const r = doc.data();
    if (r.deleted || assigneesOf(r).length === 0) continue;
    const pending = pendingOf(r);
    if (pending.length === 0) continue; // tous ont refusé : le posteur a déjà été prévenu
    const sentAt = r.assignSentAt || r.createdAt;
    if (!sentAt) continue;
    const pickupAt = r.date && r.heure ? parisTimeToUtcMs(r.date, r.heure) : null;
    if (pickupAt != null && pickupAt < now) continue; // trop tard, inutile de relancer
    const lead = pickupAt != null ? pickupAt - now : Infinity;
    const factor = lead < ASSIGN_SOON_LEAD_MS ? 0.5 : 1;
    const waited = now - sentAt;
    const route = `${r.depart} → ${r.arrivee}${r.heure ? ` — ${r.heure}` : ""}`;

    if (!r.assignNudgedAt && waited >= ASSIGN_NUDGE_MS * factor) {
      // Marqué AVANT l'envoi : si l'envoi échoue, on ne relance pas toutes les 5 min.
      await doc.ref.update({ assignNudgedAt: now });
      await sendTo(await tokensFor(pending), {
        notification: { title: "📨 Rappel — course en attente de ta réponse", body: `${r.postedBy} attend ta réponse : ${route}` },
        data: { ...rideData(doc.id, r), priority: "true", shared: String(assigneesOf(r).length > 1) },
        requireInteraction: true,
      }).catch((e) => console.error(`relance ${doc.id}:`, e.message));
      done.push(`${doc.id}:choisis`);
    }

    const posterDue = waited >= ASSIGN_POSTER_ALERT_MS * factor
      || (lead < ASSIGN_URGENT_LEAD_MS && waited >= ASSIGN_MIN_WAIT_MS);
    if (!r.assignPosterAlertedAt && posterDue) {
      await doc.ref.update({ assignPosterAlertedAt: now });
      const who = pending.length === 1 ? `${pending[0]} n'a pas répondu` : "Personne n'a répondu";
      await sendTo(await tokensFor([r.postedBy]), {
        notification: {
          title: "⏳ Course sans réponse",
          body: `${who} pour ${route}. Renvoie-la à d'autres chauffeurs ou publie-la à tous.`,
        },
        data: rideData(doc.id, r),
        requireInteraction: true,
      }).catch((e) => console.error(`alerte posteur ${doc.id}:`, e.message));
      done.push(`${doc.id}:posteur`);
    }
  }
  return done;
}

exports.remindUpcomingRides = onSchedule(
  // 300 s / 512 Mo : marge pour la migration unique ci-dessous (quelques secondes en temps normal).
  { schedule: "every 5 minutes", timeZone: "Europe/Paris", timeoutSeconds: 300, memory: "512MiB" },
  async () => {
    const sent = await sendPickupReminders();
    if (sent.length) console.log(`remindUpcomingRides: ${sent.length} rappel(s) — ${sent.join(", ")}`);
    const nudges = await sendAssignmentNudges().catch((e) => { console.error("relances:", e.message); return []; });
    if (nudges.length) console.log(`remindUpcomingRides: relances — ${nudges.join(", ")}`);
    if (!(await migrationConfidentialiteFaite())) {
      await runMigrationConfidentialite().catch((e) => console.error("migration confidentialité:", e.message));
    }
  }
);
// Prévient l'admin à chaque nouvelle inscription de chauffeur. Déclenchée par la création
// du compte Firebase Auth et non plus par celle de la fiche "profiles" : l'écriture de la
// fiche peut échouer sans bruit (nom déjà pris…), et l'admin n'était alors jamais prévenu.
exports.notifyNewSignup = functionsV1
  .region("europe-west1")
  .runWith({ timeoutSeconds: 60 })
  .auth.user()
  .onCreate(async (user) => {
    if (user.email === ADMIN_EMAIL) return;
    // signUp() renseigne le nom juste après la création du compte, et supprime le compte
    // si la licence est déjà prise : on attend un peu puis on relit le compte.
    await sleep(10 * 1000);
    let fresh;
    try {
      fresh = await admin.auth().getUser(user.uid);
    } catch (e) {
      console.log(`notifyNewSignup: compte ${user.uid} supprimé entre-temps, pas de notification.`);
      return;
    }
    const who = fresh.displayName || fresh.email || "Un chauffeur";

    const adminSnap = await db.collection("profiles").where("email", "==", ADMIN_EMAIL).limit(1).get();
    if (adminSnap.empty) {
      console.log("notifyNewSignup: fiche admin introuvable, notification impossible.");
      return;
    }
    const entries = await tokensFor([adminSnap.docs[0].id]);
    await sendTo(entries, {
      notification: {
        title: "🆕 Nouveau chauffeur inscrit",
        body: `${who}${fresh.email && fresh.displayName ? ` (${fresh.email})` : ""} vient de créer un compte sur RoulePartner.`,
      },
      data: { rideId: `nouveau-chauffeur-${user.uid}` },
    });
  });

// Réservé à l'admin. Répare les profils dont le champ "email" est resté vide
// (comptes créés avant que signUp() ne le sauvegarde) en le recopiant depuis
// Firebase Auth, où il est toujours présent — la correspondance se fait sur
// le nom affiché, identique à l'ID du document profil et au displayName Auth.
exports.backfillProfileEmails = onCall({ timeoutSeconds: 60 }, async (request) => {
  if (request.auth?.token?.email !== ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", "Réservé à l'administrateur.");
  }

  // Deux index : exact, et normalisé (espaces superflus / casse) en repli
  // pour les comptes dont le nom a été saisi avec une variation mineure.
  const authEmailByName = new Map();
  const authEmailByNormalizedName = new Map();
  const allAuthUsers = [];
  const normalize = (s) => s.trim().toLowerCase().replace(/\s+/g, " ");
  let authError = null;
  try {
    let pageToken;
    do {
      const page = await admin.auth().listUsers(1000, pageToken);
      for (const u of page.users) {
        if (!u.email) continue;
        allAuthUsers.push({ displayName: u.displayName || "", email: u.email });
        if (!u.displayName) continue;
        authEmailByName.set(u.displayName, u.email);
        authEmailByNormalizedName.set(normalize(u.displayName), u.email);
      }
      pageToken = page.pageToken;
    } while (pageToken);
  } catch (e) {
    authError = e.message || String(e);
  }

  const profilesSnap = await db.collection("profiles").get();
  const batch = db.batch();
  let updated = 0;
  const missing = [];
  for (const doc of profilesSnap.docs) {
    if (doc.data().email) continue;
    const email = authEmailByName.get(doc.id) || authEmailByNormalizedName.get(normalize(doc.id));
    if (!email) {
      missing.push(doc.id);
      continue;
    }
    batch.set(doc.ref, { email }, { merge: true });
    updated += 1;
  }
  if (updated > 0) await batch.commit();

  // Pour chaque profil non résolu, propose les comptes Auth dont le nom
  // ressemble (sous-chaîne, sans accents ni casse) ou qui n'ont pas de nom
  // affiché du tout — l'admin peut alors faire le lien manuellement.
  const strip = (s) => normalize(s).normalize("NFD").replace(/[̀-ͯ]/g, "");
  const suggestions = {};
  for (const name of missing) {
    const target = strip(name);
    suggestions[name] = allAuthUsers
      .filter((u) => !u.displayName || strip(u.displayName).includes(target) || target.includes(strip(u.displayName)))
      .map((u) => ({ displayName: u.displayName, email: u.email }));
  }

  return { updated, checked: profilesSnap.size, missing, suggestions, authUserCount: allAuthUsers.length, authError };
});

// Réservé à l'admin. Associe manuellement un email Firebase Auth à un profil,
// pour les cas que backfillProfileEmails ne peut pas résoudre tout seul
// (compte Auth créé sans nom affiché, orthographe trop différente...).
exports.assignProfileEmail = onCall({ timeoutSeconds: 30 }, async (request) => {
  if (request.auth?.token?.email !== ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", "Réservé à l'administrateur.");
  }
  const { name, email } = request.data || {};
  if (!name || !email) throw new HttpsError("invalid-argument", "name et email requis.");

  const authUser = await admin.auth().getUserByEmail(email).catch(() => null);
  if (!authUser) throw new HttpsError("not-found", "Aucun compte Auth avec cet email.");

  await db.collection("profiles").doc(name).set({ email }, { merge: true });
  return { ok: true };
});

// --- Distance routière (calcul du tarif) ---
// L'appli ne contacte plus directement un serveur d'itinéraire : elle passe par cette
// fonction, qui garde la clé OpenRouteService secrète (secret Firebase ORS_API_KEY, jamais
// dans le code) et met en cache chaque trajet déjà calculé (collection routeCache, invisible
// des clients : aucune règle Firestore ne l'ouvre). Secours : serveur public OSRM. Si rien ne
// répond, { km: null } — l'appli affiche alors une distance approximative à vérifier.
const ORS_API_KEY = defineSecret("ORS_API_KEY");
const ROUTE_CACHE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000; // routes refaites/déviations : on recalcule après 3 mois

async function fetchJson(url, options, timeoutMs) {
  const res = await fetch(url, { ...options, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

async function orsDistanceKm(from, to) {
  const data = await fetchJson(
    // api.openrouteservice.org a fermé le 2026-11-24 (HTTP 410) : remplacé par api.heigit.org.
    `https://api.heigit.org/openrouteservice/v2/directions/driving-car?start=${from.lng},${from.lat}&end=${to.lng},${to.lat}`,
    { headers: { Authorization: ORS_API_KEY.value() } },
    8000
  );
  const m = data.features?.[0]?.properties?.summary?.distance;
  return typeof m === "number" ? m / 1000 : null;
}

async function osrmDistanceKm(from, to) {
  const data = await fetchJson(
    `https://router.project-osrm.org/route/v1/driving/${from.lng},${from.lat};${to.lng},${to.lat}?overview=false`,
    {},
    6000
  );
  return data.code === "Ok" && data.routes?.[0] ? data.routes[0].distance / 1000 : null;
}

function validPoint(p) {
  // France métropolitaine et alentours (zones frontalières : Bâle, Kehl, Karlsruhe...).
  return p && typeof p.lat === "number" && typeof p.lng === "number"
    && p.lat > 41 && p.lat < 52 && p.lng > -6 && p.lng < 10;
}

exports.routeDistance = onCall({ secrets: [ORS_API_KEY], timeoutSeconds: 20 }, async (request) => {
  if (!request.auth?.token?.email_verified) {
    throw new HttpsError("permission-denied", "Compte non vérifié.");
  }
  const { from, to } = request.data || {};
  if (!validPoint(from) || !validPoint(to)) throw new HttpsError("invalid-argument", "Coordonnées invalides.");

  // ~10 m de précision : deux saisies du même hôpital/de la même adresse tombent sur la même clé.
  const r = (x) => x.toFixed(4);
  const cacheRef = db.collection("routeCache").doc(`${r(from.lat)},${r(from.lng)}_${r(to.lat)},${r(to.lng)}`);
  const cached = await cacheRef.get().catch(() => null);
  if (cached?.exists && Date.now() - cached.data().at < ROUTE_CACHE_MAX_AGE_MS) {
    return { km: cached.data().km, source: cached.data().source, cached: true };
  }

  for (const [source, compute] of [["ors", orsDistanceKm], ["osrm", osrmDistanceKm]]) {
    try {
      const km = await compute(from, to);
      if (km != null) {
        await cacheRef.set({ km, source, at: Date.now() }).catch(() => {});
        return { km, source };
      }
    } catch (e) {
      console.warn(`routeDistance: ${source} indisponible`, e.message);
    }
  }
  return { km: null };
});

// --- Annuaire public des chauffeurs ---
// La fiche profiles/{nom} contient des données personnelles (email, licence, commune,
// société, motif de bannissement) : seuls le chauffeur et l'admin peuvent la lire. Les autres
// chauffeurs n'ont besoin que du nom, du téléphone et de l'état du compte : c'est
// annuaire/{nom}, recopié ici à chaque écriture de la fiche (l'appli ne l'écrit jamais).
let adminNameCache;
async function adminDisplayName() {
  if (adminNameCache === undefined) {
    try {
      adminNameCache = (await admin.auth().getUserByEmail(ADMIN_EMAIL)).displayName || null;
    } catch {
      adminNameCache = null;
    }
  }
  return adminNameCache;
}
async function annuaireEntry(name, p) {
  return {
    phone: p.phone || "",
    banned: !!p.banned,
    deleted: !!p.deleted,
    // Calculé depuis le compte Auth de l'admin, pas depuis l'email de la fiche (modifiable).
    admin: name === (await adminDisplayName()),
  };
}

exports.mirrorProfile = onDocumentWritten({ document: "profiles/{name}", timeoutSeconds: 30 }, async (event) => {
  const ref = db.collection("annuaire").doc(event.params.name);
  const after = event.data.after;
  if (!after || !after.exists) {
    await ref.delete();
    return;
  }
  await ref.set(await annuaireEntry(event.params.name, after.data()));
});

// Participants d'un message envoyé par une ancienne version de l'appli (sans participants).
function messageParticipants(ride, senders) {
  return [...new Set([ride?.postedBy, ride?.takenBy, ride?.pendingBy, ...senders].filter(Boolean))];
}
exports.completeMessage = onDocumentCreated({ document: "messages/{id}", timeoutSeconds: 30 }, async (event) => {
  const m = event.data?.data();
  if (!m || Array.isArray(m.participants)) return;
  const ride = m.rideId ? await db.collection("rides").doc(m.rideId).get() : null;
  await event.data.ref.update({ participants: messageParticipants(ride?.exists ? ride.data() : null, [m.senderName]) });
});

// Migration unique : remplit l'annuaire, la visibilité des courses (visibleTo) et les
// participants des messages existants. Lancée toute seule par remindUpcomingRides (toutes les
// 5 min) tant qu'elle n'est pas faite ; relançable par l'admin (migrerConfidentialite,
// force: true) sans risque : chaque document n'est réécrit que s'il est incomplet.
const MIGRATION_META = () => db.collection("meta").doc("migrations");
async function migrationConfidentialiteFaite() {
  const meta = await MIGRATION_META().get();
  return !!(meta.exists && meta.data().confidentialite);
}
exports.migrerConfidentialite = onCall({ timeoutSeconds: 540, memory: "512MiB" }, async (request) => {
  if (request.auth?.token?.email !== ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", "Réservé à l'administrateur.");
  }
  if (!request.data?.force && await migrationConfidentialiteFaite()) return { deja: true };
  return runMigrationConfidentialite();
});

async function runMigrationConfidentialite() {

  const writer = db.bulkWriter();
  const out = { annuaire: 0, annuaireRetires: 0, courses: 0, messages: 0 };

  const profilesSnap = await db.collection("profiles").get();
  const names = new Set();
  for (const d of profilesSnap.docs) {
    names.add(d.id);
    writer.set(db.collection("annuaire").doc(d.id), await annuaireEntry(d.id, d.data()));
    out.annuaire++;
  }
  const annSnap = await db.collection("annuaire").get();
  annSnap.forEach((d) => {
    if (!names.has(d.id)) { writer.delete(d.ref); out.annuaireRetires++; }
  });

  const ridesSnap = await db.collection("rides").get();
  const rides = new Map();
  ridesSnap.forEach((d) => {
    const r = d.data();
    rides.set(d.id, r);
    if (visibleToStale(r)) { writer.update(d.ref, { visibleTo: visibleToFor(r) }); out.courses++; }
  });

  // Participants d'une conversation : le posteur, le preneur / demandeur actuel et tous ceux
  // qui y ont déjà écrit (un ancien preneur garde l'accès à ce qu'il a échangé).
  const msgSnap = await db.collection("messages").get();
  const byRide = new Map();
  msgSnap.forEach((d) => {
    const m = d.data();
    if (!byRide.has(m.rideId)) byRide.set(m.rideId, []);
    byRide.get(m.rideId).push(d);
  });
  for (const [rideId, docs] of byRide) {
    const people = messageParticipants(rides.get(rideId), docs.map((d) => d.data().senderName));
    for (const d of docs) {
      if (!Array.isArray(d.data().participants)) { writer.update(d.ref, { participants: people }); out.messages++; }
    }
  }

  await writer.close();
  await MIGRATION_META().set({ confidentialite: Date.now(), confidentialiteResultat: out }, { merge: true });
  console.log("migrerConfidentialite:", JSON.stringify(out));
  return out;
}

// --- Synchro avec Firebase Auth ---
// Supprimer un compte dans la console Firebase (Authentication) n'efface que le
// compte de connexion : sa fiche, sa position, son jeton de notification et sa
// licence restaient dans Firestore, et l'appli continuait d'afficher le chauffeur.
// Les courses et messages passés sont volontairement conservés (historique).
async function purgeDriverData(name) {
  if (!name) return;
  const batch = db.batch();
  batch.delete(db.collection("profiles").doc(name));
  batch.delete(db.collection("positions").doc(name));
  batch.delete(db.collection("fcmTokens").doc(name));
  batch.delete(db.collection("driverGroups").doc(name));
  const licenses = await db.collection("licenses").where("owner", "==", name).get();
  licenses.forEach((d) => batch.delete(d.ref));
  await batch.commit();
}

// Automatique : dès qu'un compte est supprimé dans Firebase Auth, on efface ses données.
// (Pas d'équivalent v2 pour cet événement, d'où la v1.)
exports.cleanupDeletedUser = functionsV1.region("europe-west1").auth.user().onDelete(async (user) => {
  if (user.email === ADMIN_EMAIL) return;
  const names = new Set();
  if (user.email) {
    const snap = await db.collection("profiles").where("email", "==", user.email).get();
    snap.forEach((d) => names.add(d.id));
  }
  if (user.displayName) {
    const p = await db.collection("profiles").doc(user.displayName).get();
    // Sans email sur la fiche on se fie au nom ; avec un autre email, c'est quelqu'un d'autre.
    if (!p.exists || !p.data().email || p.data().email === user.email) names.add(user.displayName);
  }
  for (const name of names) await purgeDriverData(name);
});

// Réservé à l'admin. Rattrape les comptes supprimés avant la mise en place de
// cleanupDeletedUser : efface les fiches/positions/jetons/licences qui ne correspondent plus
// à aucun compte Auth, et renvoie la liste des chauffeurs qui existent réellement.
exports.syncDriversWithAuth = onCall({ timeoutSeconds: 60 }, async (request) => {
  if (request.auth?.token?.email !== ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", "Réservé à l'administrateur.");
  }
  const normalize = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const authEmails = new Set();
  const authNames = new Set();
  const authDisplayNames = [];
  let pageToken;
  do {
    const page = await admin.auth().listUsers(1000, pageToken);
    for (const u of page.users) {
      if (u.email) authEmails.add(u.email.toLowerCase());
      if (u.displayName) {
        authNames.add(normalize(u.displayName));
        authDisplayNames.push(u.displayName);
      }
    }
    pageToken = page.pageToken;
  } while (pageToken);
  // Garde-fou : une liste Auth vide signifierait tout effacer — on n'y touche pas.
  if (authEmails.size === 0) throw new HttpsError("failed-precondition", "Aucun compte Auth trouvé, synchro annulée.");

  const exists = (name, email) =>
    (email && authEmails.has(String(email).toLowerCase())) || authNames.has(normalize(name));

  const removed = [];
  const kept = [];
  const profilesSnap = await db.collection("profiles").get();
  for (const d of profilesSnap.docs) {
    const email = d.data().email;
    if (email === ADMIN_EMAIL || exists(d.id, email)) {
      kept.push(d.id);
    } else {
      await purgeDriverData(d.id);
      removed.push(d.id);
    }
  }
  // Positions (et jetons) sans fiche : chauffeurs disparus dont il ne reste que ça.
  for (const col of ["positions", "fcmTokens"]) {
    const snap = await db.collection(col).get();
    for (const d of snap.docs) {
      if (kept.includes(d.id) || exists(d.id, null)) continue;
      await purgeDriverData(d.id);
      if (!removed.includes(d.id)) removed.push(d.id);
    }
  }
  // Licences réservées par un chauffeur disparu (comptes supprimés avant cleanupDeletedUser) :
  // sans ça, son numéro resterait bloqué pour toute nouvelle inscription.
  const licensesSnap = await db.collection("licenses").get();
  for (const d of licensesSnap.docs) {
    const owner = d.data().owner;
    if (owner && (kept.includes(owner) || exists(owner, null))) continue;
    await d.ref.delete();
    const label = owner || `licence ${d.id}`;
    if (!removed.includes(label)) removed.push(label);
  }
  // activeNames : tous les chauffeurs qui ont encore un compte (fiche ou nom Auth).
  return { removed, activeNames: [...new Set([...kept, ...authDisplayNames])], authUserCount: authEmails.size };
});

// Réservé à l'admin. Suppression complète d'un chauffeur depuis l'appli : son compte
// de connexion Firebase Auth (le navigateur ne peut pas le faire lui-même) et ses
// données (fiche, position, notifications, licence). Courses et messages conservés.
exports.deleteDriver = onCall({ timeoutSeconds: 30 }, async (request) => {
  if (request.auth?.token?.email !== ADMIN_EMAIL) {
    throw new HttpsError("permission-denied", "Réservé à l'administrateur.");
  }
  const name = request.data?.name;
  if (!name) throw new HttpsError("invalid-argument", "name requis.");

  const profile = await db.collection("profiles").doc(name).get();
  const email = profile.exists ? profile.data().email : null;
  if (email === ADMIN_EMAIL) throw new HttpsError("failed-precondition", "Impossible de supprimer l'administrateur.");

  // On retrouve le compte Auth par l'email de la fiche, sinon par le nom affiché.
  let authUser = email ? await admin.auth().getUserByEmail(email).catch(() => null) : null;
  if (!authUser) {
    let pageToken;
    do {
      const page = await admin.auth().listUsers(1000, pageToken);
      authUser = page.users.find((u) => u.displayName === name) || null;
      pageToken = authUser ? undefined : page.pageToken;
    } while (pageToken);
  }
  if (authUser?.email === ADMIN_EMAIL) throw new HttpsError("failed-precondition", "Impossible de supprimer l'administrateur.");

  if (authUser) await admin.auth().deleteUser(authUser.uid);
  // cleanupDeletedUser le fait aussi, mais on n'attend pas le déclencheur : la liste
  // de l'admin se met à jour tout de suite.
  await purgeDriverData(name);
  return { ok: true, authDeleted: !!authUser };
});
