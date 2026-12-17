// Tests des changements « montée en charge » (positions écoutées à la demande, priorité
// calculée par le serveur seul, courses ouvertes jamais coupées par la limite de 200),
// contre les ÉMULATEURS (jamais la production) :
//   firebase emulators:start --config firebase.sim.json --only auth,firestore,functions --project demo-roulepartner
//   node scripts/test-montee-en-charge.mjs

import { initializeApp } from "firebase/app";
import { getAuth, connectAuthEmulator, createUserWithEmailAndPassword, updateProfile } from "firebase/auth";
import {
  getFirestore, connectFirestoreEmulator, doc, setDoc, onSnapshot, query, collection, where, orderBy, limit,
} from "firebase/firestore";

const PROJECT_ID = "demo-roulepartner";
const FRESH_MS = 15 * 60 * 1000; // POSITION_FRESH_MS
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function reset() {
  await fetch(`http://127.0.0.1:8080/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`, { method: "DELETE" });
  await fetch(`http://127.0.0.1:9099/emulator/v1/projects/${PROJECT_ID}/accounts`, { method: "DELETE" });
}

async function makeUser(name) {
  const app = initializeApp({ apiKey: "demo-key", projectId: PROJECT_ID }, name);
  const auth = getAuth(app);
  connectAuthEmulator(auth, "http://127.0.0.1:9099", { disableWarnings: true });
  const db = getFirestore(app);
  connectFirestoreEmulator(db, "127.0.0.1", 8080);
  const cred = await createUserWithEmailAndPassword(auth, `${name.replace(/\s/g, "")}@test.fr`, "motdepasse123");
  await updateProfile(cred.user, { displayName: name });
  await fetch(`http://127.0.0.1:9099/identitytoolkit.googleapis.com/v1/projects/${PROJECT_ID}/accounts:update`, {
    method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
    body: JSON.stringify({ localId: cred.user.uid, emailVerified: true }),
  });
  await cred.user.getIdToken(true);
  return { name, db };
}

// Écriture directe sans passer par les règles (préparation), en lot.
async function adminWrite(docs) {
  const enc = (v) => v === null ? { nullValue: null }
    : typeof v === "string" ? { stringValue: v }
    : typeof v === "number" ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v })
    : typeof v === "boolean" ? { booleanValue: v }
    : Array.isArray(v) ? { arrayValue: { values: v.map(enc) } }
    : { nullValue: null };
  const base = `projects/${PROJECT_ID}/databases/(default)/documents`;
  for (let i = 0; i < docs.length; i += 400) {
    const writes = docs.slice(i, i + 400).map(([path, data]) => ({
      update: { name: `${base}/${path}`, fields: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, enc(v)])) },
    }));
    const res = await fetch(`http://127.0.0.1:8080/v1/${base}:commit`, {
      method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer owner" },
      body: JSON.stringify({ writes }),
    });
    if (!res.ok) throw new Error(`adminWrite: ${await res.text()}`);
  }
}

// Premier instantané d'une requête (ou l'erreur des règles).
const once = (q) => new Promise((resolve, reject) => {
  const unsub = onSnapshot(q, (snap) => { unsub(); resolve(snap.docs.map((d) => ({ id: d.id, ...d.data() }))); }, reject);
});

let pass = 0, fail = 0;
function check(label, ok, detail = "") {
  ok ? pass++ : fail++;
  console.log(`${ok ? "OK " : "KO "} ${label}${ok || !detail ? "" : ` — ${detail}`}`);
}

await reset();
const now = Date.now();
const lecteur = await makeUser("Lecteur");
const posteur = await makeUser("Posteur");
const proche = await makeUser("Proche");

// --- 1. Positions : seulement les chauffeurs en service ---
// Gare de Strasbourg ≈ 48.5850, 7.7350.
await adminWrite([
  ["positions/Proche", { lat: 48.5852, lng: 7.7352, updatedAt: now - 60 * 1000 }],
  ["positions/Ancien", { lat: 48.5851, lng: 7.7351, updatedAt: now - 3 * 60 * 60 * 1000 }],
  ["positions/Loin", { lat: 48.70, lng: 7.90, updatedAt: now - 2 * 60 * 1000 }],
]);
try {
  const fresh = await once(query(collection(lecteur.db, "positions"), where("updatedAt", ">=", Date.now() - FRESH_MS)));
  const names = fresh.map((p) => p.id).sort();
  check("positions en service seulement (Ancien exclu)", JSON.stringify(names) === JSON.stringify(["Loin", "Proche"]), names.join(","));
} catch (e) {
  check("lecture des positions en service autorisée", false, e.code || e.message);
}

