import { initializeApp } from "firebase/app";
import {
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  getDoc,
  getDocs,
  addDoc,
  updateDoc,
  deleteDoc,
  onSnapshot,
  query,
  where,
  orderBy,
  limit,
  runTransaction,
  writeBatch,
  disableNetwork,
  enableNetwork,
  connectFirestoreEmulator,
  serverTimestamp,
  deleteField,
  arrayUnion,
  FieldPath,
} from "firebase/firestore";
import {
  getAuth,
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  signOut,
  sendEmailVerification,
  sendPasswordResetEmail,
  updateProfile,
  onAuthStateChanged,
  verifyBeforeUpdateEmail,
  EmailAuthProvider,
  reauthenticateWithCredential,
} from "firebase/auth";
import { getMessaging, getToken, isSupported, onMessage } from "firebase/messaging";
import { getFunctions, httpsCallable } from "firebase/functions";

const firebaseConfig = {
  apiKey: "AIzaSyDdydh0RLrQ9wlityD-Zbpe69OcpXNTm7c",
  authDomain: "roulepartners.firebaseapp.com",
  projectId: "roulepartners",
  storageBucket: "roulepartners.firebasestorage.app",
  messagingSenderId: "194366872374",
  appId: "1:194366872374:web:a7a253a3d8068b62577197",
};

// Tests en local uniquement : `VITE_USE_EMULATORS=true npm run dev` branche l'appli sur
// les émulateurs Firebase (voir firebase.sim.json) au lieu de la production. Jamais
// défini dans le build déployé, donc sans effet en ligne.
const USE_EMULATORS = import.meta.env.VITE_USE_EMULATORS === "true";

const app = initializeApp(USE_EMULATORS ? { ...firebaseConfig, projectId: "demo-roulepartner" } : firebaseConfig);
// Cache local persistant (IndexedDB) : sans ça, une écriture (prendre une
// course, envoyer un message...) faite pendant que le flux temps réel est
// coupé (téléphone en veille/arrière-plan pendant 1-2h, comme en usage réel)
// ne reste qu'en mémoire — si l'appli est rechargée ou déchargée par l'OS
// avant reconnexion, l'écriture est perdue sans aucune erreur visible.
// Avec la persistance, l'écriture survit et repart dès que le réseau revient.
export const db = initializeFirestore(app, {
  localCache: persistentLocalCache({ tabManager: persistentMultipleTabManager() }),
});
export const auth = getAuth(app);
// Mails Firebase (confirmation, mot de passe oublié) envoyés en français.
auth.languageCode = "fr";
if (USE_EMULATORS) {
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
}
// Même région que setGlobalOptions() dans functions/index.js — sinon les appels
// aux fonctions callable échouent silencieusement (mauvaise URL).
const functions = getFunctions(app, "europe-west1");

// Force une reprise de la synchronisation dès que l'appli redevient visible
// (retour au premier plan après une longue veille) : on coupe puis on rouvre
// la connexion plutôt que d'attendre que le SDK détecte tout seul que le
// flux temps réel est mort, ce qui peut prendre du temps sur mobile.
if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      disableNetwork(db).then(() => enableNetwork(db)).catch(() => {});
    }
  });
}

const ridesCol = collection(db, "rides");
const positionsCol = collection(db, "positions");
const profilesCol = collection(db, "profiles");
const messagesCol = collection(db, "messages");
const annuaireCol = collection(db, "annuaire"); // nom, téléphone, état du compte (tenu par le serveur)
const licensesCol = collection(db, "licenses");
const fcmTokensCol = collection(db, "fcmTokens");
// Groupes de chauffeurs propres à chacun (driverGroups/{nom}) : lisibles par lui seul.
const driverGroupsCol = collection(db, "driverGroups");

// --- Authentification ---
export function watchAuthState(callback) {
  return onAuthStateChanged(auth, async (user) => {
    // Filet de sécurité : si le compte est confirmé mais que le jeton en cache dit
    // encore le contraire, les règles Firestore refuseraient tout jusqu'au
    // renouvellement automatique du jeton (1 h, voire plus si l'appli dort).
    if (user?.emailVerified) {
      try {
        const { claims } = await user.getIdTokenResult();
        if (claims.email_verified !== true) await user.getIdToken(true);
      } catch {}
    }
    callback(user);
  });
}

