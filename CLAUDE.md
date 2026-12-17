# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

RoulePartner is a French-language PWA for taxi / VSL (medical transport) drivers to share
rides with each other in real time, with geolocation-based priority dispatch. Backend is
entirely Firebase (Firestore + Auth + Cloud Functions + Cloud Messaging); frontend is a
single-page React app deployed as a static build (Vercel/Netlify, per README.md).

## Commands

```bash
npm install
npm run dev       # Vite dev server, http://localhost:5173
npm run build     # production build to dist/
npm run preview   # serve the production build locally
```

There is no test suite and no linter configured in this repo.

Cloud Functions live under `functions/` as a separate npm package (its own
`node_modules`/`package-lock.json`, no build/test scripts). Deploy with the Firebase CLI:

```bash
firebase deploy --only functions
```

Frontend deploy (per README.md) is `npm run build` followed by `vercel --prod`, or a manual
drag-and-drop of `dist/` to Netlify. `dist/` is checked in as a build artifact in this repo
snapshot — regenerate it with `npm run build` rather than hand-editing.

## Architecture

**Monolithic single-component frontend.** Nearly all app logic — auth screens, the ride
board, filters, the ride form and taxi-fare calculator, the driver map, chat, account/admin
panels — lives in one `App()` function in `src/App.jsx` (~3,700 lines, one big set of
`useState` hooks, no router, no component splitting, no context). When making a change,
search `App.jsx` for the relevant state/handler rather than expecting a dedicated file per
feature.

**`src/firebase.js`** is the only module that talks to Firebase and is the single source of
truth for backend calls (Firestore reads/writes, Auth, FCM token registration). It exports
plain async functions (`addRide`, `claimRide`, `listenRides`, `signUp`, `sendMessage`, etc.)
that `App.jsx` calls directly — there is no separate data layer/store.

**Firestore collections** (all accessed via `src/firebase.js`): `rides`, `positions`
(live driver GPS, keyed by driver name), `profiles` (keyed by driver display name; personal
data — email, licence, commune, company, ban reason), `annuaire` (public directory mirrored from
`profiles` by the `mirrorProfile` function: `{ phone, banned, deleted, admin }`, never written by
the app), `messages` (per-ride chat, each with `participants`), `licenses` (taxi license
numbers reserved as doc IDs to enforce uniqueness at signup), `meta` (server-only: migration
flags), `fcmTokens`, `driverGroups` (each driver's private named groups of
drivers, `{ groups: [{ id, name, members }] }`, readable only by its owner; managed in Compte →
"Mes groupes de chauffeurs", used as shortcuts in
the "Envoyer à" picker). Driver **display name**, not UID, is used as the primary
key/identity across collections (profiles, positions, chat participants, ban/delete logic).

Firestore security rules live in `firestore.rules` (referenced by `firebase.json`) and are
deployed from the repo with `firebase deploy --only firestore:rules` — the live ruleset was
verified identical to the repo file on 2026-09-29. `scripts/test-regles.mjs` tests the ride
rules against the emulators (`firebase emulators:start --config firebase.sim.json --only
auth,firestore --project demo-roulepartner`). Rule changes must stay in sync with the ride
writes in `src/firebase.js` / `src/App.jsx` (e.g. `pendingAt` server timestamp on claims).
Composite indexes live in `firestore.indexes.json` (deploy with `--only firestore:indexes` and
wait until they are built before shipping a client that needs them).

**Privacy model (lot B, 2026-12-17).** A Firestore rule cannot hide single fields, so private data
is split by document: non-admin clients read `annuaire` + their own `profiles` doc
(`listenProfiles`), messages via `participants array-contains me` (`listenMessages`,
`listenMyMessages`; `sendMessage` sets participants = poster, taker/requester, sender), and rides
via `visibleTo` (`listenRides`: `"*"` = public, else poster + assignees). `visibleTo` is written
**only by the server** (`notifyNewRide` on create, `notifyRideStatusChange` when assignees change);
`completeMessage` adds participants to messages from old app versions; `migrerConfidentialite`
(run automatically by `remindUpcomingRides` until `meta/migrations.confidentialite` is set)
backfilled existing data. Rollout is in two steps so old cached PWAs keep working: `firestore.rules`
is step 1 (data still readable by all verified drivers, plus `annuaire`); `firestore.etape2.rules`
is the locked-down step 2 (profiles/licenses owner+admin, messages participants, rides
`canReadRide`), to be copied over `firestore.rules` and deployed once every phone runs the new app
(the app now checks for updates hourly, `src/main.jsx`). `scripts/test-confidentialite.mjs` tests
both steps against the emulators (start them fresh: the emulator runs functions one at a time and
`notifyNewRide` holds 30 s per public ride).

**Priority dispatch is computed server-side only** (since 2026-12-17):
`functions/index.js` (`PRIORITY_RADIUS_KM`, `PRIORITY_MAX_DRIVERS`, `computePriorityDrivers()`,
`loadPositions()` reading only on-duty positions) writes `priorityDrivers` / `priorityUntil` on
the ride in `notifyNewRide`, sends the pushes, waits out the window, then re-checks the ride is
still `disponible` before notifying everyone else. The client has no priority computation: it
waits for `ride.priorityDrivers` (≈1 s) before choosing the full-screen priority alert vs. a plain
notification (`announceNewRide` / `awaitingPriorityRef` in `App.jsx`, 15 s fallback), and greys
"Je la prends" meanwhile. Only `PRIORITY_WINDOW_MS` and `POSITION_FRESH_MS` are still duplicated
in `src/lib/constants.js` and must match the server.

