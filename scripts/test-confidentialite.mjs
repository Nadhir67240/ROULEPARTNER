// Tests du lot « confidentialité » (annuaire public, fiches privées, messages réservés aux
// participants, courses envoyées visibles des seuls chauffeurs choisis), contre les ÉMULATEURS :
//   firebase emulators:start --config firebase.sim.json --only auth,firestore,functions --project demo-roulepartner
//   node scripts/test-confidentialite.mjs
// 1) données « anciennes » + migration (migrerConfidentialite) sous les règles de l'étape 1 ;
// 2) chargement de firestore.etape2.rules, puis les requêtes de la nouvelle appli doivent
//    passer et les lectures indiscrètes être refusées.

import { readFileSync } from "node:fs";
import { initializeApp } from "firebase/app";
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword, updateProfile } from "firebase/auth";
import {
  getFirestore, connectFirestoreEmulator, doc, setDoc, getDoc, getDocs, addDoc, updateDoc, deleteField,
  query, collection, where, orderBy, limit,
} from "firebase/firestore";
import { getFunctions, connectFunctionsEmulator, httpsCallable } from "firebase/functions";

const PROJECT_ID = "demo-roulepartner";
const ADMIN_EMAIL = "taxi-vsl67@hotmail.com";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const BASE = `projects/${PROJECT_ID}/databases/(default)/documents`;

async function reset() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/${BASE}`, { method: "DELETE" });
  await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: "DELETE" });
}
async function loadRules(file) {
  const res = await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT_ID}:securityRules`, {
    method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ rules: { files: [{ name: file, content: readFileSync(new URL(`../${file}`, import.meta.url), "utf8") }] } }),
  });
  if (!res.ok) throw new Error(`règles ${file}: ${await res.text()}`);
}

async function makeUser(name, { email = null, verified = true } = {}) {
  const app = initializeApp({ apiKey: "demo-key", projectId: PROJECT_ID }, email || name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  const fns = getFunctions(app, "europe-west1");
  connectFunctionsEmulator(fns, "127.0.0.1", 5001);
  const cred = await createUserWithEmailAndPassword(auth, email || `${name.replace(/\s/g, "")}@test.fr`, "motdepasse123");
  await updateProfile(cred.user, { displayName: name });
  if (verified) await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:update`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ localId: cred.user.uid, emailVerified: true }),
  });
  await cred.user.getIdToken(true);
  return { name, db, fns, email: cred.user.email };
}

const enc = (v) => v === null ? { nullValue: null }
  : typeof v === "string" ? { stringValue: v }
  : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
  : typeof v === "boolean" ? { booleanValue: v }
  : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
  : { nullValue: null };
async function adminWrite(docs) {
  const writes = docs.map(([path, data]) => ({
    update: { name: `${BASE}/${path}`, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)])) },
  }));
  const res = await fetch(`http://127.0.0.1:8080/v1/${BASE}:commit`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ writes }),
  });
  if (!res.ok) throw new Error(`adminWrite: ${await res.text()}`);
}
async function adminRead(path) {
  const res = await fetch(`http://127.0.0.1:8080/v1/${BASE}/${path}`, { headers: { Authorization: "Bearer owner" } });
  if (!res.ok) return null;
  const d = await res.json();
  const dec = (v) => "stringValue" in v ? v.stringValue : "booleanValue" in v ? v.booleanValue
    : "integerValue" in v ? Number(v.integerValue) : "arrayValue" in v ? (v.arrayValue.values || []).map(dec) : null;
  return Object.fromEntries(Object.entries(d.fields || {}).map(([k, v]) => [k, dec(v)]));
}
async function waitFor(fn, ms = 20000) {
  for (let t = 0; t < ms; t += 400) {
    const v = await fn();
    if (v) return v;
    await sleep(400);
  }
  return null;
}