// --- 2. Courses : une course ouverte ancienne reste visible malgré 210 courses plus récentes ---
const rides = [];
for (let i = 0; i < 210; i++) {
  rides.push([`rides/t${i}`, { depart: "A", arrivee: "B", heure: "10:00", type: "taxi", postedBy: "Posteur",
    status: "terminee", takenBy: "Proche", createdAt: now - i * 1000, priorityDrivers: [], priorityUntil: 0 }]);
}
rides.push(["rides/vieille-dispo", { depart: "A", arrivee: "B", heure: "16:00", type: "taxi", postedBy: "Posteur",
  status: "disponible", takenBy: null, createdAt: now - 10 * 60 * 60 * 1000, priorityDrivers: [], priorityUntil: 0 }]);
rides.push(["rides/vieille-attente", { depart: "A", arrivee: "B", heure: "17:00", type: "taxi", postedBy: "Posteur",
  status: "en_attente", pendingBy: "Lecteur", takenBy: null, createdAt: now - 11 * 60 * 60 * 1000, priorityDrivers: [], priorityUntil: 0 }]);
await adminWrite(rides);
try {
  const recent = await once(query(collection(lecteur.db, "rides"), orderBy("createdAt", "desc"), limit(200)));
  const open = await once(query(collection(lecteur.db, "rides"), where("status", "in", ["disponible", "en_attente"])));
  const merged = new Map([...recent, ...open].map((r) => [r.id, r]));
  check("ancienne limite seule : la course dispo ancienne était coupée", !recent.some((r) => r.id === "vieille-dispo"));
  check("nouvelle écoute : course disponible ancienne visible", merged.has("vieille-dispo"));
  check("nouvelle écoute : course en attente ancienne visible", merged.has("vieille-attente"));
  check("nouvelle écoute : 200 récentes + 2 ouvertes", merged.size === 202, String(merged.size));
} catch (e) {
  check("lecture des courses ouvertes autorisée", false, e.code || e.message);
}

// --- 3. Priorité calculée par le serveur seul (Cloud Function notifyNewRide) ---
// Le chauffeur proche écoute les courses comme l'appli : la course arrive d'abord sans
// priorityDrivers, puis avec la liste du serveur (qui ignore la position périmée d'Ancien).
const seen = [];
const unsub = onSnapshot(query(collection(proche.db, "rides"), where("status", "in", ["disponible", "en_attente"])), (snap) => {
  snap.docChanges().forEach((c) => {
    if (c.doc.id === "prio") seen.push(c.doc.data().priorityDrivers);
  });
});
await sleep(500);
await setDoc(doc(posteur.db, "rides/prio"), {
  depart: "Gare de Strasbourg", arrivee: "CHU", heure: "18:00", date: "2026-12-17", tarif: "30", type: "taxi",
  postedBy: "Posteur", status: "disponible", takenBy: null, createdAt: Date.now(),
  departLat: 48.5850, departLng: 7.7350,
});
for (let i = 0; i < 60 && !seen.some(Array.isArray); i++) await sleep(500);
unsub();
const final = seen.find(Array.isArray);
check("le serveur écrit priorityDrivers", Array.isArray(final), "rien après 30 s (fonctions démarrées ?)");
check("prioritaire = Proche seul (position périmée et lointaine ignorées)", JSON.stringify(final) === JSON.stringify(["Proche"]), JSON.stringify(final));
// Les deux ordres sont gérés par l'appli (annonce immédiate, ou en attente de la liste).
console.log(`   (vu par l'appli : ${seen.map((s) => (Array.isArray(s) ? JSON.stringify(s) : "sans liste")).join(" puis ")})`);

console.log(`\n${pass} OK, ${fail} KO`);
process.exit(fail ? 1 : 0);