**Scaling constraints (target: 1000+ drivers).** Clients must not keep a permanent listener on
every driver's position (cost grows with drivers²): `listenPositions` is mounted only when needed
(`needPositions` in `App.jsx`: map tab, "Envoyer à" picker, admin), and non-admins only get
on-duty positions (`freshMs`). The driver's own position is local state (`myPosition`), not read
back from Firestore. `listenRides` merges the 200 latest rides with *all* open ones
(`disponible`/`en_attente`), so open rides never drop off the board.
`scripts/test-montee-en-charge.mjs` tests this against the emulators (`--only
auth,firestore,functions`).

The admin user is identified by a hardcoded `ADMIN_EMAIL` constant duplicated in
`src/App.jsx`, `functions/index.js`, and referenced in a comment in `src/firebase.js`. If it
ever changes, update all three.

**Ride lifecycle** (`status` field): `disponible` → `en_attente` (claim pending confirmation,
via `claimRide`'s Firestore transaction to avoid double-claims) → `prise` → `en_cours` → `terminee`.

**Rides sent to chosen drivers** (`assignees: string[]` + `assignRefused: string[]`; older rides
use a single `assignedTo` + `assignStatus: "refusee"`, still read via `rideAssignees()` /
`rideAssignRefused()` in `src/firebase.js` and `assigneesOf()` / `refusedOf()` in
`functions/index.js`): hidden client-side from everyone but the poster, the assignees who haven't
refused (while `disponible`) and the taker, and readable only by the poster, assignees, taker and
admin once `firestore.etape2.rules` is live (`visibleTo`, see "Privacy model"). No
priority window (`notifyNewRide` writes `priorityDrivers: []` and notifies only the assignees);
`isClaim` refuses them. The first assignee to accept gets it (straight to `prise`; rules require
`disponible`); a refusal or release appends the driver to `assignRefused`. When none are left, it is
back with the poster, who can resend it or publish it to everyone (clear `assignees`). Push
notifications for these transitions: `handleAssignmentChange()` in `functions/index.js`.

**Patient data is private**: a ride's patient name/phone (health data) never lives in the
ride doc (readable by every verified driver) but in `rides/{id}/prive/patient` (same read rules
as the transport voucher `prive/bon`: poster, requester, taker, admin); the ride only keeps
`hasPatient` / `patientAt`. `addRide` / `updateRide` split it out; legacy rides with inline
patient fields (or patient values in `modifiedAfterAccept`) are migrated client-side by the
poster/admin (`migrateRidePatient`). Rules reject non-empty inline `patient` / `patientTel`.

**Ride deletion is soft** (`deleted`/`deletedBy`/`deletedAt`, via `archiveRide`): archived rides
are hidden everywhere and shown to the admin only, in the "Corbeille" view (restore or hard
delete). A driver may archive only their own ride while it is still `disponible` and unclaimed;
after that only the admin can. Hard `delete` on `rides` is admin-only in `firestore.rules`.
Completed rides older than `AUTO_PURGE_DAYS` are purged client-side (there's no scheduled
server-side job for this — see the comment in `App.jsx` near the purge effect).

**Service worker**: `public/firebase-messaging-sw.js` is the one actually served/deployed
(Vite copies `public/` verbatim; it must live there for FCM to find it at
`/firebase-messaging-sw.js`). The `firebase-messaging-sw.js` at the repo root is a stale,
out-of-date duplicate — don't edit it expecting it to take effect.

**`index.js.js` at the repo root is dead code**, not the Cloud Functions entry point — the
deployed function source is `functions/index.js` (per `firebase.json`'s `"source": "functions"`).
Don't confuse the two; they've diverged (the root file is an older take on the same
notification logic).

**PWA config** (manifest, icons, service-worker registration strategy) lives in
`vite.config.js` via `vite-plugin-pwa`, separate from the FCM service worker above.

**Taxi fare calculator** (`src/lib/tarif.js`): `computeTaxiConventionneTarif()` and the
`DEPARTMENT_KM_RATES` / `TAXI_*` constants encode French "taxi conventionné" pricing rules
(per-department km rates, night/weekend/TPMR surcharges, empty-return surcharge).
`computeTaxiPayantTarif()` and the `TAXI_PAYANT_*` constants encode the Bas-Rhin 2026
prefectoral fares for paid rides (`type: "taxi_payant"`): prise en charge + km × tarif A/B/C/D
(A/B aller-retour, C/D aller simple; B/D = 19h-7h, Sundays and Alsace-Moselle holidays via
`isTaxiPayantNuit(date, heure)`), waiting time, luggage / 5th-passenger supplements, 8 € minimum.
These are domain/regulatory constants, not arbitrary config — treat changes to them as
business-logic changes requiring confirmation, not cleanup (the paid fares change with each
yearly prefectoral order).

**Language**: all UI text, most code comments, and several data values (ride status strings,
etc.) are in French. Match this when adding UI copy or comments.