let pass = 0, fail = 0;
function check(label, ok, detail = "") {
  ok ? pass++ : fail++;
  console.log(`${ok ? "OK " : "KO "} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
}
async function expect(label, shouldPass, fn) {
  let ok, err;
  try { await fn(); ok = true; } catch (e) { ok = false; err = e.code || e.message; }
  check(`${shouldPass ? "autorisé" : "refusé  "} — ${label}`, ok === shouldPass, ok ? "accepté à tort" : err);
}
const ids = (snap) => snap.docs.map((d) => d.id).sort();

// ------------------------------------------------------------------ 1) étape 1 + migration
await reset();
await loadRules("firestore.rules");
const adm = await makeUser("Patron", { email: ADMIN_EMAIL });
const poster = await makeUser("Poster");
const choisi = await makeUser("Choisi");
const autre = await makeUser("Autre");
const now = Date.now();

await adminWrite([
  ["profiles/Patron", { email: ADMIN_EMAIL, phone: "0600000000", banned: false }],
  ["profiles/Poster", { email: "poster@test.fr", licenseNumber: "L1", commune: "Strasbourg", phone: "0611111111", banned: false }],
  ["profiles/Choisi", { email: "choisi@test.fr", licenseNumber: "L2", commune: "Haguenau", phone: "0622222222", banned: false }],
  ["profiles/Autre", { email: "autre@test.fr", licenseNumber: "L3", commune: "Colmar", banned: false }],
  ["licenses/L1", { owner: "Poster", commune: "Strasbourg" }],
  ["licenses/L3", { owner: "Autre", commune: "Colmar" }],
  // Anciennes courses, sans visibleTo.
  ["rides/pub", { depart: "A", arrivee: "B", heure: "10:00", type: "taxi", postedBy: "Poster", status: "disponible",
    takenBy: null, createdAt: now - 5000, priorityDrivers: [], priorityUntil: 0 }],
  ["rides/envoyee", { depart: "A", arrivee: "B", heure: "11:00", type: "taxi", postedBy: "Poster", status: "disponible",
    takenBy: null, createdAt: now - 4000, priorityDrivers: [], priorityUntil: 0, assignees: ["Choisi"], assignRefused: [] }],
  ["rides/ancien-format", { depart: "A", arrivee: "B", heure: "12:00", type: "taxi", postedBy: "Poster", status: "prise",
    takenBy: "Choisi", createdAt: now - 3000, priorityDrivers: [], priorityUntil: 0, assignedTo: "Choisi" }],
  // Ancienne conversation (sans participants) entre Poster et Choisi.
  ["messages/m1", { rideId: "ancien-format", senderName: "Poster", text: "Bonjour", createdAt: now - 2000 }],
  ["messages/m2", { rideId: "ancien-format", senderName: "Choisi", text: "OK", createdAt: now - 1000 }],
]);

let res;
try {
  res = (await httpsCallable(adm.fns, "migrerConfidentialite", { timeout: 120000 })({ force: true })).data;
  check("migration lancée par l'admin", true);
} catch (e) {
  check("migration lancée par l'admin", false, e.code || e.message);
}
await expect("migration refusée à un chauffeur", false, () => httpsCallable(autre.fns, "migrerConfidentialite")({}));
check("migration : 4 fiches recopiées dans l'annuaire", res?.annuaire === 4, JSON.stringify(res));

const vis = async (id) => (await adminRead(`rides/${id}`))?.visibleTo;
check("course publique : visibleTo = [*]", JSON.stringify(await vis("pub")) === '["*"]', JSON.stringify(await vis("pub")));
check("course envoyée : visibleTo = [Poster, Choisi]", JSON.stringify(await vis("envoyee")) === '["Poster","Choisi"]', JSON.stringify(await vis("envoyee")));
check("ancien format (assignedTo) : [Poster, Choisi]", JSON.stringify(await vis("ancien-format")) === '["Poster","Choisi"]');
const m1 = await adminRead("messages/m1");
check("message ancien : participants complétés", JSON.stringify(m1?.participants) === '["Poster","Choisi"]', JSON.stringify(m1?.participants));
const annPatron = await adminRead("annuaire/Patron");
check("annuaire : l'admin est marqué admin (depuis son compte Auth)", annPatron?.admin === true, JSON.stringify(annPatron));
const annPoster = await adminRead("annuaire/Poster");
check("annuaire : pas d'email ni de licence", annPoster && !("email" in annPoster) && !("licenseNumber" in annPoster) && annPoster.phone === "0611111111",
  JSON.stringify(annPoster));

// Écritures d'une ANCIENNE version de l'appli (règles étape 1), rattrapées par le serveur.
await setDoc(doc(poster.db, "rides/vieille-appli"), { depart: "A", arrivee: "B", heure: "13:00", type: "taxi",
  postedBy: "Poster", status: "disponible", takenBy: null, createdAt: Date.now(), assignees: ["Choisi"], assignRefused: [] });
check("ancienne appli : visibleTo posé par le serveur à la création",
  !!(await waitFor(async () => JSON.stringify(await vis("vieille-appli")) === '["Poster","Choisi"]')));
const oldMsg = await addDoc(collection(choisi.db, "messages"), { rideId: "ancien-format", senderName: "Choisi", text: "vieux", createdAt: Date.now() });
check("ancienne appli : participants ajoutés au message par le serveur",
  !!(await waitFor(async () => Array.isArray((await adminRead(`messages/${oldMsg.id}`))?.participants))));
await setDoc(doc(poster.db, "profiles/Poster"), { phone: "0699999999" }, { merge: true });
check("fiche modifiée : annuaire mis à jour par le serveur",
  !!(await waitFor(async () => (await adminRead("annuaire/Poster"))?.phone === "0699999999")));

// ------------------------------------------------------------------ 2) étape 2
await loadRules("firestore.etape2.rules");
const rides = collection(autre.db, "rides");
const OPEN = ["disponible", "en_attente"];

// Courses
try {
  const pubRecent = await getDocs(query(rides, where("visibleTo", "array-contains", "*"), orderBy("createdAt", "desc"), limit(200)));
  check("Autre : courses publiques récentes, sans les envoyées", JSON.stringify(ids(pubRecent)) === '["pub"]', ids(pubRecent).join(","));
  const pubOpen = await getDocs(query(rides, where("visibleTo", "array-contains", "*"), where("status", "in", OPEN)));
  check("Autre : courses publiques ouvertes", JSON.stringify(ids(pubOpen)) === '["pub"]', ids(pubOpen).join(","));
  const mine = await getDocs(query(rides, where("visibleTo", "array-contains", "Autre"), orderBy("createdAt", "desc"), limit(200)));
  check("Autre : aucune course envoyée à lui", mine.empty);
} catch (e) {
  check("requêtes de courses de la nouvelle appli autorisées", false, e.code || e.message);
}
await expect("Choisi : courses qu'on lui a envoyées", true, async () => {
  const snap = await getDocs(query(collection(choisi.db, "rides"), where("visibleTo", "array-contains", "Choisi"), orderBy("createdAt", "desc"), limit(200)));
  if (!ids(snap).includes("envoyee")) throw new Error("envoyee absente: " + ids(snap));
});
await expect("Choisi : « Mes courses » (takenBy == moi)", true, () =>
  getDocs(query(collection(choisi.db, "rides"), where("takenBy", "==", "Choisi"))));
await expect("Poster : « Mes courses » (postedBy == moi)", true, () =>
  getDocs(query(collection(poster.db, "rides"), where("postedBy", "==", "Poster"))));
await expect("Autre : lire une course envoyée à Choisi", false, () => getDoc(doc(autre.db, "rides/envoyee")));
await expect("Autre : ancienne requête sans filtre (ancienne appli)", false, () =>
  getDocs(query(rides, orderBy("createdAt", "desc"), limit(200))));
await expect("Admin : toutes les courses", true, () => getDocs(query(collection(adm.db, "rides"), orderBy("createdAt", "desc"), limit(200))));
await expect("Poster : publier une course en fixant visibleTo lui-même", false, () =>
  setDoc(doc(poster.db, "rides/triche"), { depart: "A", arrivee: "B", heure: "9:00", type: "taxi", postedBy: "Poster",
    status: "disponible", takenBy: null, createdAt: Date.now(), visibleTo: ["*"] }));

await setDoc(doc(poster.db, "rides/nouvelle"), { depart: "A", arrivee: "B", heure: "14:00", type: "taxi", postedBy: "Poster",
  status: "disponible", takenBy: null, createdAt: Date.now(), assignees: ["Choisi"], assignRefused: [] });
await expect("Poster relit aussitôt sa course envoyée", true, () => getDoc(doc(poster.db, "rides/nouvelle")));
check("nouvelle course envoyée : visible de Choisi",
  !!(await waitFor(async () => {
    try { return (await getDoc(doc(choisi.db, "rides/nouvelle"))).exists(); } catch { return false; }
  })));
await expect("Autre : lire la nouvelle course envoyée", false, () => getDoc(doc(autre.db, "rides/nouvelle")));
await expect("Poster : changer visibleTo lui-même", false, () => updateDoc(doc(poster.db, "rides/nouvelle"), { visibleTo: ["*"] }));
// Le posteur la publie à tous (sendRideToDrivers avec liste vide).
await updateDoc(doc(poster.db, "rides/nouvelle"), { assignees: deleteField(), assignRefused: deleteField(), assignRespondedAt: deleteField() });
check("publiée à tous : Autre la voit (visibleTo remis à [*] par le serveur)",
  !!(await waitFor(async () => {
    try { return (await getDoc(doc(autre.db, "rides/nouvelle"))).exists(); } catch { return false; }
  })));

// Fiches, annuaire, licences
await expect("Autre : lire la fiche complète de Poster", false, () => getDoc(doc(autre.db, "profiles/Poster")));
await expect("Autre : lister toutes les fiches (ancienne appli)", false, () => getDocs(collection(autre.db, "profiles")));
await expect("Autre : lire sa propre fiche", true, () => getDoc(doc(autre.db, "profiles/Autre")));
await expect("Autre : lire l'annuaire", true, () => getDocs(collection(autre.db, "annuaire")));
await expect("Autre : écrire dans l'annuaire", false, () => setDoc(doc(autre.db, "annuaire/Autre"), { admin: true }));
await expect("Autre : changer son téléphone", true, () => setDoc(doc(autre.db, "profiles/Autre"), { phone: "0633333333" }, { merge: true }));
await expect("Autre : changer sa commune et sa société", true, () =>
  setDoc(doc(autre.db, "profiles/Autre"), { commune: "Sélestat", companyName: "Taxi A", siret: "123", companyAddress: "rue" }, { merge: true }));
await expect("Autre : se dé-bannir / changer son email", false, () =>
  setDoc(doc(autre.db, "profiles/Autre"), { email: ADMIN_EMAIL }, { merge: true }));
await expect("Autre : lire la licence de Poster", false, () => getDoc(doc(autre.db, "licenses/L1")));
await expect("Autre : retrouver sa licence (ensureOwnProfile)", true, () =>
  getDocs(query(collection(autre.db, "licenses"), where("owner", "==", "Autre"), limit(1))));
await expect("Admin : lire toutes les fiches", true, () => getDocs(collection(adm.db, "profiles")));

// Inscription (compte non confirmé) : fiche créée, nom déjà pris refusé.
const nouveau = await makeUser("Nouveau", { verified: false });
await expect("inscription : création de sa fiche", true, () =>
  setDoc(doc(nouveau.db, "profiles/Nouveau"), { email: nouveau.email, licenseNumber: "L9", commune: "X", banned: false, createdAt: Date.now() }));
const imposteur = await makeUser("Poster", { verified: false, email: "imposteur@test.fr" });
await expect("inscription : nom déjà pris", false, () =>
  setDoc(doc(imposteur.db, "profiles/Poster"), { email: imposteur.email, licenseNumber: "L8", commune: "X", banned: false, createdAt: Date.now() }));
await expect("inscription : licence déjà prise", false, () =>
  setDoc(doc(nouveau.db, "licenses/L1"), { owner: "Nouveau", commune: "X", createdAt: Date.now() }));

// Messages
const msgs = (u) => collection(u.db, "messages");
await expect("Choisi : ses messages (participants)", true, async () => {
  const snap = await getDocs(query(msgs(choisi), where("participants", "array-contains", "Choisi"), orderBy("createdAt", "desc"), limit(300)));
  if (snap.size < 2) throw new Error(`${snap.size} message(s)`);
});
await expect("Poster : conversation d'une course", true, () =>
  getDocs(query(msgs(poster), where("participants", "array-contains", "Poster"), where("rideId", "==", "ancien-format"), orderBy("createdAt", "asc"))));
await expect("Autre : lire les messages d'une course (ancienne requête)", false, () =>
  getDocs(query(msgs(autre), where("rideId", "==", "ancien-format"), orderBy("createdAt", "asc"))));
await expect("Autre : lire un message précis", false, () => getDoc(doc(autre.db, "messages/m1")));
await expect("Choisi (preneur) : écrire au posteur", true, () =>
  addDoc(msgs(choisi), { rideId: "ancien-format", senderName: "Choisi", text: "J'arrive", createdAt: Date.now(), participants: ["Poster", "Choisi"] }));
await expect("Autre : écrire dans une course qui n'est pas la sienne", false, () =>
  addDoc(msgs(autre), { rideId: "ancien-format", senderName: "Autre", text: "?", createdAt: Date.now(), participants: ["Poster", "Autre"] }));
await expect("Choisi : ajouter un intrus aux participants", false, () =>
  addDoc(msgs(choisi), { rideId: "ancien-format", senderName: "Choisi", text: "x", createdAt: Date.now(), participants: ["Poster", "Choisi", "Autre"] }));
await expect("message sans participants (ancienne appli)", false, () =>
  addDoc(msgs(choisi), { rideId: "ancien-format", senderName: "Choisi", text: "x", createdAt: Date.now() }));
await expect("Poster : écrire seul sur sa course pas encore prise", true, () =>
  addDoc(msgs(poster), { rideId: "pub", senderName: "Poster", text: "Info", createdAt: Date.now(), participants: ["Poster"] }));
await expect("Poster : supprimer son message", true, async () => {
  const m = await addDoc(msgs(poster), { rideId: "pub", senderName: "Poster", text: "oups", createdAt: Date.now(), participants: ["Poster"] });
  const { deleteDoc } = await import("firebase/firestore");
  await deleteDoc(m);
});

console.log(`\n${pass} OK, ${fail} KO`);
process.exit(fail ? 1 : 0);