export async function signUp(email, password, displayName, licenseNumber, commune) {
  const normalizedLicense = licenseNumber.trim().toUpperCase().replace(/\s+/g, "");
  const cred = await createUserWithEmailAndPassword(auth, email, password);
  await updateProfile(cred.user, { displayName });
  // Force le rafraîchissement du jeton pour que le nom soit dispo immédiatement
  // dans les règles de sécurité Firestore (sinon le tout premier post échouerait).
  await cred.user.getIdToken(true);

  // Réserve le nom : la fiche est créée en premier, et les règles Firestore n'autorisent
  // que sa CRÉATION (un compte non confirmé ne peut pas écraser une fiche existante).
  // Un refus veut donc dire que ce nom appartient déjà à un autre chauffeur.
  try {
    await setDoc(doc(profilesCol, displayName), {
      email: cred.user.email, // forme normalisée par Firebase, comparée au jeton par les règles
      licenseNumber: normalizedLicense,
      commune,
      banned: false,
      createdAt: Date.now(),
    });
  } catch (e) {
    console.error("signUp: écriture du profil refusée", e);
    // On retire le nom du compte AVANT de le supprimer : cleanupDeletedUser purge la fiche
    // portant le nom du compte supprimé, il ne doit pas toucher à celle de l'autre chauffeur.
    await updateProfile(cred.user, { displayName: "" }).catch(() => {});
    await cred.user.delete().catch(() => {});
    throw new Error(e.code === "permission-denied" ? "name_taken" : "profile_failed");
  }

  // Réserve le numéro de licence : les règles Firestore n'autorisent la création
  // de ce document que s'il n'existe pas déjà — un doublon est donc rejeté ici.
  try {
    await setDoc(doc(licensesCol, normalizedLicense), {
      owner: displayName,
      commune,
      createdAt: Date.now(),
    });
  } catch (e) {
    // Le numéro de licence est déjà utilisé par un autre compte : on annule
    // proprement la création du compte (cleanupDeletedUser efface la fiche créée juste avant).
    await cred.user.delete().catch(() => {});
    throw new Error("license_taken");
  }

  await sendEmailVerification(cred.user);
  return cred.user;
}

export async function logIn(email, password) {
  const cred = await signInWithEmailAndPassword(auth, email, password);
  await cred.user.getIdToken(true);
  return cred.user;
}

export async function logOut() {
  await unregisterFcmToken();
  await signOut(auth);
}

// Suppression du compte par le chauffeur lui-même (exigée par l'App Store et le Play Store).
// Firebase n'accepte de supprimer un compte qu'après une connexion récente : on redemande
// donc le mot de passe. Les données (fiche, position, jetons, groupes, licence) sont
// effacées côté serveur par cleanupDeletedUser dès que le compte Auth disparaît.
// beforeDelete : appelé une fois le mot de passe vérifié, juste avant la suppression
// (l'appli y archive les courses encore libres du chauffeur).
export async function deleteOwnAccount(password, beforeDelete) {
  const user = auth.currentUser;
  if (!user?.email) throw new Error("not_signed_in");
  await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
  if (beforeDelete) await beforeDelete();
  await unregisterFcmToken();
  if (user.displayName) await deleteDoc(doc(positionsCol, user.displayName)).catch(() => {});
  await user.delete();
}

export async function resendVerificationEmail() {
  if (auth.currentUser) await sendEmailVerification(auth.currentUser);
}

export async function requestPasswordReset(email) {
  await sendPasswordResetEmail(auth, email);
}

export async function reloadUser() {
  if (auth.currentUser) {
    await auth.currentUser.reload();
    // reload() met à jour emailVerified côté appli, mais pas le jeton envoyé à
    // Firestore : sans ce rafraîchissement forcé, les règles (isVerified) voient
    // encore email_verified == false et bloquent position, courses, etc.
    if (auth.currentUser.emailVerified) await auth.currentUser.getIdToken(true);
    return auth.currentUser;
  }
  return null;
}

// --- Courses ---
export function listenRides(callback, { driverName = null, isAdmin = false, maxCount = 200 } = {}) {
  // Deux écoutes fusionnées :
  // - les 200 dernières courses (limite volontaire : charger tout l'historique de tout le
  //   monde ralentirait l'appli et coûterait cher en lectures) ;
  // - TOUTES les courses encore ouvertes (disponibles ou en attente), sans limite : avec
  //   beaucoup de chauffeurs, une course publiée tôt pour l'après-midi pouvait sortir des
  //   200 dernières et disparaître du tableau alors qu'elle était toujours à prendre.
  // Hors admin, seulement les courses ouvertes à tous (visibleTo contient "*"), plus une
  // 3e écoute pour celles qu'on m'a envoyées à moi (visibleTo contient mon nom) : une course
  // envoyée à des chauffeurs choisis n'est lisible que par eux (règles Firestore).
  const OPEN = ["disponible", "en_attente"];
  const queries = isAdmin
    ? [query(ridesCol, orderBy("createdAt", "desc"), limit(maxCount)), query(ridesCol, where("status", "in", OPEN))]
    : [
      query(ridesCol, where("visibleTo", "array-contains", "*"), orderBy("createdAt", "desc"), limit(maxCount)),
      query(ridesCol, where("visibleTo", "array-contains", "*"), where("status", "in", OPEN)),
      query(ridesCol, where("visibleTo", "array-contains", driverName || "?"), orderBy("createdAt", "desc"), limit(maxCount)),
    ];
  const parts = queries.map(() => null);
  const emit = () => {
    if (parts.some((x) => x === null)) return; // pas de premier affichage à moitié chargé
    const byId = new Map();
    parts.flat().forEach((r) => byId.set(r.id, r));
    callback([...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0)));
  };
  const unsubs = queries.map((q, i) => onSnapshot(q, (snap) => {
    parts[i] = snap.docs.map((d) => ({ id: d.id, ...d.data() }));
    emit();
  }, (e) => {
    console.error("listenRides:", e.code || e.message);
    parts[i] = parts[i] || [];
    emit();
  }));
  return () => unsubs.forEach((u) => u());
}

// Toutes les courses d'un chauffeur (postées OU prises), sans la limite de 200 de
// listenRides : c'est ce qui alimente "Mes courses", son calendrier et les gains, qui
// doivent couvrir l'historique complet (conservé AUTO_PURGE_DAYS) et pas seulement les
// dernières courses de tout le monde. Deux requêtes simples (égalité sur un seul champ,
// pas d'index composite nécessaire), fusionnées.
export function listenMyRides(driverName, callback) {
  if (!driverName) {
    callback([]);
    return () => {};
  }
  let posted = [];
  let taken = [];
  const emit = () => {
    const byId = new Map();
    [...posted, ...taken].forEach((r) => byId.set(r.id, r));
    callback([...byId.values()]);
  };
  const toRides = (snap) => snap.docs.map((d) => ({ id: d.id, ...d.data() })).filter((r) => !r.deleted);
  const unsubPosted = onSnapshot(query(ridesCol, where("postedBy", "==", driverName)), (snap) => {
    posted = toRides(snap);
    emit();
  });
  const unsubTaken = onSnapshot(query(ridesCol, where("takenBy", "==", driverName)), (snap) => {
    taken = toRides(snap);
    emit();
  });
  return () => {
    unsubPosted();
    unsubTaken();
  };
}

// Photo et PDF du bon de transport : rangés à part, dans rides/{id}/prive/bon, que les
// règles Firestore ne laissent lire qu'au posteur, au demandeur, au preneur et à l'admin.
// La fiche de la course (lue par tous les chauffeurs) n'en garde que hasPhoto / hasDocument.
function rideAttachmentRef(rideId) {
  return doc(ridesCol, rideId, "prive", "bon");
}

export async function getRideAttachment(rideId) {
  const snap = await getDoc(rideAttachmentRef(rideId));
  return snap.exists() ? snap.data() : null;
}

// Nom et téléphone du patient (données de santé) : rangés dans rides/{id}/prive/patient,
// lisible seulement par le posteur, le demandeur, le preneur et l'admin (mêmes règles que
// le bon). La fiche de la course ne garde que hasPatient et patientAt (date de la dernière
// modification, pour que les autres appareils sachent quand le relire).
function ridePatientRef(rideId) {
  return doc(ridesCol, rideId, "prive", "patient");
}

export async function getRidePatient(rideId) {
  const snap = await getDoc(ridePatientRef(rideId));
  return snap.exists() ? snap.data() : null;
}

// Écrit (ou efface) la fiche patient dans le lot, et renvoie les champs à mettre sur la course.
function writePatient(batch, rideId, patient, patientTel) {
  const p = String(patient || "").trim(), tel = String(patientTel || "").trim();
  if (p || tel) batch.set(ridePatientRef(rideId), { patient: p, patientTel: tel });
  else batch.delete(ridePatientRef(rideId));
  return { hasPatient: !!(p || tel), patientAt: Date.now() };
}

export async function addRide(ride) {
  const { photo = null, document: pdf = null, documentName = "", patient = "", patientTel = "", ...data } = ride;
  const batch = writeBatch(db);
  const patientFields = writePatient(batch, ride.id, patient, patientTel);
  batch.set(doc(ridesCol, ride.id), { ...data, ...patientFields, hasPhoto: !!photo, hasDocument: !!pdf });
  if (photo || pdf) batch.set(rideAttachmentRef(ride.id), { photo, document: pdf, documentName });
  await batch.commit();
}

export async function updateRide(id, patch) {
  const ref = doc(ridesCol, id);
  const hasBon = "photo" in patch || "document" in patch;
  const hasPatientPatch = "patient" in patch || "patientTel" in patch;
  if (!hasBon && !hasPatientPatch) {
    await updateDoc(ref, patch);
    return;
  }
  const { photo = null, document: pdf = null, documentName = "", patient = "", patientTel = "", ...data } = patch;
  const batch = writeBatch(db);
  const fields = { ...data };
  if (hasPatientPatch) {
    // Les anciennes courses avaient le patient directement dans la fiche : on l'en retire.
    Object.assign(fields, writePatient(batch, id, patient, patientTel), { patient: deleteField(), patientTel: deleteField() });
  }
  if (hasBon) {
    // Les anciennes courses avaient la photo / le PDF directement dans la fiche : on les en retire.
    Object.assign(fields, {
      hasPhoto: !!photo, hasDocument: !!pdf,
      photo: deleteField(), document: deleteField(), documentName: deleteField(),
    });
    if (photo || pdf) batch.set(rideAttachmentRef(id), { photo, document: pdf, documentName });
    else batch.delete(rideAttachmentRef(id));
  }
  batch.update(ref, fields);
  await batch.commit();
}

// Bandeau « course modifiée » (dans la fiche, lisible par tous) qui contient encore les
// anciennes / nouvelles valeurs du patient : à masquer.
const isPrivateChange = (c) => c.field === "patient" || c.field === "patientTel";
export const rideLeaksPatient = (r) =>
  !!(r.patient || r.patientTel)
  || !!r.modifiedAfterAccept?.changes?.some((c) => isPrivateChange(c) && (c.from || !["modifié", "retiré"].includes(c.to)));

// Anciennes courses dont le patient est encore dans la fiche (lisible par tous) : le posteur
// (ou l'admin) le déplace dans la fiche privée et le masque dans le bandeau de modification.
export async function migrateRidePatient(ride) {
  const batch = writeBatch(db);
  const fields = ride.patient || ride.patientTel
    ? { ...writePatient(batch, ride.id, ride.patient, ride.patientTel), patient: deleteField(), patientTel: deleteField() }
    : {};
  const modif = ride.modifiedAfterAccept;
  if (modif?.changes?.some(isPrivateChange)) {
    fields.modifiedAfterAccept = {
      ...modif,
      changes: modif.changes.map((c) => (isPrivateChange(c) ? { ...c, from: "", to: c.to ? "modifié" : "retiré" } : c)),
    };
  }
  batch.update(doc(ridesCol, ride.id), fields);
  await batch.commit();
}

// Corbeille : la course est seulement marquée supprimée (masquée pour tous), l'admin peut
// la restaurer. Les règles n'autorisent un chauffeur à le faire que sur SA course encore
// disponible (ni demandée ni prise) ; l'admin, sur n'importe laquelle.
export async function archiveRide(id, byName) {
  await updateDoc(doc(ridesCol, id), { deleted: true, deletedBy: byName, deletedAt: Date.now() });
}

export async function restoreRide(id) {
  await updateDoc(doc(ridesCol, id), { deleted: deleteField(), deletedBy: deleteField(), deletedAt: deleteField() });
}

// --- Course envoyée à un ou plusieurs chauffeurs choisis ---
// assignees : chauffeurs à qui elle est proposée (le premier qui accepte l'obtient),
// assignRefused : ceux qui l'ont refusée (ou relâchée). Anciennes courses : un seul
// chauffeur dans assignedTo, refus noté assignStatus "refusee".
export const rideAssignees = (r) =>
  Array.isArray(r?.assignees) ? r.assignees : r?.assignedTo ? [r.assignedTo] : [];
export const rideAssignRefused = (r) =>
  Array.isArray(r?.assignRefused) ? r.assignRefused
    : r?.assignStatus === "refusee" && r?.assignedTo ? [r.assignedTo] : [];
export const isAssignedRide = (r) => rideAssignees(r).length > 0;
// Chauffeurs choisis qui n'ont pas (encore) refusé.
export const rideAssigneesPending = (r) => {
  const refused = rideAssignRefused(r);
  return rideAssignees(r).filter((n) => !refused.includes(n));
};

export async function refuseAssignedRide(id, driverName) {
  await updateDoc(doc(ridesCol, id), { assignRefused: arrayUnion(driverName), assignRespondedAt: Date.now() });
}

// Le preneur relâche une course qu'on lui avait envoyée : il passe dans les refus, elle
// repart aux autres chauffeurs choisis (ou revient au posteur s'il n'y en a plus).
export async function releaseAssignedRide(ride, driverName) {
  const ref = doc(ridesCol, ride.id);
  if (Array.isArray(ride.assignees)) {
    await updateDoc(ref, { status: "disponible", takenBy: null, assignRefused: arrayUnion(driverName), assignRespondedAt: Date.now() });
  } else {
    await updateDoc(ref, { status: "disponible", takenBy: null, assignStatus: "refusee", assignRespondedAt: Date.now() });
  }
}

// Le posteur renvoie la course à une nouvelle liste de chauffeurs, ou la publie à tous (names vide).
export async function sendRideToDrivers(id, names) {
  const legacy = { assignedTo: deleteField(), assignStatus: deleteField() };
  await updateDoc(doc(ridesCol, id), names.length
    ? { ...legacy, assignees: names, assignRefused: [], assignRespondedAt: null }
    : { ...legacy, assignees: deleteField(), assignRefused: deleteField(), assignRespondedAt: deleteField() });
}

// Effacement définitif (course + bon) : réservé à l'admin par les règles.
export async function deleteRide(id) {
  const batch = writeBatch(db);
  batch.delete(rideAttachmentRef(id));
  batch.delete(doc(ridesCol, id));
  await batch.commit();
}

// Prise d'une course en "premier arrivé, premier servi".
//
// Quand plusieurs chauffeurs sont notifiés en même temps (voir la fenêtre de
// priorité côté App.jsx), ils peuvent taper "Je la prends" à la même seconde.
// Une simple écriture laisserait le dernier arrivé écraser le premier : on
// passe donc par une transaction, qui relit le document au moment de l'écriture
// et refuse si la course n'est plus disponible. Un seul chauffeur peut gagner.
export async function claimRide(id, driverName) {
  const ref = doc(ridesCol, id);
  try {
    await claimRideTx(ref, driverName);
  } catch (e) {
    // Course prise par un autre à la même seconde : la transaction a lu "disponible", mais
    // à l'écriture les règles voient déjà "en_attente" et refusent (permission-denied).
    // On relit pour donner le bon message ("Trop tard") plutôt qu'un refus incompréhensible.
    if (e.code === "permission-denied") {
      const snap = await getDoc(ref).catch(() => null);
      if (snap && !snap.exists()) throw new Error("ride_gone");
      if (snap && snap.data().status !== "disponible") throw new Error("already_taken");
    }
    throw e;
  }
}

async function claimRideTx(ref, driverName) {
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists()) throw new Error("ride_gone");
    const data = snap.data();
    if (data.status !== "disponible") throw new Error("already_taken");
    tx.update(ref, {
      status: "en_attente",
      pendingBy: driverName,
      pendingSince: Date.now(), // affichage du compte à rebours (horloge du téléphone)
      // Heure SERVEUR de la demande : les règles Firestore s'en servent pour n'autoriser
      // le demandeur à se confirmer lui-même qu'après les 30 s laissées au posteur
      // (pendingSince, écrit par le téléphone, pourrait être antidaté).
      pendingAt: serverTimestamp(),
    });
  });
}

// --- Positions des chauffeurs ---
// Chaque position écrite est renvoyée à tous ceux qui écoutent : si tous les téléphones
// écoutaient en permanence toutes les positions, le coût grimperait comme le carré du
// nombre de chauffeurs. L'appli n'écoute donc que quand c'est utile (carte, choix des
// chauffeurs à qui envoyer, administration) et, sauf pour l'admin, seulement les
// chauffeurs en service (position de moins de freshMs ms).
export function listenPositions(callback, { freshMs = null } = {}) {
  const q = freshMs ? query(positionsCol, where("updatedAt", ">=", Date.now() - freshMs)) : positionsCol;
  return onSnapshot(q, (snap) => {
    const positions = {};
    snap.docs.forEach((d) => {
      positions[d.id] = d.data();
    });
    callback(positions);
  });
}

export async function setDriverPosition(name, coords) {
  const ref = doc(positionsCol, name);
  await setDoc(ref, coords);
}

export async function clearDriverPosition(name) {
  const ref = doc(positionsCol, name);
  await deleteDoc(ref);
}

// Fiches des chauffeurs. L'admin lit les fiches complètes ; un chauffeur ne lit que
// l'annuaire public (téléphone, compte banni / supprimé, admin) et SA propre fiche complète
// (email, licence, commune, société) : les données personnelles des autres ne lui sont
// jamais envoyées (règles Firestore).
export function listenProfiles(callback, { driverName = null, isAdmin = false } = {}) {
  if (isAdmin) {
    return onSnapshot(profilesCol, (snap) => {
      const profiles = {};
      snap.docs.forEach((d) => {
        profiles[d.id] = d.data();
      });
      callback(profiles);
    });
  }
  let annuaire = null;
  let mine = null;
  const emit = () => {
    if (annuaire === null) return;
    callback(driverName && mine ? { ...annuaire, [driverName]: { ...annuaire[driverName], ...mine } } : annuaire);
  };
  const unsubAnnuaire = onSnapshot(annuaireCol, (snap) => {
    annuaire = {};
    snap.docs.forEach((d) => {
      annuaire[d.id] = d.data();
    });
    emit();
  });
  const unsubMine = driverName
    ? onSnapshot(doc(profilesCol, driverName), (snap) => {
      mine = snap.exists() ? snap.data() : null;
      emit();
    }, () => {})
    : () => {};
  return () => {
    unsubAnnuaire();
    unsubMine();
  };
}

// Les comptes créés avant le 9/10/2026 n'ont souvent pas de fiche (l'inscription la
// refusait alors) : ils n'apparaissaient ni dans les listes de chauffeurs ni dans
// « Envoyer à ». À la connexion, on recrée la fiche manquante à partir du compte et de
// la licence réservée à ce nom. Ne touche jamais à une fiche existante.
export async function ensureOwnProfile(user) {
  const name = user?.displayName;
  if (!name || !user.email || !user.emailVerified) return false;
  const ref = doc(profilesCol, name);
  if ((await getDoc(ref)).exists()) return false;
  const lic = await getDocs(query(licensesCol, where("owner", "==", name), limit(1)));
  const l = lic.docs[0];
  await setDoc(ref, {
    email: user.email, // même forme qu'à l'inscription (comparée par cleanupDeletedUser)
    licenseNumber: l ? l.id : "",
    commune: l ? l.data().commune || "" : "",
    banned: false,
    createdAt: Date.parse(user.metadata?.creationTime) || Date.now(),
  });
  return true;
}

// --- Groupes de chauffeurs (« ceux avec qui je travaille ») ---
// Un document par chauffeur : { groups: [{ id, name, members: [noms] }] }.
export function listenMyGroups(driverName, callback) {
  if (!driverName) {
    callback([]);
    return () => {};
  }
  return onSnapshot(doc(driverGroupsCol, driverName), (snap) => {
    callback(snap.exists() ? snap.data().groups || [] : []);
  }, () => callback([]));
}

export async function saveMyGroups(driverName, groups) {
  await setDoc(doc(driverGroupsCol, driverName), { groups, updatedAt: Date.now() });
}

export async function setDriverPhone(name, phone) {
  const ref = doc(profilesCol, name);
  await setDoc(ref, { phone }, { merge: true });
}

// Chat lié à une course précise, entre le posteur et celui qui l'a prise. Chaque message
// porte la liste de ses participants : les règles Firestore ne le laissent lire qu'à eux
// (et à l'admin). La requête doit donc filtrer sur "participants contient mon nom".
export function listenMessages(rideId, driverName, callback) {
  const q = query(messagesCol, where("participants", "array-contains", driverName || "?"),
    where("rideId", "==", rideId), orderBy("createdAt", "asc"));
  return onSnapshot(q, (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })));
  }, (e) => console.error("listenMessages:", e.code || e.message));
}

// Tous mes messages, toutes courses confondues (les 300 derniers) — onglet Messages.
export function listenMyMessages(driverName, callback, maxCount = 300) {
  if (!driverName) {
    callback([]);
    return () => {};
  }
  const q = query(messagesCol, where("participants", "array-contains", driverName),
    orderBy("createdAt", "desc"), limit(maxCount));
  return onSnapshot(q, (snap) => {
    callback(snap.docs.map((d) => ({ id: d.id, ...d.data() })).reverse());
  }, (e) => console.error("listenMyMessages:", e.code || e.message));
}

// Participants : le posteur, le preneur ou demandeur actuel, et l'expéditeur.
export async function sendMessage(ride, senderName, text) {
  const participants = [...new Set([ride.postedBy, ride.takenBy, ride.pendingBy, senderName].filter(Boolean))];
  await addDoc(messagesCol, { rideId: ride.id, senderName, text, createdAt: Date.now(), participants });
}

// Réservé à l'administrateur (les règles Firestore vérifient aussi ce droit côté serveur).
export async function setDriverBanned(name, banned, reason = "") {
  const ref = doc(profilesCol, name);
  await setDoc(ref, { banned, bannedReason: banned ? reason : "" }, { merge: true });
}

// Réservé à l'administrateur. Le navigateur ne peut pas supprimer un compte Firebase
// Auth : c'est la fonction Cloud deleteDriver qui supprime le compte de connexion et
// les données du chauffeur (fiche, position, notifications, licence).
export async function deleteDriverAccount(name) {
  const call = httpsCallable(functions, "deleteDriver");
  const res = await call({ name });
  return res.data;
}

export async function restoreDriverAccount(name) {
  const ref = doc(profilesCol, name);
  await setDoc(ref, { banned: false, deleted: false, bannedReason: "" }, { merge: true });
}

// Réservé à l'admin : complète les profils dont l'email n'a jamais été
// enregistré (comptes créés avant que signUp() ne le sauvegarde), en le
// recopiant depuis Firebase Auth via la fonction Cloud backfillProfileEmails.
export async function backfillProfileEmails() {
  const call = httpsCallable(functions, "backfillProfileEmails");
  const res = await call();
  return res.data;
}

// Réservé à l'admin : efface les données des chauffeurs dont le compte a été supprimé
// dans Firebase Auth, et renvoie la liste des chauffeurs qui existent encore.
export async function syncDriversWithAuth() {
  const call = httpsCallable(functions, "syncDriversWithAuth");
  const res = await call();
  return res.data;
}

// Réservé à l'admin : associe manuellement un email Firebase Auth à un profil,
// pour les cas que backfillProfileEmails ne peut pas résoudre automatiquement.
export async function assignProfileEmail(name, email) {
  const call = httpsCallable(functions, "assignProfileEmail");
  const res = await call({ name, email });
  return res.data;
}

// Distance routière en km (calcul du tarif), via la fonction Cloud routeDistance
// (OpenRouteService, cache, secours OSRM). null si aucun service n'a répondu à temps : à
// l'appelant de retomber sur une estimation. 15 s : couvre le démarrage à froid de la fonction.
const routeDistanceCall = httpsCallable(functions, "routeDistance", { timeout: 15000 });
export async function fetchRouteDistanceKm(from, to) {
  try {
    const res = await routeDistanceCall({ from: { lat: from.lat, lng: from.lng }, to: { lat: to.lat, lng: to.lng } });
    return typeof res.data?.km === "number" ? res.data.km : null;
  } catch (e) {
    return null;
  }
}

// Clé publique VAPID générée dans Firebase Console > Paramètres > Cloud Messaging.
const VAPID_KEY = "BJM083fCjLvVEZNnP2NmsQM146hHmdKNIpZTIMCFx9IXScg1qJH4gWFgiEUPdGqrL_skfBXpajgSiDnRF_D5Eks";

// Enregistre ce téléphone pour recevoir de vraies notifications même appli
// fermée (via un petit programme serveur — Cloud Function). Ne fait rien si
// le navigateur ne supporte pas cette fonctionnalité (ex: anciens navigateurs).
// Jeton de CET appareil, retiré à la déconnexion : un ordinateur partagé ou un
// compte test ne doit plus recevoir les notifs du chauffeur qui s'est déconnecté.
let registeredFcm = null;

// Identifiant stable de l'appareil : quand son jeton FCM change, il REMPLACE l'ancien
// au lieu de s'y ajouter (sinon le même téléphone recevait chaque notif en double).
function fcmDeviceId() {
  try {
    let id = localStorage.getItem("rp-device-id");
    if (!id) {
      id = (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random()).replace(/[^a-zA-Z0-9-]/g, "");
      localStorage.setItem("rp-device-id", id);
    }
    return id;
  } catch {
    return "sans-stockage";
  }
}

async function unregisterFcmToken() {
  if (!registeredFcm) return;
  const { driverName } = registeredFcm;
  registeredFcm = null;
  try {
    await updateDoc(doc(fcmTokensCol, driverName), new FieldPath("devices", fcmDeviceId()), deleteField());
  } catch (e) {
    console.warn("unregisterFcmToken:", e);
  }
}

export async function registerFcmToken(driverName) {
  try {
    const supported = await isSupported();
    if (!supported) return null;
    const registration = await navigator.serviceWorker.register("/firebase-messaging-sw.js");
    const messaging = getMessaging(app);
    const token = await getToken(messaging, { vapidKey: VAPID_KEY, serviceWorkerRegistration: registration });
    if (token) {
      // Un jeton PAR APPAREIL (map devices, clé = identifiant de l'appareil) : avec un seul
      // champ "token", le dernier appareil ouvert (ex. l'ordinateur) écrasait celui du
      // téléphone. Les anciens formats ("token", map "tokens" par jeton) sont effacés : ils
      // gardaient d'anciens jetons du même téléphone, d'où des notifs en double.
      await setDoc(
        doc(fcmTokensCol, driverName),
        {
          devices: { [fcmDeviceId()]: { token, updatedAt: Date.now() } },
          token: deleteField(),
          tokens: deleteField(),
          updatedAt: Date.now(),
        },
        { merge: true }
      );
      registeredFcm = { driverName, token };
    }
    return token;
  } catch (e) {
    console.warn("Notifications push indisponibles sur cet appareil :", e);
    return null;
  }
}

// Le service worker (firebase-messaging-sw.js) n'affiche la notif que si l'appli
// est en arrière-plan ou fermée : quand l'onglet RoulePartner est ouvert et au
// premier plan, Firebase livre le push silencieusement au JS de la page au lieu
// de passer par le service worker, et sans ce listener rien ne s'affiche —
// c'est ce qui faisait "disparaître" les notifs de prise/départ/fin de course
// pendant que le chauffeur avait l'appli sous les yeux.
// Renvoie de quoi retirer le listener : sans ça, chaque changement de compte en
// ajoutait un de plus et la même notif s'affichait 2, 3 fois.
export function listenForegroundMessages(onPayload) {
  let unsub = null;
  let cancelled = false;
  isSupported().then((supported) => {
    if (!supported || cancelled) return;
    unsub = onMessage(getMessaging(app), onPayload);
  });
  return () => {
    cancelled = true;
    if (unsub) unsub();
  };
}

// Envoie un email de confirmation à la NOUVELLE adresse — le changement ne
// devient effectif qu'une fois ce lien cliqué (sécurité standard Firebase).
export async function requestEmailChange(newEmail) {
  await verifyBeforeUpdateEmail(auth.currentUser, newEmail);
}

// Champs libres du profil (commune, société...) — un seul point d'entrée
// générique pour tout ce qui ne demande pas de logique particulière.
export async function updateProfileFields(name, fields) {
  const ref = doc(profilesCol, name);
  await setDoc(ref, fields, { merge: true });
}

// Changer de numéro de licence : libère l'ancienne réservation (les règles
// Firestore n'autorisent qu'un chauffeur à libérer la sienne) et en réserve
// une nouvelle — si le nouveau numéro est déjà pris par quelqu'un d'autre,
// l'écriture est refusée automatiquement par les règles.
export async function changeDriverLicense(driverName, oldLicense, newLicense, commune) {
  const normalized = newLicense.trim().toUpperCase().replace(/\s+/g, "");
  try {
    await setDoc(doc(licensesCol, normalized), {
      owner: driverName,
      commune,
      createdAt: Date.now(),
    });
  } catch (e) {
    throw new Error("license_taken");
  }
  if (oldLicense && oldLicense !== normalized) {
    await deleteDoc(doc(licensesCol, oldLicense)).catch(() => {});
  }
  await setDoc(doc(profilesCol, driverName), { licenseNumber: normalized }, { merge: true });
}
