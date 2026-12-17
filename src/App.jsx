import React, { useState, useEffect, useCallback, useRef, useMemo } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  Car, MapPin, Clock, User, Plus, Check, Trash2, Siren, RotateCcw,
  Stethoscope, X, Navigation, Timer, LogOut, ChevronUp, ChevronLeft, ChevronRight, MessageCircle, Home,
  Phone, List, Map as MapIcon, History, CalendarDays,
  FileText, Camera, Settings, Building2, Shield, Send, Euro, Copy, Pencil,
  Users, LayoutDashboard, LifeBuoy, Mail, Filter, Bell, Eye, EyeOff, Star,
} from "lucide-react";
import {
  listenRides, listenMyRides, addRide, updateRide, deleteRide, archiveRide, restoreRide, claimRide, getRideAttachment, getRidePatient, migrateRidePatient, rideLeaksPatient,
  listenPositions, setDriverPosition, clearDriverPosition,
  listenProfiles, setDriverPhone,
  listenMessages, sendMessage, listenMessagesForRides,
  requestEmailChange, updateProfileFields, changeDriverLicense,
  setDriverBanned, deleteDriverAccount, restoreDriverAccount, registerFcmToken, backfillProfileEmails, assignProfileEmail, syncDriversWithAuth, ensureOwnProfile,
  isAssignedRide, rideAssignees, rideAssignRefused, rideAssigneesPending, refuseAssignedRide, releaseAssignedRide, sendRideToDrivers, listenMyGroups, saveMyGroups,
  watchAuthState, signUp, logIn, logOut, deleteOwnAccount, resendVerificationEmail, reloadUser, requestPasswordReset,
  listenForegroundMessages, fetchRouteDistanceKm,
} from "./firebase";
import { TYPES, TRAJET_TYPES, trajetLabel, PRIORITY_WINDOW_MS, POSITION_FRESH_MS, POSITION_WRITE_MIN_MS, POSITION_WRITE_MAX_MS, POSITION_WRITE_MIN_KM, AVG_SPEED_KMH, CLAIM_CONFIRM_WINDOW_MS, AUTO_PURGE_DAYS, ADMIN_EMAIL, emptyForm, uid, typeMeta, tintBg, statusColor } from "./lib/constants";
import { DEPARTMENT_KM_RATES, DEFAULT_DEPARTMENT, DEFAULT_KM_RATE, computeTaxiConventionneTarif, computeTaxiPayantTarif, isTaxiPayantNuit, TAXI_PAYANT_KM_RATES, TAXI_PAYANT_PEC, TAXI_PAYANT_HEURE_ATTENTE, autoDetectNightWeekend, addressCityDept, isGrandeVilleZone, matchesGrandeVilleExtension } from "./lib/tarif";
import { formatPostedAt, dateKey, todayKey, timePlusMinutes, formatRideDate, FRENCH_MONTHS, formatDayMonth, FRENCH_WEEKDAYS_SHORT, keyFromDate, dateFromKey, addDaysKey, startOfWeekKey, rideTimingBadge, thisWeekRange } from "./lib/dates";
import { unlockAudio, vibrate, playAlertSound, notifyNewRide, notifyPriorityRide, notifyClaimRequest, notifyRideReleased, notifyStatusChange, notifyRideModified, notifyNewMessage, notifyAssignedRide, notifyAssignRefused } from "./lib/alerts";
import { loadRideDraft, saveRideDraft, clearRideDraft, loadRecentAddresses, saveRecentAddress, toggleAddressPinned, RECENT_ADDRESSES_SHOWN } from "./lib/storage";
import { localAddressMatches, dropDuplicateResults } from "./lib/addressShortcuts";
import { distanceKm, ridePickupCoords, wazeUrl, googleMapsUrl, cardLocality, shortAddress, isMedicalPoi, fetchBanSuggestions, interleaveResults, rankAddressResults, suggestionDistanceLabel } from "./lib/geo";
import { compressPhoto, openPdfDocument } from "./lib/files";
import { AuthSplash, AuthBackdrop, AuthVehicleStrip } from "./components/AuthScreens";
import { styles } from "./styles";

// "Mes courses" : couleurs choisies hors de la palette des types de course
// (orange taxi, bleu payante, vert VSL, rouge ambulance) pour ne pas les confondre.
const MY_TAKEN_COLOR = "#22B8CF";  // course prise à un autre chauffeur
const MY_POSTED_COLOR = "#B07CF2"; // course donnée (postée par moi)

// Ce qui a changé entre la course acceptée et la version corrigée par le posteur, formulé
// pour le chauffeur qui l'a prise (bandeau "Course modifiée après acceptation").
const TAKER_WATCHED_FIELDS = [
  ["depart", "Départ"],
  ["arrivee", "Arrivée"],
  ["date", "Date", (v) => (v ? formatRideDate(v) : "")],
  ["heure", "Heure"],
  ["heureRetour", "Heure retour"],
  ["trajet", "Trajet", (v) => (v ? trajetLabel(v) : "")],
  ["type", "Type", (v) => (v ? typeMeta(v).label : "")],
  ["tarif", "Tarif", (v) => (v ? `${v} €` : "")],
  ["tpmr", "TPMR", (v) => (v ? "oui" : "non")],
  ["patient", "Patient"],
  ["patientTel", "Téléphone patient"],
  ["notes", "Notes"],
];
// Ces changements sont enregistrés dans la fiche de la course, lisible par tous : pour le
// patient (données de santé) on note seulement qu'il a changé, sans les valeurs.
const PRIVATE_WATCHED_FIELDS = new Set(["patient", "patientTel"]);
function rideChangesForTaker(before, after) {
  const changes = [];
  for (const [field, label, fmt = (v) => v ?? ""] of TAKER_WATCHED_FIELDS) {
    const from = String(fmt(before[field]) || "");
    const to = String(fmt(after[field]) || "");
    if (from === to) continue;
    if (PRIVATE_WATCHED_FIELDS.has(field)) changes.push({ field, label, from: "", to: to ? "modifié" : "retiré" });
    else changes.push({ field, label, from, to });
  }
  if ((before.photo || null) !== (after.photo || null)) changes.push({ field: "photo", label: "Photo du bon", from: "", to: after.photo ? "modifiée" : "retirée" });
  if ((before.document || null) !== (after.document || null)) changes.push({ field: "document", label: "PDF du bon", from: "", to: after.document ? "modifié" : "retiré" });
  return changes;
}

// --- Messagerie : petites aides d'affichage ---
const CHAT_QUICK_REPLIES = ["J'arrive", "Je suis sur place", "Bien reçu 👍", "Petit retard, j'arrive", "Je te rappelle"];
// Deux messages du même chauffeur à moins de 5 min d'écart forment un seul bloc.
const CHAT_GROUP_GAP_MS = 5 * 60 * 1000;
function chatInitials(name) {
  const parts = String(name || "?").trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || "?") + (parts.length > 1 ? parts[parts.length - 1][0] : "")).toUpperCase();
}
function chatTime(ts) {
  return ts ? new Date(ts).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" }) : "";
}
function chatDayLabel(ts) {
  const d = new Date(ts);
  const today = new Date();
  const yesterday = new Date(); yesterday.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Aujourd'hui";
  if (d.toDateString() === yesterday.toDateString()) return "Hier";
  return d.toLocaleDateString("fr-FR", { weekday: "long", day: "numeric", month: "long" });
}
// Heure pour la liste des conversations : l'heure si c'est aujourd'hui, sinon la date courte.
function chatListTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  if (d.toDateString() === new Date().toDateString()) return chatTime(ts);
  const label = chatDayLabel(ts);
  return label === "Hier" ? "Hier" : d.toLocaleDateString("fr-FR", { day: "2-digit", month: "2-digit" });
}

// Champ mot de passe avec un œil pour l'afficher ou le masquer. Les navigateurs de téléphone
// n'en proposent pas (seul Edge sur PC en ajoute un, masqué dans index.css pour éviter le doublon).
function PasswordInput({ style, ...props }) {
  const [visible, setVisible] = useState(false);
  return (
    <div style={{ position: "relative", width: style?.width }}>
      <input
        {...props}
        type={visible ? "text" : "password"}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        style={{ ...style, width: "100%", boxSizing: "border-box", paddingRight: 46 }}
      />
      <button
        type="button"
        onClick={() => setVisible((v) => !v)}
        aria-label={visible ? "Masquer le mot de passe" : "Afficher le mot de passe"}
        style={{
          position: "absolute", top: 0, right: 0, bottom: style?.marginBottom || 0, width: 44,
          display: "flex", alignItems: "center", justifyContent: "center",
          background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)",
        }}
      >
        {visible ? <EyeOff size={18} /> : <Eye size={18} />}
      </button>
    </div>
  );
}

// Onglet de la barre du bas (mobile) : icône dans une pastille, colorée quand l'onglet est actif.
function BottomNavItem({ icon: Icon, label, active, badge, onClick }) {
  return (
    <button onClick={onClick} className="rp-nav-item" style={styles.bottomNavBtn} aria-current={active ? "page" : undefined}>
      <span style={{ ...styles.bottomNavIcon, ...(active ? styles.bottomNavIconActive : null) }}>
        <Icon size={21} strokeWidth={active ? 2.4 : 2} />
        {badge > 0 && <span style={styles.navBadge}>{badge > 9 ? "9+" : badge}</span>}
      </span>
      <span style={{ ...styles.bottomNavLabel, color: active ? "var(--accent-text)" : "var(--text-muted)", fontWeight: active ? 800 : 600 }}>
        {label}
      </span>
    </button>
  );
}

export default function App() {
  const [user, setUser] = useState(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [authMode, setAuthMode] = useState("login");
  const [authEmail, setAuthEmail] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [authDisplayName, setAuthDisplayName] = useState("");
  const [authLicense, setAuthLicense] = useState("");
  const [authCommune, setAuthCommune] = useState("");
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [resetSent, setResetSent] = useState(false);
  // Renvoi du mail de confirmation : message de succès distinct de authError (affiché
  // en rouge) et délai d'attente, car Firebase refuse un renvoi trop rapproché.
  const [verifyNotice, setVerifyNotice] = useState("");
  const [resendCooldown, setResendCooldown] = useState(0);
  useEffect(() => {
    if (resendCooldown <= 0) return;
    const t = setTimeout(() => setResendCooldown((s) => s - 1), 1000);
    return () => clearTimeout(t);
  }, [resendCooldown]);
  // Écran « confirme ton email » : le clic sur le lien du mail est détecté tout seul (toutes
  // les 4 s tant que l'écran est affiché, et dès le retour dans l'appli après être passé par
  // la boîte mail), plus besoin d'appuyer sur « J'ai confirmé, actualiser ».
  useEffect(() => {
    if (!user || user.emailVerified) return undefined;
    let stopped = false;
    const check = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      try {
        const refreshed = await reloadUser();
        // reload() modifie l'objet utilisateur en place : setVerifyNotice force le nouveau rendu.
        if (!stopped && refreshed?.emailVerified) {
          setUser(refreshed);
          setVerifyNotice("Email confirmé ✓");
        }
      } catch (e) {
        // Réseau coupé, etc. : on réessaiera au prochain passage.
      }
    };
    const id = setInterval(check, 4000);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("focus", check);
    return () => {
      stopped = true;
      clearInterval(id);
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("focus", check);
    };
  }, [user]);
  const [splashSeen, setSplashSeen] = useState(() => {
    try { return sessionStorage.getItem("rp_splash_seen") === "1"; } catch { return false; }
  });
  const dismissSplash = () => {
    try { sessionStorage.setItem("rp_splash_seen", "1"); } catch {}
    setSplashSeen(true);
  };
  const driverName = user?.displayName || "";
  const [rides, setRides] = useState([]);
  // Courses mises à la corbeille (deleted: true) : masquées partout, visibles par l'admin seul.
  const [deletedRides, setDeletedRides] = useState([]);
  // Formulaire : chauffeurs à qui envoyer directement la course ([] = publication à tous).
  const [sendToDrivers, setSendToDrivers] = useState([]);
  // Course à renvoyer : id de la course dont le posteur choisit d'autres destinataires.
  const [reassignRideId, setReassignRideId] = useState(null);
  const [reassignSel, setReassignSel] = useState([]);
  // Fenêtre de choix des chauffeurs : { sel, onDone, allLabel } pendant qu'elle est ouverte.
  const [driverPicker, setDriverPicker] = useState(null);
  const [driverSearch, setDriverSearch] = useState("");
  // Mes groupes de chauffeurs ([{ id, name, members }]) et nom du groupe en cours de création.
  const [myGroups, setMyGroups] = useState([]);
  const [groupNameDraft, setGroupNameDraft] = useState(null);
  // Écran « Mes groupes » : groupe en cours de création / modification ({ id|null, name, members }).
  const [groupEdit, setGroupEdit] = useState(null);
  const [groupSearch, setGroupSearch] = useState("");
  const [myRides, setMyRides] = useState([]); // historique complet du chauffeur (listenMyRides)
  const [positions, setPositions] = useState({}); // autres chauffeurs, seulement quand utile (needPositions)
  const [myPosition, setMyPosition] = useState(null); // ma dernière position partagée (GPS local)
  const [profiles, setProfiles] = useState({});
  const [phoneInput, setPhoneInput] = useState("");
  const [chatRideId, setChatRideId] = useState(null);
  const [allMyMessages, setAllMyMessages] = useState([]);
  const [showMessagesPanel, setShowMessagesPanel] = useState(false);
  const [lastReadByRide, setLastReadByRide] = useState(() => {
    try {
      return JSON.parse(localStorage.getItem("rp-last-read") || "{}");
    } catch (e) {
      return {};
    }
  });
  const [chatMessages, setChatMessages] = useState([]);
  const [chatInput, setChatInput] = useState("");
  const chatScrollRef = useRef(null);
  const chatInputRef = useRef(null);
  const [showAccountPanel, setShowAccountPanel] = useState(false);
  const [showMyCoursesPanel, setShowMyCoursesPanel] = useState(false);
  // Thème : "auto" (suit le téléphone), "light" ou "dark". main.jsx l'applique déjà au
  // démarrage ; ici on le garde à jour quand le chauffeur le change dans Réglages.
  const [theme, setTheme] = useState(() => {
    try {
      return localStorage.getItem("rp-theme") || "auto";
    } catch (e) {
      return "auto";
    }
  });
  useEffect(() => {
    if (theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem("rp-theme", theme);
    } catch (e) {
      // ignore
    }
  }, [theme]);

  const [myCoursesView, setMyCoursesView] = useState("liste"); // "liste" | "calendrier"
  const [calPeriod, setCalPeriod] = useState("jour"); // "jour" | "semaine" | "mois"
  const [calAnchor, setCalAnchor] = useState(() => todayKey(0));
  const [calSelectedDay, setCalSelectedDay] = useState(() => todayKey(0));

  const markRideRead = (rideId) => {
    setLastReadByRide((prev) => {
      const next = { ...prev, [rideId]: Date.now() };
      localStorage.setItem("rp-last-read", JSON.stringify(next));
      return next;
    });
  };

  useEffect(() => {
    if (showAccountPanel && profiles[driverName]) {
      const p = profiles[driverName];
      setCommuneInput(p.commune || "");
      setLicenseInput(p.licenseNumber || "");
      setCompanyInput({
        companyName: p.companyName || "",
        siret: p.siret || "",
        companyAddress: p.companyAddress || "",
      });
    }
  }, [showAccountPanel, driverName, profiles]);

  useEffect(() => {
    if (!chatRideId) return;
    const unsub = listenMessages(chatRideId, setChatMessages);
    markRideRead(chatRideId);
    return () => unsub();
  }, [chatRideId]);

  // Continue à marquer comme lu tant que la conversation reste ouverte à l'écran.
  useEffect(() => {
    if (chatRideId && chatMessages.length > 0) markRideRead(chatRideId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chatMessages, chatRideId]);

  // On fait défiler la zone des messages elle-même (et pas la page) : scrollIntoView
  // décalait toute la fenêtre sur mobile et faisait déborder la discussion en bas.
  useEffect(() => {
    const el = chatScrollRef.current;
    if (chatRideId && el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [chatMessages, chatRideId]);

  // Hauteur réellement visible (sans le clavier) : la discussion s'y cale pour que la
  // zone de saisie reste toujours au-dessus du clavier et de la barre de navigation.
  const [chatViewport, setChatViewport] = useState(null);
  useEffect(() => {
    const vv = window.visualViewport;
    if (!chatRideId || !vv) return;
    const update = () => setChatViewport({ height: vv.height, top: vv.offsetTop });
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
      setChatViewport(null);
    };
  }, [chatRideId]);

  // Clavier ouvert (un champ texte a le focus) : on cache la barre du bas. Sur Android (appli
  // installée, WebView), l'écran se redimensionne au-dessus du clavier et une barre fixe en bas
  // remonterait avec lui, mangeant la moitié de la place restante pour la saisie.
  const [typingFocus, setTypingFocus] = useState(false);
  useEffect(() => {
    const NO_KEYBOARD_INPUTS = new Set(["checkbox", "radio", "button", "submit", "reset", "range", "file", "color", "image"]);
    const opensKeyboard = (el) =>
      !!el && (el.tagName === "TEXTAREA" || el.isContentEditable || (el.tagName === "INPUT" && !NO_KEYBOARD_INPUTS.has(el.type)));
    // Sur PC (souris, pas de clavier virtuel), la barre reste affichée en permanence.
    if (!window.matchMedia?.("(pointer: coarse)").matches) return;
    const onFocusIn = (e) => { if (opensKeyboard(e.target)) setTypingFocus(true); };
    // Le focus peut passer directement d'un champ à l'autre : on regarde où il a atterri.
    const onFocusOut = () => setTimeout(() => setTypingFocus(opensKeyboard(document.activeElement)), 0);
    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", onFocusOut);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", onFocusOut);
    };
  }, []);

  // Sections de la barre du bas : Courses, Messages et Compte s'ouvrent au-dessus de l'accueil
  // mais s'arrêtent au-dessus de la barre, qui reste visible pour passer de l'une à l'autre.
  const openTab = (tab) => {
    setShowMyCoursesPanel(tab === "courses");
    setShowMessagesPanel(tab === "messages");
    setShowAccountPanel(tab === "compte");
    if (tab !== "compte") { setAccountSubPanel(null); setGroupEdit(null); }
    if (tab === "accueil") setFilter("dispo");
  };
  const tabPanelOpen = showMyCoursesPanel || showMessagesPanel || showAccountPanel;
  const tabPanelStyle = {
    ...styles.wizardOverlay,
    // Sous la barre (zIndex 90) et le bouton + (91) ; les fenêtres ouvertes depuis ces sections
    // (modales à 100 et plus) passent toujours par-dessus.
    zIndex: 89,
    bottom: typingFocus ? 0 : "calc(66px + env(safe-area-inset-bottom, 0px))",
  };

  // La zone de saisie grandit avec le texte (jusqu'à ~5 lignes).
  useEffect(() => {
    const el = chatInputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [chatInput, chatRideId]);

  const handleSendMessage = async (preset) => {
    const text = (typeof preset === "string" ? preset : chatInput).trim();
    if (!text || !chatRideId) return;
    if (typeof preset !== "string") setChatInput("");
    try {
      await sendMessage(chatRideId, driverName, text);
    } catch (e) {
      if (typeof preset !== "string") setChatInput(text);
      setError("Échec de l'envoi du message.");
    }
  };
  const [myPosStatus, setMyPosStatus] = useState("idle");
  const [filter, setFilter] = useState("dispo");
  useEffect(() => {
    filterRef.current = filter;
    if (filter === "dispo") setNewRidesBadge(0);
  }, [filter]);
  const [dateFilter, setDateFilter] = useState("");
  const [radiusFilter, setRadiusFilter] = useState(() => localStorage.getItem("radius-filter") || "50");

  const updateRadiusFilter = (value) => {
    setRadiusFilter(value);
    localStorage.setItem("radius-filter", value);
  };
  const [initialDraft] = useState(loadRideDraft);
  const [showForm, setShowForm] = useState(() => !!initialDraft);
  const [formStep, setFormStep] = useState(() => initialDraft?.formStep || 1);
  const [pickupMode, setPickupMode] = useState(() => initialDraft?.pickupMode ?? null); // null | "now" | "time" | "datetime"
  const [form, setForm] = useState(() => (initialDraft ? { ...emptyForm, ...initialDraft.form } : emptyForm));
  const [error, setError] = useState("");
  const [, setTick] = useState(0);
  const [selectedRide, setSelectedRide] = useState(null);
  const [accountSubPanel, setAccountSubPanel] = useState(null); // null | "profile" | "settings" | "company" | "dashboard" | "support"
  const [newEmailInput, setNewEmailInput] = useState("");
  const [emailChangeStatus, setEmailChangeStatus] = useState(null); // null | { ok, text }
  const [communeInput, setCommuneInput] = useState("");
  const [licenseInput, setLicenseInput] = useState("");
  const [licenseChangeStatus, setLicenseChangeStatus] = useState(null); // null | { ok, text }
  const [companyInput, setCompanyInput] = useState({ companyName: "", siret: "", companyAddress: "" });
  const [showAdminPanel, setShowAdminPanel] = useState(false);
  const [emailRepairStatus, setEmailRepairStatus] = useState(null); // null | "loading" | { updated, checked } | { error }
  // Résultat de la synchro avec Firebase Auth : null tant qu'elle n'a pas répondu
  // (on affiche alors tout ce qu'on connaît), sinon les chauffeurs qui existent encore.
  const [authSync, setAuthSync] = useState(null); // null | "loading" | { removed, activeNames } | { error }
  useEffect(() => {
    if (!showAdminPanel || user?.email !== ADMIN_EMAIL) return;
    setAuthSync("loading");
    syncDriversWithAuth()
      .then(setAuthSync)
      .catch((e) => setAuthSync({ error: e.message || "Échec" }));
  }, [showAdminPanel, user]);
  const [showFiltersPanel, setShowFiltersPanel] = useState(false);
  const [showNotifPanel, setShowNotifPanel] = useState(false);
  const [newRidesBadge, setNewRidesBadge] = useState(0);
  const filterRef = useRef("dispo");
  const [banTarget, setBanTarget] = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [deleteStatus, setDeleteStatus] = useState(null); // null | "loading" | { error }
  // Suppression de son propre compte par le chauffeur (Compte → "Supprimer mon compte").
  const [showDeleteMyAccount, setShowDeleteMyAccount] = useState(false);
  const [deleteMyPassword, setDeleteMyPassword] = useState("");
  const [deleteMyStatus, setDeleteMyStatus] = useState(null); // null | "loading" | { error }
  const [banReason, setBanReason] = useState("");
  const [bannedNotice, setBannedNotice] = useState(false);
  const isAdmin = user?.email === ADMIN_EMAIL;
  const [pulling, setPulling] = useState(false);
  const pullStartY = useRef(null);

  useEffect(() => {
    const PULL_THRESHOLD = 70;

    // Le "tirer pour rafraîchir" ne vaut que pour la page principale : si le doigt part
    // d'une fenêtre ouverte (modale, chat, fiche course, formulaire… tous en position
    // fixe) ou d'une zone qui défile elle-même, un glissement vers le bas ne doit pas
    // recharger l'appli — sinon on perd l'écran en cours et on revient à l'accueil.
    const startsInOverlayOrScroller = (target) => {
      for (let el = target; el && el !== document.body; el = el.parentElement) {
        const cs = window.getComputedStyle(el);
        if (cs.position === "fixed") return true;
        if ((cs.overflowY === "auto" || cs.overflowY === "scroll") && el.scrollHeight > el.clientHeight) return true;
      }
      return false;
    };

    const onTouchStart = (e) => {
      if (window.scrollY <= 0 && !startsInOverlayOrScroller(e.target)) {
        pullStartY.current = e.touches[0].clientY;
      } else {
        pullStartY.current = null;
      }
    };
    const onTouchMove = (e) => {
      if (pullStartY.current == null) return;
      const delta = e.touches[0].clientY - pullStartY.current;
      setPulling(delta > PULL_THRESHOLD);
    };
    const onTouchEnd = () => {
      if (pulling) {
        window.location.reload();
      }
      pullStartY.current = null;
      setPulling(false);
    };

    window.addEventListener("touchstart", onTouchStart, { passive: true });
    window.addEventListener("touchmove", onTouchMove, { passive: true });
    window.addEventListener("touchend", onTouchEnd, { passive: true });
    return () => {
      window.removeEventListener("touchstart", onTouchStart);
      window.removeEventListener("touchmove", onTouchMove);
      window.removeEventListener("touchend", onTouchEnd);
    };
  }, [pulling]);
  const [notifPermission, setNotifPermission] = useState(
    typeof Notification !== "undefined" ? Notification.permission : "unsupported"
  );

  useEffect(() => {
    if (driverName && notifPermission === "granted") {
      registerFcmToken(driverName);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driverName]);

  useEffect(() => {
    if (!user?.emailVerified || !driverName) {
      setMyGroups([]);
      return undefined;
    }
    return listenMyGroups(driverName, setMyGroups);
  }, [user, driverName]);

  // Recrée la fiche des anciens comptes qui n'en ont pas (voir ensureOwnProfile).
  useEffect(() => {
    if (user?.emailVerified && driverName) ensureOwnProfile(user).catch(() => {});
  }, [user, driverName]);

  // Le service worker n'affiche les push que si l'appli est en arrière-plan — quand
  // l'onglet est ouvert au premier plan (cas typique pendant qu'un chauffeur regarde
  // sa course se faire prendre), Firebase livre le message silencieusement au JS de la
  // page. Ce listener rattrape ce cas en affichant quand même la notification.
  useEffect(() => {
    if (!driverName) return;
    return listenForegroundMessages((payload) => {
      if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
      const n = payload.notification || {};
      const d = payload.data || {};
      navigator.serviceWorker?.getRegistration().then((reg) => {
        if (!reg) return;
        reg.showNotification(n.title || "RoulePartner", {
          body: n.body || "",
          icon: "/icon-192.png",
          badge: "/icon-192.png",
          tag: d.rideId || "roulepartner",
          renotify: true,
          data: d,
        });
      });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driverName]);

  const handleEmailChange = async () => {
    if (!newEmailInput.trim()) return;
    setEmailChangeStatus(null);
    try {
      await requestEmailChange(newEmailInput.trim());
      setEmailChangeStatus({ ok: true, text: "Email de confirmation envoyé à " + newEmailInput.trim() + " — clique sur le lien reçu pour valider le changement." });
      setNewEmailInput("");
    } catch (e) {
      setEmailChangeStatus({
        ok: false,
        text: e.code === "auth/requires-recent-login"
          ? "Pour ta sécurité, reconnecte-toi (déconnexion puis reconnexion) avant de changer d'email."
          : "Échec de l'envoi — vérifie l'adresse et réessaie.",
      });
    }
  };

  const handleLicenseChange = async () => {
    if (!licenseInput.trim()) return;
    setLicenseChangeStatus(null);
    try {
      await changeDriverLicense(driverName, profiles[driverName]?.licenseNumber || "", licenseInput.trim(), communeInput.trim());
      setLicenseChangeStatus({ ok: true, text: "Numéro de licence mis à jour." });
    } catch (e) {
      setLicenseChangeStatus({
        ok: false,
        text: e.message === "license_taken"
          ? "Ce numéro de licence est déjà associé à un autre compte."
          : "Échec de la mise à jour.",
      });
    }
  };

  const requestNotifPermission = async () => {
    if (typeof Notification === "undefined") return;
    const perm = await Notification.requestPermission();
    setNotifPermission(perm);
    if (perm === "granted" && driverName) {
      registerFcmToken(driverName);
    }
  };

  const [driverDept, setDriverDept] = useState(() => {
    return localStorage.getItem("taxi-department") || DEFAULT_DEPARTMENT;
  });
  const kmRate = DEPARTMENT_KM_RATES.find(([code]) => code === driverDept)?.[2] || DEFAULT_KM_RATE;

  const updateDriverDept = (code) => {
    setDriverDept(code);
    localStorage.setItem("taxi-department", code);
  };
  const [departSuggestions, setDepartSuggestions] = useState([]);
  const [arriveeSuggestions, setArriveeSuggestions] = useState([]);
  const [searchingAddress, setSearchingAddress] = useState(false);
  const [activeField, setActiveField] = useState(null);
  const [recentAddresses, setRecentAddresses] = useState(loadRecentAddresses);
  const [suggestionActiveIndex, setSuggestionActiveIndex] = useState(-1);
  const debounceRef = useRef(null);
  const debounceRefArrivee = useRef(null);
  const photoInputRef = useRef(null);
  const photoLibraryInputRef = useRef(null); // sans "capture" : ouvre la photothèque au lieu de l'appareil photo
  const documentInputRef = useRef(null);
  const mapContainerRef = useRef(null);
  const mapInstanceRef = useRef(null);
  const mapMarkersRef = useRef({});
  const mapMarkerStatusRef = useRef({}); // name -> "busy"/"free" déjà affiché, pour éviter de recréer l'icône inutilement
  const [editingId, setEditingId] = useState(null);
  // Course telle qu'elle était à l'ouverture de "Modifier" : sert à repérer ce qui a changé
  // quand le posteur corrige une course déjà acceptée, pour prévenir le chauffeur.
  const editOriginalRideRef = useRef(null);
  const editOriginalAttachRef = useRef(null); // sa photo / son PDF du bon (rangés à part dans la base)
  // Bandeaux "course modifiée" déjà vus par ce chauffeur : { [rideId]: modifiedAfterAccept.at }.
  const [seenModifs, setSeenModifs] = useState(() => {
    try { return JSON.parse(localStorage.getItem("rp-seen-modifs") || "{}"); } catch { return {}; }
  });
  const markModifSeen = (r) => {
    const next = { ...seenModifs, [r.id]: r.modifiedAfterAccept?.at };
    setSeenModifs(next);
    try { localStorage.setItem("rp-seen-modifs", JSON.stringify(next)); } catch {}
  };
  // Bandeau pour le chauffeur qui a pris (ou demandé) une course corrigée ensuite par le posteur.
  const renderModifBanner = (r, { compact = false } = {}) => {
    const modif = r.modifiedAfterAccept;
    if (!modif?.changes?.length || r.postedBy === driverName) return null;
    if (r.takenBy !== driverName && r.pendingBy !== driverName) return null;
    if (modif.forDriver !== driverName || seenModifs[r.id] === modif.at) return null;
    if (compact) {
      return (
        <div style={styles.modifBanner}>
          ⚠️ Course modifiée par {r.postedBy} : ouvre-la pour voir ce qui a changé
        </div>
      );
    }
    return (
      <div style={styles.modifBanner}>
        <div style={{ marginBottom: 6 }}>⚠️ Course modifiée après acceptation par {r.postedBy}</div>
        {modif.changes.map((c) => (
          <div key={c.field} style={{ fontWeight: 500, fontSize: 13.5, marginTop: 3 }}>
            <strong>{c.label}</strong> : {c.from ? <><s>{c.from}</s> → </> : null}{c.to || "(vide)"}
          </div>
        ))}
        <button type="button" onClick={() => markModifSeen(r)} style={{ ...styles.btnUtilityAction, marginTop: 10 }}>
          <Check size={14} /> J'ai vu
        </button>
      </div>
    );
  };

  // Sauvegarde du brouillon à chaque modification tant que le formulaire de NOUVELLE
  // course est ouvert ; effacé dès qu'il se ferme (publié ou annulé). Les modifications
  // d'une course existante ne sont pas concernées : la course est déjà enregistrée.
  useEffect(() => {
    if (!showForm) {
      clearRideDraft();
      return;
    }
    if (editingId) return;
    saveRideDraft({ form, formStep, pickupMode, savedAt: Date.now() });
  }, [showForm, editingId, form, formStep, pickupMode]);

  // Pendant la saisie, le geste "tirer vers le bas" ne doit pas recharger la page.
  useEffect(() => {
    if (!showForm) return;
    const html = document.documentElement;
    const prev = [html.style.overscrollBehaviorY, document.body.style.overscrollBehaviorY];
    html.style.overscrollBehaviorY = "contain";
    document.body.style.overscrollBehaviorY = "contain";
    return () => {
      html.style.overscrollBehaviorY = prev[0];
      document.body.style.overscrollBehaviorY = prev[1];
    };
  }, [showForm]);
  // Valeurs "tarif-sensibles" de la course telle qu'elle existait avant l'ouverture de la
  // modification (adresses, trajet, majorations). Le formulaire d'édition se remplit avec ces
  // mêmes valeurs, ce qui ne doit PAS déclencher de recalcul (sinon on écraserait un tarif déjà
  // facturé rien qu'en ouvrant la course) — mais dès que le chauffeur modifie l'une d'elles
  // (typiquement l'adresse de départ ou d'arrivée), la comparaison ci-dessous ne correspond
  // plus et le recalcul doit reprendre normalement.
  const editOriginalTarifInputs = useRef(null);
  // Le pied de page du parcours réutilise la même position pour "Continuer" (étapes 1-3) et
  // "Publier" (étape 4) : un appui un peu long ou un double-tap machinal du chauffeur peut
  // donc retomber sur "Publier" pile au moment où l'étape 4 apparaît, avant qu'il ait eu le
  // temps de voir/relire quoi que ce soit. On ignore une soumission trop rapide après ce
  // passage à l'étape 4 pour laisser le temps de lire l'écran avant de pouvoir publier.
  const step3EnteredAtRef = useRef(0);
  const wizBodyRef = useRef(null);
  const knownRideIds = useRef(new Map()); // id -> dernier statut connu
  // Courses toutes neuves dont le serveur n'a pas encore écrit la liste des prioritaires.
  const awaitingPriorityRef = useRef(new Map()); // id -> course
  const [priorityAlert, setPriorityAlert] = useState(null); // { ride, shared }
  // Nouvelle course d'un collègue, une fois connue la liste des prioritaires du serveur :
  // alerte plein écran si j'en fais partie (où que je sois dans l'appli, la course
  // s'affiche par-dessus), sinon simple notification.
  const announceNewRide = (r) => {
    const prio = r.priorityDrivers || [];
    if (prio.includes(driverName)) {
      notifyPriorityRide(r, prio.length > 1);
      vibrate("priority");
      setPriorityAlert({ ride: r, shared: prio.length > 1 });
    } else {
      notifyNewRide(r);
      vibrate(r.urgent ? "urgent" : "normal");
    }
  };
  const [claimAlert, setClaimAlert] = useState(null); // { ride } — un chauffeur veut prendre une course que j'ai postée
  const [releaseAlert, setReleaseAlert] = useState(null); // { ride, takenByName } — un chauffeur a relâché une course que j'ai postée
  const knownMessageIds = useRef(new Set());
  const firstMessagesLoad = useRef(true);
  const knownProfileNames = useRef(new Set());
  const firstProfilesLoad = useRef(true);
  const firstLoad = useRef(true);

  // Zone privilégiée pour les résultats (Alsace : Strasbourg, Haguenau, Colmar, Mulhouse…)
  // — la recherche reste possible partout en France, mais les résultats de cette zone
  // remontent en priorité, ce qui accélère et fiabilise la recherche au quotidien.
  const ALSACE_VIEWBOX = "6.8,49.1,8.3,47.4"; // gauche,haut,droite,bas

  const searchAddress = (query, setSuggestions, ref = debounceRef) => {
    clearTimeout(ref.current);
    if (query.trim().length < 3) {
      setSuggestions([]);
      return;
    }
    // Si le chauffeur est "en service" (position connue), on cherche en priorité
    // autour de lui plutôt qu'autour d'une zone fixe — plus pertinent au quotidien.
    const here = myPosition;
    const viewbox = here
      ? `${here.lng - 0.6},${here.lat + 0.6},${here.lng + 0.6},${here.lat - 0.6}`
      : ALSACE_VIEWBOX;
    ref.current = setTimeout(async () => {
      setSearchingAddress(true);
      try {
        // Deux sources combinées : la Base Adresse Nationale (service public français)
        // tolère bien mieux les fautes de frappe sur les adresses de rue, tandis que
        // Nominatim/OSM connaît les lieux nommés (hôpitaux, cliniques, pharmacies...)
        // que la BAN ignore. On les interroge en parallèle et on fusionne le résultat.
        // namedetails=1 fait remonter le nom des lieux en plus de l'adresse brute ;
        // dedupe=1 évite les doublons du même lieu côté Nominatim.
        const [banResults, nominatimResults] = await Promise.all([
          fetchBanSuggestions(query, here).catch(() => []),
          fetch(
            `https://nominatim.openstreetmap.org/search?format=json&addressdetails=1&namedetails=1&dedupe=1&countrycodes=fr&limit=8&viewbox=${viewbox}&bounded=0&q=${encodeURIComponent(query)}`
          )
            .then((res) => res.json())
            .catch(() => []),
        ]);
        setSuggestions(rankAddressResults(interleaveResults(banResults, nominatimResults), here));
      } catch (e) {
        setSuggestions([]);
      } finally {
        setSearchingAddress(false);
      }
    }, 200);
  };

  // Source de suggestions active pour un champ : champ vide → favoris et adresses habituelles ;
  // dès la 1re lettre → raccourcis locaux instantanés (adresses déjà utilisées + hôpitaux/cliniques
  // du catalogue), puis, à partir de 3 lettres, les résultats en ligne à la suite.
  const suggestionListFor = (field) => {
    const value = field === "depart" ? form.depart : form.arrivee;
    if (!value.trim()) return recentAddresses.slice(0, RECENT_ADDRESSES_SHOWN);
    const local = localAddressMatches(value, recentAddresses, myPosition);
    if (value.trim().length < 3) return local;
    return [...local, ...dropDuplicateResults(field === "depart" ? departSuggestions : arriveeSuggestions, local)];
  };

  const toggleSuggestionPinned = (item) => setRecentAddresses(toggleAddressPinned(item));

  const pickAddressSuggestion = (field, item) => {
    // Adresse récente ou raccourci du catalogue : déjà prête à l'emploi, sinon résultat brut du service.
    const ready = item.recent || item.local;
    const address = ready ? item.address : shortAddress(item);
    const lat = ready ? item.lat : parseFloat(item.lat);
    const lng = ready ? item.lng : parseFloat(item.lon);
    // Commune/département déjà connus pour un choix récent, sinon extraits du résultat de
    // recherche — servent à détecter automatiquement le forfait "grande ville" (taxi conventionné).
    const { city, dept } = ready ? { city: item.city || "", dept: item.dept || "" } : addressCityDept(item);
    // Nouvelle adresse : les km saisis à la main pour l'ancien trajet ne valent plus.
    if (field === "depart") {
      setForm({ ...form, depart: address, departLat: lat, departLng: lng, departCity: city, departDept: dept, kmManuel: "" });
      setDepartSuggestions([]);
    } else {
      setForm({ ...form, arrivee: address, arriveeLat: lat, arriveeLng: lng, arriveeCity: city, arriveeDept: dept, kmManuel: "" });
      setArriveeSuggestions([]);
    }
    setActiveField(null);
    setSuggestionActiveIndex(-1);
    setRecentAddresses(saveRecentAddress({ address, lat, lng, city, dept }));
  };

  // Navigation clavier (↑/↓/Entrée/Échap) dans la liste de suggestions, pour choisir
  // une adresse sans quitter le clavier — plus rapide que de viser au doigt sur mobile.
  const handleAddressKeyDown = (field, e) => {
    if (activeField !== field) return;
    const list = suggestionListFor(field);
    if (list.length === 0) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSuggestionActiveIndex((i) => Math.min(i + 1, list.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSuggestionActiveIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && suggestionActiveIndex >= 0) {
      e.preventDefault();
      pickAddressSuggestion(field, list[suggestionActiveIndex]);
    } else if (e.key === "Escape") {
      setActiveField(null);
    }
  };

  // Distance utilisée pour le tarif, juste au-dessus du montant : discrète quand elle vient du
  // calcul routier, alerte orange avec saisie des km quand elle n'est qu'approximative (aucun
  // service n'a répondu → vol d'oiseau, plus court que la route) ou qu'elle manque (adresse
  // tapée sans choisir de suggestion). Les km saisis priment sur tout calcul.
  const renderDistanceCheck = () => {
    if (calculatingTarif && !form.kmManuel) return null;
    const approx = form.calcDistanceKm != null && !form.calcIsRoadDistance && !form.calcKmManual;
    const missing = form.calcDistanceKm == null && !form.kmManuel && (form.departLat == null || form.arriveeLat == null) && form.depart && form.arrivee;
    const manual = !!form.kmManuel || form.calcKmManual;
    const kmInput = (
      <input
        aria-label="Distance en km"
        inputMode="decimal"
        placeholder="km"
        value={form.kmManuel || ""}
        onChange={(e) => setForm({ ...form, kmManuel: e.target.value.replace(/[^0-9.,]/g, "") })}
        style={{ ...styles.input, width: 90, textAlign: "center", fontWeight: 800, padding: "8px 10px" }}
      />
    );
    if (approx || missing || manual) {
      const warn = approx || missing;
      return (
        <div style={{ marginTop: 12, padding: "12px 14px", borderRadius: 12, border: `1.5px solid ${warn ? "#FFB43A" : "var(--border-subtle)"}`, background: warn ? "rgba(255,180,58,0.12)" : "transparent" }}>
          <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)", marginBottom: 8 }}>
            {manual ? "Distance saisie à la main"
              : approx ? `⚠️ Distance approximative : ${form.calcDistanceKm} km à vol d'oiseau`
              : "⚠️ Distance inconnue : adresse choisie hors de la liste"}
          </div>
          {warn && (
            <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginBottom: 8 }}>
              {approx ? "Le calcul de l'itinéraire n'a pas répondu, la route est plus longue : vérifie les km, le tarif se recalcule."
                : "Choisis l'adresse dans la liste, ou saisis les km du trajet pour calculer le tarif."}
            </div>
          )}
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {kmInput}
            <span style={{ fontSize: 13, color: "var(--text-muted)" }}>km {form.trajet === "allerRetour" ? "(aller simple)" : ""}</span>
            {manual && (
              <button type="button" onClick={() => setForm({ ...form, kmManuel: "", calcKmManual: false })}
                style={{ marginLeft: "auto", background: "none", border: "none", color: "var(--accent-text)", fontWeight: 700, fontSize: 13, cursor: "pointer" }}>
                Recalculer
              </button>
            )}
          </div>
        </div>
      );
    }
    if (form.calcDistanceKm == null) return null;
    return (
      <div style={{ textAlign: "center", marginTop: 10, fontSize: 12.5, color: "var(--text-muted)" }}>
        {form.calcDistanceKm} km par la route ·{" "}
        <button type="button" onClick={() => setForm({ ...form, kmManuel: String(form.calcDistanceKm).replace(".", ",") })}
          style={{ background: "none", border: "none", padding: 0, color: "var(--accent-text)", fontWeight: 700, fontSize: 12.5, cursor: "pointer" }}>
          corriger les km
        </button>
      </div>
    );
  };

  // Liste de suggestions sous un champ d'adresse (départ/arrivée) : raccourcis locaux en tête
  // (étoile pour épingler en favori), résultats en ligne ensuite. Les raccourcis restent affichés
  // pendant la recherche en ligne — "Recherche…" n'apparaît qu'en bas de liste.
  const renderAddressSuggestions = (field) => {
    if (activeField !== field) return null;
    const value = field === "depart" ? form.depart : form.arrivee;
    const list = suggestionListFor(field);
    const searching = searchingAddress && value.trim().length >= 3;
    if (list.length === 0 && !searching) return null;
    const here = myPosition;
    const headerStyle = { ...styles.suggestionItem, color: "var(--text-faint)", cursor: "default", minHeight: "auto", padding: "8px 14px", fontSize: 11, textTransform: "uppercase", letterSpacing: 0.5 };
    return (
      <div style={styles.suggestionBox}>
        {!value.trim() && <div style={headerStyle}>Favoris et adresses habituelles</div>}
        {list.map((s, i) => {
          const isLocal = !!(s.recent || s.local);
          const label = isLocal ? s.address : shortAddress(s);
          const dist = s.recent ? null : suggestionDistanceLabel(here, s.local ? { lat: s.lat, lon: s.lng } : s);
          const pinned = s.recent && s.pinned;
          const Icon = pinned ? Star : s.recent ? Clock : s.medical || isMedicalPoi(s) ? Stethoscope : MapPin;
          return (
            <div
              key={s.recent ? `recent-${s.address}` : s.local ? `etab-${s.address}` : s.place_id}
              style={{ ...styles.suggestionItem, background: i === suggestionActiveIndex ? "var(--border-subtle)" : undefined }}
              onMouseDown={(e) => { e.preventDefault(); pickAddressSuggestion(field, s); }}
              onMouseEnter={() => setSuggestionActiveIndex(i)}
            >
              <Icon size={13} style={{ marginRight: 6, flexShrink: 0, color: pinned ? "#FFB43A" : undefined }} fill={pinned ? "#FFB43A" : "none"} />
              <span style={{ flex: 1, minWidth: 0 }}>
                {label}
                {s.detail && <span style={{ display: "block", fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>{s.detail}</span>}
              </span>
              {dist && <span style={{ fontSize: 12, color: "var(--text-muted)", marginLeft: 8, flexShrink: 0 }}>{dist}</span>}
              {isLocal && (
                <button
                  type="button"
                  aria-label={pinned ? "Retirer des favoris" : "Ajouter aux favoris"}
                  title={pinned ? "Retirer des favoris" : "Ajouter aux favoris"}
                  onMouseDown={(e) => { e.preventDefault(); e.stopPropagation(); toggleSuggestionPinned(s); }}
                  style={{ background: "none", border: "none", padding: "6px 0 6px 10px", marginRight: -2, cursor: "pointer", color: pinned ? "#FFB43A" : "var(--text-faint)", display: "flex", flexShrink: 0 }}
                >
                  <Star size={18} fill={pinned ? "#FFB43A" : "none"} />
                </button>
              )}
            </div>
          );
        })}
        {searching && <div style={{ ...styles.suggestionItem, color: "var(--text-faint)", cursor: "default" }}>Recherche…</div>}
      </div>
    );
  };

  useEffect(() => {
    const unsub = watchAuthState((u) => {
      setUser(u);
      setAuthLoading(false);
      // Déconnecté : on jette le brouillon de course (il peut contenir des infos patient)
      // pour qu'un autre chauffeur se connectant sur ce téléphone ne le retrouve pas.
      if (!u) {
        clearRideDraft();
        setShowForm(false);
        setForm(emptyForm);
        setFormStep(1);
        setPickupMode(null);
      }
    });
    return () => unsub();
  }, []);

  // Erreurs Firebase Auth fréquentes, en clair : avant, toute erreur de connexion affichait
  // « mot de passe incorrect », même sans réseau ou quand Firebase bloquait après trop
  // d'essais — le chauffeur croyait s'être trompé et réessayait, ce qui prolongeait le blocage.
  const authErrorMessage = (code, fallback) => ({
    "auth/invalid-credential": "Email ou mot de passe incorrect.",
    "auth/invalid-login-credentials": "Email ou mot de passe incorrect.",
    "auth/wrong-password": "Email ou mot de passe incorrect.",
    "auth/user-not-found": "Email ou mot de passe incorrect.",
    "auth/invalid-email": "Adresse email invalide.",
    "auth/missing-password": "Indique ton mot de passe.",
    "auth/too-many-requests": "Trop de tentatives : par sécurité, la connexion est bloquée quelques minutes. Attends un peu, ou utilise « Mot de passe oublié ? ».",
    "auth/network-request-failed": "Pas de connexion internet (ou bloquée par un VPN / bloqueur de pub). Vérifie ton réseau et réessaie.",
    "auth/user-disabled": "Ce compte a été désactivé. Contacte l'administrateur.",
    "auth/email-already-in-use": "Cet email a déjà un compte — connecte-toi plutôt.",
    "auth/weak-password": "Mot de passe trop faible : au moins 6 caractères.",
    "auth/operation-not-allowed": "Service de connexion momentanément indisponible. Réessaie plus tard.",
  })[code] || `${fallback} (${code || "erreur inconnue"})`;

  const handleSignUp = async (e) => {
    e.preventDefault();
    setAuthError("");
    if (!authDisplayName.trim()) {
      setAuthError("Indique ton nom ou pseudo.");
      return;
    }
    if (!authLicense.trim()) {
      setAuthError("Le numéro de licence est obligatoire.");
      return;
    }
    if (!authCommune.trim()) {
      setAuthError("La commune de rattachement est obligatoire.");
      return;
    }
    if (authPassword.length < 6) {
      setAuthError("Le mot de passe doit faire au moins 6 caractères.");
      return;
    }
    setAuthBusy(true);
    try {
      await signUp(authEmail.trim(), authPassword, authDisplayName.trim(), authLicense.trim(), authCommune.trim());
    } catch (err) {
      setAuthError(
        err.message === "license_taken" ? "Ce numéro de licence est déjà associé à un autre compte." :
        err.message === "name_taken" ? "Ce nom est déjà pris par un autre chauffeur — choisis-en un autre (ajoute une initiale, un chiffre…)." :
        err.message === "profile_failed" ? "Échec de l'inscription : la fiche chauffeur n'a pas pu être créée. Vérifie ta connexion et réessaie." :
        authErrorMessage(err.code, "Échec de l'inscription. Vérifie tes infos et réessaie")
      );
    }
    setAuthBusy(false);
  };

  const handleLogIn = async (e) => {
    e.preventDefault();
    setAuthError("");
    setAuthBusy(true);
    try {
      await logIn(authEmail.trim(), authPassword);
    } catch (err) {
      setAuthError(authErrorMessage(err.code, "Connexion impossible. Réessaie dans un instant"));
    }
    setAuthBusy(false);
  };

  const handleForgotPassword = async () => {
    setAuthError("");
    setResetSent(false);
    if (!authEmail.trim()) {
      setAuthError("Indique ton email pour recevoir le lien de réinitialisation.");
      return;
    }
    setAuthBusy(true);
    try {
      await requestPasswordReset(authEmail.trim());
    } catch (err) {
      // On ne distingue pas "compte inexistant" des autres cas dans le message
      // affiché, pour ne pas révéler si un email est associé à un compte.
      if (err.code === "auth/invalid-email") {
        setAuthError("Adresse email invalide.");
        setAuthBusy(false);
        return;
      }
      if (err.code !== "auth/user-not-found") {
        setAuthError(authErrorMessage(err.code, "Échec de l'envoi. Réessaie plus tard"));
        setAuthBusy(false);
        return;
      }
    }
    setResetSent(true);
    setAuthBusy(false);
  };

  useEffect(() => {
    const unlock = () => unlockAudio();
    window.addEventListener("touchstart", unlock, { once: true });
    window.addEventListener("click", unlock, { once: true });
    return () => {
      window.removeEventListener("touchstart", unlock);
      window.removeEventListener("click", unlock);
    };
  }, []);

  useEffect(() => {
    const unsubRides = listenRides((allRides) => {
      // Course envoyée à des chauffeurs choisis : visible seulement par le posteur, par
      // ceux qui ne l'ont pas refusée tant qu'elle est libre, puis par celui qui l'a prise.
      // Masquage côté appli uniquement : les règles Firestore laissent toujours lire les
      // courses à tout chauffeur vérifié.
      const newRides = allRides.filter((r) => !r.deleted && (
        !isAssignedRide(r) || r.postedBy === driverName || r.takenBy === driverName
        || (r.status === "disponible" && rideAssigneesPending(r).includes(driverName))
      ));
      setDeletedRides(allRides.filter((r) => r.deleted));
      if (!firstLoad.current) {
        newRides.forEach((r) => {
          const prevInfo = knownRideIds.current.get(r.id);
          const prevStatus = prevInfo?.status;
          const isNew = prevInfo === undefined;
          if (isNew && r.status === "disponible" && isAssignedRide(r) && r.postedBy !== driverName) {
            // Course qu'un collègue m'envoie (à moi seul ou à quelques-uns) : popup Accepter / Refuser.
            notifyAssignedRide(r);
            vibrate("priority");
            setPriorityAlert({ ride: r, assigned: true });
            if (filterRef.current !== "dispo") setNewRidesBadge((n) => n + 1);
          } else if (isNew && r.status === "disponible" && r.postedBy !== driverName) {
            playAlertSound(r.urgent);
            // Suis-je prioritaire ? C'est le serveur qui le dit (priorityDrivers, écrit
            // ≈1 s après la publication) : on attend sa liste avant de choisir entre
            // l'alerte plein écran et la simple notification.
            if (Array.isArray(r.priorityDrivers)) announceNewRide(r);
            else {
              awaitingPriorityRef.current.set(r.id, r);
              // Serveur lent (démarrage à froid) : au bout de 15 s, simple notification.
              setTimeout(() => {
                const pending = awaitingPriorityRef.current.get(r.id);
                if (!pending) return;
                awaitingPriorityRef.current.delete(r.id);
                notifyNewRide(pending);
                vibrate(pending.urgent ? "urgent" : "normal");
              }, 15000);
            }
            if (filterRef.current !== "dispo") setNewRidesBadge((n) => n + 1);
          } else if (!isNew && awaitingPriorityRef.current.has(r.id) && Array.isArray(r.priorityDrivers)) {
            awaitingPriorityRef.current.delete(r.id);
            if (r.status === "disponible") announceNewRide(r);
          }
          if (!isNew && prevStatus !== r.status && r.postedBy === driverName) {
            notifyStatusChange(r, r.status);
            if (r.status === "en_attente" && r.pendingBy) {
              // Où que je sois dans l'appli, un popup s'affiche par-dessus pour
              // me dire tout de suite qui veut prendre la course que j'ai postée.
              notifyClaimRequest(r);
              vibrate("claim");
              setClaimAlert({ ride: r });
            }
            if (r.status === "disponible" && prevStatus === "prise" && prevInfo?.takenBy) {
              // Le chauffeur qui l'avait prise l'a relâchée avant de la commencer —
              // même traitement popup que pour une demande de prise.
              notifyRideReleased(r, prevInfo.takenBy);
              setReleaseAlert({ ride: r, takenByName: prevInfo.takenBy });
            }
          }
          // Tous les chauffeurs choisis ont refusé : la course me revient.
          const allRefused = isAssignedRide(r) && rideAssigneesPending(r).length === 0;
          if (!isNew && r.postedBy === driverName && allRefused
            && !prevInfo?.allRefused && prevStatus === "disponible") {
            notifyAssignRefused(r);
            vibrate("claim");
          }
          const modifAt = r.modifiedAfterAccept?.at || null;
          if (!isNew && modifAt && modifAt !== prevInfo?.modifAt && r.postedBy !== driverName
            && r.modifiedAfterAccept.forDriver === driverName) {
            notifyRideModified(r);
            vibrate("claim");
          }
        });
      }
      knownRideIds.current = new Map(newRides.map((r) => [r.id, { status: r.status, takenBy: r.takenBy, modifAt: r.modifiedAfterAccept?.at || null,
        allRefused: isAssignedRide(r) && rideAssigneesPending(r).length === 0 }]));
      firstLoad.current = false;
      setRides(newRides);
    });
    const unsubProfiles = listenProfiles((newProfiles) => {
      if (!firstProfilesLoad.current && isAdmin) {
        Object.keys(newProfiles).forEach((name) => {
          if (!knownProfileNames.current.has(name)) {
            playAlertSound(false);
            if (typeof Notification !== "undefined" && Notification.permission === "granted") {
              try {
                new Notification("🆕 Nouveau chauffeur inscrit", {
                  body: `${name} vient de créer un compte sur RoulePartner.`,
                  icon: "/icon-192.png",
                });
              } catch (e) {
                // ignore
              }
            }
          }
        });
      }
      knownProfileNames.current = new Set(Object.keys(newProfiles));
      firstProfilesLoad.current = false;
      setProfiles(newProfiles);
    });
    return () => {
      unsubRides();
      unsubProfiles();
    };
  }, [driverName]);

  // Positions des autres chauffeurs : écoutées seulement quand l'écran en a besoin (carte,
  // choix des chauffeurs à qui envoyer une course) et, pour l'admin, en permanence (compteur
  // « en ligne » et administration). Hors admin, seulement les chauffeurs en service.
  // L'alerte de priorité, elle, s'appuie sur la liste calculée par le serveur
  // (ride.priorityDrivers) : plus besoin de connaître la position de tout le monde.
  const needPositions = isAdmin || filter === "carte" || !!driverPicker;
  useEffect(() => {
    if (!needPositions) {
      setPositions({});
      return undefined;
    }
    return listenPositions(setPositions, { freshMs: isAdmin ? null : POSITION_FRESH_MS });
  }, [needPositions, isAdmin]);

  // Liste des courses où je suis impliqué (posteur, preneur, ou en attente) —
  // sert à récupérer tous les messages qui me concernent, tous fils confondus.
  const myRideIdsKey = useMemo(() => {
    const ids = rides
      .filter((r) => r.postedBy === driverName || r.takenBy === driverName || r.pendingBy === driverName)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 30)
      .map((r) => r.id);
    return ids.join(",");
  }, [rides, driverName]);

  useEffect(() => {
    if (!driverName) return;
    const ids = myRideIdsKey ? myRideIdsKey.split(",") : [];
    if (ids.length === 0) {
      // Pas encore de course connue (ex: juste après connexion, avant que /rides
      // se charge) — on ne touche pas au suivi "premier chargement" tant qu'on
      // n'a pas de vraies données, sinon les prochains vrais messages seraient
      // à tort traités comme "nouveaux" et renotifiés même s'ils sont déjà lus.
      setAllMyMessages([]);
      return;
    }
    const unsub = listenMessagesForRides(ids, (msgs) => {
      if (!firstMessagesLoad.current) {
        msgs.forEach((m) => {
          if (!knownMessageIds.current.has(m.id) && m.senderName !== driverName) {
            notifyNewMessage(m.senderName, m.text);
          }
        });
      }
      msgs.forEach((m) => knownMessageIds.current.add(m.id));
      firstMessagesLoad.current = false;
      setAllMyMessages(msgs);
    });
    return () => unsub();
  }, [myRideIdsKey, driverName]);

  // Si l'admin bannit ce chauffeur, on le déconnecte immédiatement, même en pleine session.
  useEffect(() => {
    if (driverName && !isAdmin && profiles[driverName]?.banned) {
      setBannedNotice(true);
      logOut();
    }
  }, [profiles, driverName, isAdmin]);

  useEffect(() => {
    const id = setInterval(() => setTick((t) => t + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const ridesRef = useRef(rides);
  useEffect(() => {
    ridesRef.current = rides;
  }, [rides]);

  // Mesure partielle de protection des données : purge automatiquement les courses
  // terminées depuis plus de AUTO_PURGE_DAYS (photo et notes incluses). Ce n'est pas
  // une vraie purge serveur planifiée (ça demanderait un service payant), donc ça ne
  // se déclenche que quand l'admin a l'appli ouverte.
  useEffect(() => {
    // Effacement définitif : seul l'admin y a droit (règles Firestore).
    if (!isAdmin) return;
    const cutoff = Date.now() - AUTO_PURGE_DAYS * 24 * 60 * 60 * 1000;
    ridesRef.current.forEach((r) => {
      if (r.status === "terminee" && r.createdAt < cutoff) {
        deleteRide(r.id).catch(() => {});
      }
    });
  }, [rides, isAdmin]);

  // Photo / PDF du bon de la course ouverte, chargés d'avance (seulement si on y a droit :
  // posteur, demandeur ou preneur) pour que le bouton les ouvre tout de suite — un
  // window.open après une attente réseau est souvent bloqué sur mobile.
  const [selectedAttach, setSelectedAttach] = useState(null);
  const selectedLive = selectedRide ? rides.find((x) => x.id === selectedRide.id) || selectedRide : null;
  const selectedAttachKey = selectedLive && (selectedLive.hasPhoto || selectedLive.hasDocument)
    && [selectedLive.postedBy, selectedLive.takenBy, selectedLive.pendingBy].includes(driverName)
    ? [selectedLive.id, selectedLive.takenBy, selectedLive.pendingBy, selectedLive.hasPhoto, selectedLive.hasDocument, selectedLive.modifiedAfterAccept?.at].join("|")
    : null;
  useEffect(() => {
    setSelectedAttach(null);
    if (!selectedAttachKey) return;
    const rideId = selectedAttachKey.split("|")[0];
    let cancelled = false;
    getRideAttachment(rideId)
      .then((att) => { if (!cancelled) setSelectedAttach(att ? { rideId, ...att } : null); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [selectedAttachKey]);

  // Ouvre la photo ou le PDF du bon (anciennes courses : encore rangés dans la fiche elle-même).
  const openRideAttachment = (r, kind) => {
    const att = r[kind] ? r : selectedAttach?.rideId === r.id ? selectedAttach : null;
    if (!att?.[kind]) {
      setError("Bon de transport encore en chargement, réessaie dans un instant.");
      return;
    }
    const filename = kind === "photo" ? `bon-transport-${r.id}.jpg` : att.documentName || `bon-transport-${r.id}.pdf`;
    openPdfDocument(att[kind], filename);
  };

  const driverNameRef = useRef(driverName);
  useEffect(() => {
    driverNameRef.current = driverName;
  }, [driverName]);

  // Auto-confirmation après CLAIM_CONFIRM_WINDOW_MS. Seuls le posteur et le demandeur
  // la tentent : les règles Firestore refusent tous les autres, et si chaque téléphone
  // ouvert essayait chaque seconde, les refus en boucle bloquaient leurs autres
  // écritures (prises de course comprises) — constaté en simulation à 30 chauffeurs.
  useEffect(() => {
    const id = setInterval(() => {
      const now = Date.now();
      const me = driverNameRef.current;
      ridesRef.current.forEach((r) => {
        if (!me || (r.postedBy !== me && r.pendingBy !== me)) return;
        if (r.status === "en_attente" && r.pendingSince && now - r.pendingSince > CLAIM_CONFIRM_WINDOW_MS) {
          confirmClaim(r);
        }
      });
    }, 1000);
    return () => clearInterval(id);
  }, []);

  // Ferme l'alerte prioritaire quand la fenêtre de 30 s est écoulée, ou dès
  // qu'un autre chauffeur a pris la course entre-temps.
  useEffect(() => {
    if (!priorityAlert) return;
    const check = () => {
      const current = ridesRef.current.find((x) => x.id === priorityAlert.ride.id);
      // Une course envoyée à des chauffeurs choisis n'a pas de fenêtre : le popup reste
      // jusqu'à ma réponse, ou jusqu'à ce qu'un autre l'accepte (status != disponible).
      const expired = priorityAlert.assigned
        ? !rideAssigneesPending(current).includes(driverNameRef.current)
        : Date.now() >= priorityWindowEndsAt(priorityAlert.ride);
      if (expired || !current || current.status !== "disponible") {
        setPriorityAlert(null);
      }
    };
    check();
    const id = setInterval(check, 500);
    return () => clearInterval(id);
  }, [priorityAlert, rides]);

  // Ferme le popup "on veut prendre ta course" dès que ce n'est plus vrai —
  // confirmée (par moi ou automatiquement après 30s), refusée, ou annulée par
  // le chauffeur qui l'avait demandée.
  useEffect(() => {
    if (!claimAlert) return;
    const current = ridesRef.current.find((x) => x.id === claimAlert.ride.id);
    if (!current || current.status !== "en_attente" || current.pendingBy !== claimAlert.ride.pendingBy) {
      setClaimAlert(null);
    }
  }, [claimAlert, rides]);

  // Le popup "course relâchée" est purement informatif — il se ferme tout seul
  // après quelques secondes plutôt que d'attendre une action.
  useEffect(() => {
    if (!releaseAlert) return;
    const id = setTimeout(() => setReleaseAlert(null), 8000);
    return () => clearTimeout(id);
  }, [releaseAlert]);

  const watchIdRef = useRef(null);
  // Dernière position réellement envoyée à Firestore ({ lat, lng, at }), pour espacer les envois.
  const lastPosWriteRef = useRef(null);

  // [0] : refus des règles Firestore (compte pas encore reconnu, ou banni) ; [1] : autre échec.
  const POSITION_SHARE_ERRORS = [
    "Ta position n'a pas pu être partagée : ton compte n'est pas encore reconnu. Ferme complètement l'appli puis rouvre-la. Si ça continue, contacte l'administrateur.",
    "Ta position n'a pas pu être partagée pour le moment. Vérifie ta connexion internet, l'appli réessaie toute seule dès que tu bouges.",
  ];

  const sharePosition = () => {
    // Si le suivi est déjà actif, ce clic l'arrête (et retire le point de la carte).
    if (watchIdRef.current != null) {
      navigator.geolocation.clearWatch(watchIdRef.current);
      watchIdRef.current = null;
      setMyPosStatus("idle");
      setMyPosition(null);
      localStorage.setItem("rp-sharing-enabled", "0");
      clearDriverPosition(driverName).catch(() => {});
      return;
    }
    if (!navigator.geolocation) {
      setMyPosStatus("denied");
      return;
    }
    setMyPosStatus("locating");
    lastPosWriteRef.current = null; // la première position part tout de suite
    watchIdRef.current = navigator.geolocation.watchPosition(
      async (pos) => {
        const coords = {
          lat: pos.coords.latitude,
          lng: pos.coords.longitude,
          updatedAt: Date.now(),
        };
        setMyPosStatus("ok");
        localStorage.setItem("rp-sharing-enabled", "1");
        // Le GPS remonte une position toutes les 1 à 5 s : on n'en envoie qu'une partie.
        const last = lastPosWriteRef.current;
        if (last) {
          const elapsed = coords.updatedAt - last.at;
          const movedKm = distanceKm(last, coords) || 0;
          if (elapsed < POSITION_WRITE_MIN_MS) return;
          if (elapsed < POSITION_WRITE_MAX_MS && movedKm < POSITION_WRITE_MIN_KM) return;
        }
        try {
          await setDriverPosition(driverName, coords);
          setMyPosition(coords);
          lastPosWriteRef.current = { lat: coords.lat, lng: coords.lng, at: coords.updatedAt };
          // Le partage refonctionne : on retire l'éventuel message d'échec affiché plus tôt.
          setError((prev) => (POSITION_SHARE_ERRORS.includes(prev) ? "" : prev));
        } catch (e) {
          setError(e?.code === "permission-denied" ? POSITION_SHARE_ERRORS[0] : POSITION_SHARE_ERRORS[1]);
        }
      },
      () => setMyPosStatus("denied"),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 5000 }
    );
  };

  // Si le chauffeur était "en service" avant de fermer complètement l'appli
  // (balayage pour quitter), on réactive automatiquement le partage au
  // prochain lancement — plus besoin de retaper le bouton à chaque fois.
  const autoResumedSharingRef = useRef(false);
  useEffect(() => {
    if (!driverName || autoResumedSharingRef.current) return;
    if (localStorage.getItem("rp-sharing-enabled") === "1") {
      autoResumedSharingRef.current = true;
      sharePosition();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [driverName]);

  // En service (position partagée), on garde l'écran allumé : pas de veille qui ferait
  // rater une alerte ou couperait l'envoi du GPS. Le navigateur relâche ce verrou dès
  // que l'appli passe en arrière-plan, donc on le redemande à chaque retour au premier plan.
  useEffect(() => {
    if (myPosStatus !== "ok" || typeof navigator === "undefined" || !navigator.wakeLock) return;
    let lock = null;
    let cancelled = false;
    const acquire = async () => {
      if (document.visibilityState !== "visible" || (lock && !lock.released)) return;
      try {
        lock = await navigator.wakeLock.request("screen");
        if (cancelled) lock.release().catch(() => {});
      } catch (e) {
        // refusé (batterie faible, navigateur non compatible…) : on ignore
      }
    };
    acquire();
    document.addEventListener("visibilitychange", acquire);
    return () => {
      cancelled = true;
      document.removeEventListener("visibilitychange", acquire);
      if (lock) lock.release().catch(() => {});
    };
  }, [myPosStatus]);

  // Coupe le suivi GPS si la page se ferme, pour ne pas laisser le capteur tourner inutilement.
  useEffect(() => {
    return () => {
      if (watchIdRef.current != null) navigator.geolocation.clearWatch(watchIdRef.current);
    };
  }, []);

  const handlePost = async (e) => {
    e.preventDefault();
    if (Date.now() - step3EnteredAtRef.current < 500) return;
    await submitRide();
  };

  // Enregistre la course du formulaire. Appelé par la dernière étape ET par la
  // publication express de l'étape 2 (patient, notes et pièces jointes facultatifs).
  const postingRef = useRef(false);
  const PUBLISH_STUCK_ERROR =
    "Ta course n'arrive pas jusqu'au serveur : la connexion est coupée ou bloquée. Si tu utilises un bloqueur de pub, " +
    "un VPN ou un « DNS privé », autorise RoulePartner (ou coupe-le), puis rouvre l'appli. La course partira toute seule " +
    "dès que la connexion passera : ne la republie pas, sinon elle sera en double.";
  const submitRide = async () => {
    if (!form.depart || !form.arrivee || !form.heure) return;
    if (postingRef.current) return; // double appui : une seule publication
    postingRef.current = true;
    const myPos = myPosition;
    try {
      if (editingId) {
        // Version la plus récente de la course : elle a pu être acceptée pendant la saisie.
        const original = rides.find((r) => r.id === editingId) || myRides.find((r) => r.id === editingId) || editOriginalRideRef.current;
        const patch = { ...form };
        if (original && original.status !== "disponible") {
          const changes = rideChangesForTaker({ ...original, ...editOriginalAttachRef.current }, form);
          if (changes.length) {
            // On cumule avec les corrections précédentes : le bandeau montre tout ce qui a changé
            // depuis l'acceptation, en gardant pour chaque champ la valeur d'origine.
            const sameDriver = original.modifiedAfterAccept?.forDriver === (original.takenBy || original.pendingBy || null);
            const previous = sameDriver ? original.modifiedAfterAccept?.changes || [] : [];
            const merged = previous.filter((c) => !changes.some((n) => n.field === c.field));
            for (const c of changes) {
              const prev = previous.find((p) => p.field === c.field);
              const from = prev ? prev.from : c.from;
              if (from !== c.to || c.field === "photo" || c.field === "document") merged.push({ ...c, from });
            }
            // "forDriver" : si la course est relâchée puis reprise par un autre, il ne verra pas ce bandeau.
            const forDriver = original.takenBy || original.pendingBy || null;
            patch.modifiedAfterAccept = merged.length ? { at: Date.now(), forDriver, changes: merged } : null;
          }
        }
        await updateRide(editingId, patch);
      } else {
        const newRide = {
          id: uid(),
          ...form,
          postedBy: driverName,
          status: "disponible",
          takenBy: null,
          createdAt: Date.now(),
          lat: myPos ? myPos.lat : null,
          lng: myPos ? myPos.lng : null,
          // Envoyée à des chauffeurs choisis : invisible pour les autres, pas de fenêtre de
          // priorité, le premier des choisis qui accepte l'obtient.
          ...(sendToDrivers.length ? { assignees: sendToDrivers, assignRefused: [] } : {}),
        };
        // Avec le cache local, addRide n'aboutit qu'une fois la course reçue par le serveur :
        // si la connexion à Firestore est coupée ou bloquée (bloqueur de pub, DNS filtrant,
        // VPN…), l'appui sur "Publier" semblait ne rien faire. Passé 10 s, on ferme quand même
        // le formulaire (la course est en file d'attente et partira dès que la connexion
        // passera — la republier ferait un doublon) et on explique pourquoi.
        const sent = await Promise.race([
          addRide(newRide).then(() => true),
          new Promise((resolve) => setTimeout(() => resolve(false), 10000)),
        ]);
        if (!sent) setError(PUBLISH_STUCK_ERROR);
      }
      setSendToDrivers([]);
      setForm(emptyForm);
      setEditingId(null);
      setShowForm(false);
      setFormStep(1);
      setPickupMode(null);
    } catch (e) {
      setError("Échec de l'enregistrement (vérifie ta config Firebase).");
    } finally {
      postingRef.current = false;
    }
  };

  // Remonte en haut du contenu à chaque changement d'étape du parcours, pour que le titre
  // de la nouvelle étape soit toujours visible tout de suite (sans ça, si le chauffeur avait
  // fait défiler l'étape précédente, la suivante pouvait s'afficher déjà scrollée).
  useEffect(() => {
    if (wizBodyRef.current) wizBodyRef.current.scrollTop = 0;
  }, [formStep]);

  const swapDepartArrivee = () => {
    setForm((f) => ({
      ...f,
      depart: f.arrivee,
      arrivee: f.depart,
      departLat: f.arriveeLat,
      departLng: f.arriveeLng,
      departCity: f.arriveeCity,
      departDept: f.arriveeDept,
      arriveeLat: f.departLat,
      arriveeLng: f.departLng,
      arriveeCity: f.departCity,
      arriveeDept: f.departDept,
    }));
  };

  // Coche/décoche automatiquement "Nuit/dimanche/férié" dès que la date ou l'heure de la
  // course change, selon la règle de la convention. Le chauffeur peut toujours corriger.
  useEffect(() => {
    if (form.type !== "taxi") return;
    const orig = editOriginalTarifInputs.current;
    // date et heure inchangées depuis l'ouverture de la modification
    if (orig && orig.heure === form.heure && orig.date === form.date) return;
    const auto = autoDetectNightWeekend(form.heure, form.date);
    setForm((f) => (f.majorationNuitWeekend === auto ? f : { ...f, majorationNuitWeekend: auto }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.heure, form.date, form.type]);

  // Course payante : tarif de nuit (B/D) détecté d'après la date ET l'heure de la course
  // (19h-7h, dimanches, jours fériés d'Alsace-Moselle). Corrigeable à la main ensuite.
  useEffect(() => {
    if (form.type !== "taxi_payant") return;
    const orig = editOriginalTarifInputs.current;
    if (orig && orig.heure === form.heure && orig.date === form.date) return;
    const auto = isTaxiPayantNuit(form.date, form.heure);
    setForm((f) => (f.payantNuit === auto ? f : { ...f, payantNuit: auto }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.heure, form.date, form.type]);

  // Coche/décoche automatiquement le forfait "grande ville" dès que le départ ou l'arrivée
  // change, selon la liste officielle (arrêté du 29 juillet 2025) et la liste des établissements
  // limitrophes ajoutés par extension par la Cnam. Le chauffeur garde la main pour corriger au
  // cas où un autre établissement limitrophe non répertorié ici en bénéficierait aussi.
  useEffect(() => {
    if (form.type !== "taxi") return;
    const orig = editOriginalTarifInputs.current;
    if (
      orig &&
      orig.departCity === form.departCity && orig.departDept === form.departDept &&
      orig.arriveeCity === form.arriveeCity && orig.arriveeDept === form.arriveeDept &&
      orig.depart === form.depart && orig.arrivee === form.arrivee
    ) {
      return; // adresses inchangées depuis l'ouverture de la modification
    }
    const auto =
      isGrandeVilleZone(form.departCity, form.departDept) || isGrandeVilleZone(form.arriveeCity, form.arriveeDept) ||
      matchesGrandeVilleExtension(form.depart) || matchesGrandeVilleExtension(form.arrivee);
    setForm((f) => (f.grandeVille === auto ? f : { ...f, grandeVille: auto }));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [form.departCity, form.departDept, form.arriveeCity, form.arriveeDept, form.depart, form.arrivee, form.type]);

  // Recalcule automatiquement le tarif "Taxi conventionné" dès que la distance,
  // le trajet ou les majorations changent — plus besoin de cliquer sur un bouton.
  // Distance routière via la fonction Cloud routeDistance ; si aucun service ne répond, on
  // retombe sur le vol d'oiseau, signalé par une alerte bien visible où le chauffeur peut
  // saisir lui-même les km (kmManuel), qui priment alors sur tout calcul.
  const [calculatingTarif, setCalculatingTarif] = useState(false);
  useEffect(() => {
    const payant = form.type === "taxi_payant";
    if (form.type !== "taxi" && !payant) return;
    if (payant && form.forfait) return; // forfait : prix libre saisi par le chauffeur, jamais écrasé
    const orig = editOriginalTarifInputs.current;
    if (
      orig &&
      orig.departLat === form.departLat && orig.departLng === form.departLng &&
      orig.arriveeLat === form.arriveeLat && orig.arriveeLng === form.arriveeLng &&
      orig.trajet === form.trajet && orig.grandeVille === form.grandeVille &&
      orig.majorationNuitWeekend === form.majorationNuitWeekend &&
      orig.retourAVide === form.retourAVide && orig.tpmr === form.tpmr &&
      orig.payantNuit === form.payantNuit && orig.attenteMin === form.attenteMin &&
      orig.bagages === form.bagages && orig.passagers === form.passagers &&
      orig.forfait === form.forfait && orig.kmManuel === (form.kmManuel || "")
    ) {
      return; // rien de tarif-sensible n'a changé depuis l'ouverture de la modification
    }
    const depart = { lat: form.departLat, lng: form.departLng };
    const arrivee = { lat: form.arriveeLat, lng: form.arriveeLng };
    const manualKm = parseFloat(String(form.kmManuel || "").replace(",", "."));
    const hasManualKm = manualKm > 0;
    // Avec des km saisis à la main, pas besoin des coordonnées (adresse tapée sans suggestion).
    if (!hasManualKm && (depart.lat == null || arrivee.lat == null)) return;
    let cancelled = false;
    setCalculatingTarif(true);
    (async () => {
      let distKm = hasManualKm ? manualKm : await fetchRouteDistanceKm(depart, arrivee);
      let isRoadDistance = !hasManualKm;
      if (distKm == null) {
        distKm = distanceKm(depart, arrivee);
        isRoadDistance = false;
      }
      if (cancelled || distKm == null) {
        setCalculatingTarif(false);
        return;
      }
      // Course payante : tarif préfectoral (A/B/C/D). Conventionné : convention CPAM.
      const paid = payant
        ? computeTaxiPayantTarif({
          distKm,
          allerRetour: form.trajet === "allerRetour",
          nuit: form.payantNuit,
          attenteMin: form.attenteMin,
          bagages: form.bagages,
          passagers: form.passagers,
        })
        : null;
      const computed = payant ? paid.total : computeTaxiConventionneTarif({
        distKm,
        allerRetour: form.trajet === "allerRetour",
        kmRate,
        grandeVille: form.grandeVille,
        majoration: form.majorationNuitWeekend,
        retourAVide: form.retourAVide,
        tpmr: form.tpmr,
      });
      setForm((f) => ({
        ...f,
        tarif: String(computed),
        tarifLettre: payant ? paid.lettre : "",
        calcDistanceKm: Math.round(distKm * 10) / 10,
        calcIsRoadDistance: isRoadDistance,
        calcKmManual: hasManualKm,
      }));
      setCalculatingTarif(false);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    form.type, form.trajet, form.departLat, form.departLng,
    form.arriveeLat, form.arriveeLng, form.grandeVille, form.majorationNuitWeekend,
    form.retourAVide, form.tpmr, kmRate,
    form.payantNuit, form.attenteMin, form.bagages, form.passagers, form.forfait, form.kmManuel,
  ]);

  const handlePhotoChange = async (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    try {
      const dataUrl = await compressPhoto(file);
      setForm((f) => ({ ...f, photo: dataUrl }));
      setError("");
    } catch (err) {
      setError("Photo trop lourde ou illisible, essaie une autre image.");
    }
  };

  const MAX_PDF_SIZE = 600 * 1024; // 600 Ko — au-delà, ça ne tient plus dans un document Firestore
  const handleDocumentChange = (e) => {
    const file = e.target.files[0];
    e.target.value = "";
    if (!file) return;
    if (file.type !== "application/pdf") {
      setError("Seuls les fichiers PDF sont acceptés pour le bon de transport.");
      return;
    }
    if (file.size > MAX_PDF_SIZE) {
      setError("PDF trop volumineux (max ~600 Ko) — essaie de le compresser ou de le rescanner en plus léger.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setForm((f) => ({ ...f, document: reader.result, documentName: file.name }));
      setError("");
    };
    reader.onerror = () => setError("Échec de la lecture du PDF, réessaie.");
    reader.readAsDataURL(file);
  };

  // Photo / PDF du bon d'une course, pour pré-remplir le formulaire (rangés à part dans la
  // base, sauf sur les anciennes courses où ils sont encore dans la fiche).
  const loadRideAttachment = async (r) => {
    // Patient : encore dans la fiche (anciennes courses) ou dans sa fiche privée.
    const pat = r.patient || r.patientTel ? r : r.hasPatient ? await getRidePatient(r.id) : null;
    const patient = { patient: pat?.patient || "", patientTel: pat?.patientTel || "" };
    if (r.photo || r.document) return { ...patient, photo: r.photo || null, document: r.document || null, documentName: r.documentName || "" };
    const att = r.hasPhoto || r.hasDocument ? await getRideAttachment(r.id) : null;
    return { ...patient, photo: att?.photo || null, document: att?.document || null, documentName: att?.documentName || "" };
  };

  const startEdit = async (r) => {
    let att;
    try {
      att = await loadRideAttachment(r);
    } catch (e) {
      // Sans ça, enregistrer la modification effacerait la photo / le PDF existants.
      setError("Impossible de charger le bon de transport ou le patient de la course, réessaie.");
      return;
    }
    editOriginalRideRef.current = r;
    editOriginalAttachRef.current = att;
    editOriginalTarifInputs.current = {
      departLat: r.departLat, departLng: r.departLng, arriveeLat: r.arriveeLat, arriveeLng: r.arriveeLng,
      departCity: r.departCity || "", departDept: r.departDept || "", arriveeCity: r.arriveeCity || "", arriveeDept: r.arriveeDept || "",
      depart: r.depart, arrivee: r.arrivee,
      trajet: r.trajet, grandeVille: r.grandeVille || false, majorationNuitWeekend: r.majorationNuitWeekend || false,
      retourAVide: r.retourAVide || false, tpmr: r.tpmr || false, heure: r.heure, date: r.date || "",
      payantNuit: r.payantNuit || false, attenteMin: r.attenteMin || 0, bagages: r.bagages || 0, passagers: r.passagers || 1,
      forfait: r.forfait || false, kmManuel: r.kmManuel || "",
    };
    setForm({
      type: r.type, patient: r.patient, patientTel: r.patientTel || "", depart: r.depart, arrivee: r.arrivee,
      heure: r.heure, heureRetour: r.heureRetour || "", date: r.date || todayKey(0), trajet: r.trajet, tarif: r.tarif, urgent: r.urgent, tpmr: r.tpmr || false, notes: r.notes,
      departLat: r.departLat, departLng: r.departLng, departCity: r.departCity || "", departDept: r.departDept || "",
      arriveeLat: r.arriveeLat, arriveeLng: r.arriveeLng, arriveeCity: r.arriveeCity || "", arriveeDept: r.arriveeDept || "",
      grandeVille: r.grandeVille || false, majorationNuitWeekend: r.majorationNuitWeekend || false,
      retourAVide: r.retourAVide || false, calcDistanceKm: r.calcDistanceKm ?? null, calcIsRoadDistance: r.calcIsRoadDistance ?? false,
      kmManuel: r.kmManuel || "", calcKmManual: r.calcKmManual || false,
      payantNuit: r.payantNuit || false, attenteMin: r.attenteMin || 0, bagages: r.bagages || 0, passagers: r.passagers || 1, tarifLettre: r.tarifLettre || "", forfait: r.forfait || false,
      ...att,
    });
    setEditingId(r.id);
    setShowForm(true);
    setFormStep(1);
    setPickupMode("datetime");
    setSelectedRide(null);
  };

  const duplicateRide = async (r) => {
    // Le bon n'est recopié que pour qui a le droit de le voir (posteur, demandeur, preneur).
    const canSeeBon = [r.postedBy, r.takenBy, r.pendingBy].includes(driverName);
    const att = canSeeBon
      ? await loadRideAttachment(r).catch(() => ({ photo: null, document: null, documentName: "", patient: "", patientTel: "" }))
      : { photo: null, document: null, documentName: "", patient: "", patientTel: "" };
    editOriginalTarifInputs.current = null;
    setForm({
      type: r.type, patient: r.patient, patientTel: r.patientTel || "", depart: r.depart, arrivee: r.arrivee,
      heure: "", heureRetour: "", date: todayKey(0), trajet: r.trajet, tarif: r.tarif, urgent: false, tpmr: r.tpmr || false, notes: r.notes,
      departLat: r.departLat, departLng: r.departLng, departCity: r.departCity || "", departDept: r.departDept || "",
      arriveeLat: r.arriveeLat, arriveeLng: r.arriveeLng, arriveeCity: r.arriveeCity || "", arriveeDept: r.arriveeDept || "",
      grandeVille: r.grandeVille || false, majorationNuitWeekend: r.majorationNuitWeekend || false,
      retourAVide: r.retourAVide || false, calcDistanceKm: r.calcDistanceKm ?? null, calcIsRoadDistance: r.calcIsRoadDistance ?? false,
      kmManuel: r.kmManuel || "", calcKmManual: r.calcKmManual || false,
      payantNuit: r.payantNuit || false, attenteMin: r.attenteMin || 0, bagages: r.bagages || 0, passagers: r.passagers || 1, tarifLettre: r.tarifLettre || "", forfait: r.forfait || false,
      ...att,
    });
    setEditingId(null);
    setShowForm(true);
    setFormStep(1);
    setPickupMode(null);
    setSelectedRide(null);
  };

  // "Je la prends" ne prend plus la course directement : ça envoie une demande.
  // Le posteur a un délai pour confirmer, sinon c'est validé automatiquement.
  // Plusieurs chauffeurs prioritaires peuvent taper en même temps : la
  // transaction côté Firestore n'en laisse passer qu'un seul, les autres
  // reçoivent "already_taken" et sont prévenus proprement.
  // --- Course envoyée à un ou plusieurs chauffeurs choisis ---
  // Un des chauffeurs choisis accepte : la course est à lui directement (pas de confirmation
  // du posteur, c'est lui qui l'a choisi). S'ils sont plusieurs, le premier l'emporte : les
  // règles refusent l'acceptation dès que la course n'est plus "disponible".
  const acceptAssigned = async (ride) => {
    try {
      await updateRide(ride.id, { status: "prise", takenBy: driverName });
      setSelectedRide(ride);
    } catch (e) {
      setError(e.code === "permission-denied"
        ? "Trop tard — un autre chauffeur l'a acceptée avant toi (ou elle a été renvoyée à d'autres)."
        : "Échec de l'action.");
      setSelectedRide(null);
    }
  };

  // Il refuse : elle disparaît de chez lui. Quand tous les choisis ont refusé, elle revient
  // au posteur, qui décide de la suite.
  const refuseAssigned = async (id) => {
    try {
      await refuseAssignedRide(id, driverName);
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  // Le posteur l'envoie à d'autres chauffeurs, ou la publie à tout le monde (names vide).
  const sendRideTo = async (id, names) => {
    try {
      await sendRideToDrivers(id, names);
      setReassignRideId(null);
      setReassignSel([]);
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  const namesLabel = (names) =>
    names.length <= 2 ? names.join(" et ") : `${names.slice(0, -1).join(", ")} et ${names[names.length - 1]}`;
  const sendToLabel = sendToDrivers.length === 1 ? `Envoyer à ${sendToDrivers[0]}` : `Envoyer aux ${sendToDrivers.length} chauffeurs`;

  // Chauffeurs à qui on peut envoyer une course : inscrits, ni bannis ni supprimés, pas moi.
  // Les positions rattrapent les anciens comptes sans fiche (purgées avec le compte).
  // En service = position partagée récemment ; ceux-là d'abord, puis ordre alphabétique.
  const isDriverOnDuty = (n) => !!positions[n]?.updatedAt && Date.now() - positions[n].updatedAt < POSITION_FRESH_MS;
  const assignableDrivers = [...new Set([...Object.keys(profiles), ...Object.keys(positions)])]
    .filter((n) => n !== driverName && !profiles[n]?.banned && !profiles[n]?.deleted)
    .sort((a, b) => (isDriverOnDuty(b) - isDriverOnDuty(a)) || a.localeCompare(b, "fr"));

  // --- Groupes de chauffeurs ---
  // Membres encore valables (un chauffeur supprimé ou banni disparaît du groupe à l'affichage).
  const groupMembers = (g) => (g.members || []).filter((n) => assignableDrivers.includes(n));
  const saveGroups = async (next) => {
    try {
      await saveMyGroups(driverName, next);
    } catch (e) {
      setError("Échec de l'enregistrement du groupe.");
    }
  };
  const createGroup = (name, members) =>
    saveGroups([...myGroups, { id: uid(), name: name.trim(), members }]);
  const saveGroupEdit = async () => {
    const { id, name, members } = groupEdit;
    await saveGroups(id
      ? myGroups.map((g) => (g.id === id ? { ...g, name: name.trim(), members } : g))
      : [...myGroups, { id: uid(), name: name.trim(), members }]);
    setGroupEdit(null);
  };
  // Ouvre l'écran « Mes groupes » du compte (depuis la fenêtre « Envoyer à » par exemple).
  const openGroupsManager = () => {
    setDriverPicker(null);
    setGroupEdit(null);
    setAccountSubPanel("groups");
    setShowAccountPanel(true);
  };
  const deleteGroup = (id) => saveGroups(myGroups.filter((g) => g.id !== id));
  // Un groupe est « actif » quand tous ses membres sont dans la sélection ; le toucher les
  // ajoute tous, ou les retire tous s'il était déjà actif.
  const groupActive = (g, selected) => groupMembers(g).length > 0 && groupMembers(g).every((n) => selected.includes(n));
  const toggleGroup = (g, selected) => {
    const members = groupMembers(g);
    return groupActive(g, selected)
      ? selected.filter((n) => !members.includes(n))
      : [...selected, ...members.filter((n) => !selected.includes(n))];
  };
  const groupChip = (active) => ({
    display: "inline-flex", alignItems: "center", gap: 5, fontSize: 13, fontWeight: 700, cursor: "pointer",
    padding: "7px 12px", borderRadius: 999, border: `1.5px solid ${active ? "#FFB43A" : "var(--border-outline)"}`,
    background: active ? "#FFB43A" : "transparent", color: active ? "#1A1206" : "var(--text-tertiary)",
  });

  // Recherche (insensible aux majuscules et accents) + liste à cocher des chauffeurs, partagées
  // par la fenêtre « Envoyer à » et l'écran « Mes groupes ».
  const foldName = (v) => String(v).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
  const renderDriverSearch = (search, setSearch) => (
    <input
      style={{ ...styles.input, width: "100%", marginBottom: 10 }}
      placeholder={`Rechercher parmi ${assignableDrivers.length} chauffeurs…`}
      value={search}
      onChange={(e) => setSearch(e.target.value)}
    />
  );
  const renderDriverList = (sel, setSel, search, scrollStyle = {}) => {
    const q = foldName(search.trim());
    const shown = q ? assignableDrivers.filter((n) => foldName(n).includes(q)) : assignableDrivers;
    const toggle = (n) => setSel(sel.includes(n) ? sel.filter((x) => x !== n) : [...sel, n]);
    return (
      <>
    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: 12.5, color: "var(--text-muted)", marginBottom: 6 }}>
      <span>{q ? `${shown.length} résultat${shown.length > 1 ? "s" : ""}` : "Les chauffeurs en service d'abord"}</span>
      {sel.length > 0 && (
        <button type="button" onClick={() => setSel([])} style={{ background: "none", border: "none", color: "var(--accent-text)", fontWeight: 700, cursor: "pointer", fontSize: 12.5 }}>
          Tout décocher
        </button>
      )}
    </div>
    <div style={{ overflowY: "auto", margin: "0 -6px", ...scrollStyle }}>
      {shown.map((n) => {
        const checked = sel.includes(n);
        const onDuty = isDriverOnDuty(n);
        return (
          <label key={n} style={{
            display: "flex", alignItems: "center", gap: 12, padding: "12px 10px", borderRadius: 10, cursor: "pointer",
            background: checked ? "rgba(255,180,58,0.10)" : "transparent",
          }}>
            <input type="checkbox" checked={checked} onChange={() => toggle(n)}
              style={{ width: 20, height: 20, accentColor: "#FFB43A", flexShrink: 0 }} />
            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 15, fontWeight: checked ? 700 : 500, color: "var(--text-primary)" }}>
              {n}
            </span>
            {onDuty && (
              <span style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11.5, color: "var(--positive-text)", flexShrink: 0 }}>
                <span style={{ width: 7, height: 7, borderRadius: "50%", background: "#3BD07A" }} /> en service
              </span>
            )}
          </label>
        );
      })}
      {shown.length === 0 && (
        <p style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 13.5, padding: "20px 0" }}>
          {assignableDrivers.length === 0 ? "Aucun autre chauffeur inscrit." : "Aucun chauffeur ne correspond."}
        </p>
      )}
    </div>
      </>
    );
  };

  // Champ « Envoyer à » : résumé du choix + petites étiquettes retirables. Le choix lui-même
  // se fait dans une fenêtre avec recherche et liste à cocher (driverPicker), lisible même
  // avec des dizaines de chauffeurs. allLabel : libellé quand personne n'est choisi
  // (publication à tous) ; null = au moins un chauffeur obligatoire.
  const renderDriverPicker = (selected, onChange, { allLabel }) => {
    const open = (e) => {
      e.stopPropagation();
      setDriverSearch("");
      setGroupNameDraft(null);
      setDriverPicker({ sel: selected, onDone: onChange, allLabel });
    };
    const summary = selected.length === 0
      ? allLabel || "Choisir des chauffeurs…"
      : selected.length <= 2 ? namesLabel(selected) : `${selected.length} chauffeurs choisis`;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }} onClick={(e) => e.stopPropagation()}>
        <button
          type="button"
          onClick={open}
          style={{ ...styles.input, width: "100%", display: "flex", alignItems: "center", gap: 10, cursor: "pointer", textAlign: "left", fontSize: 15 }}
        >
          <Users size={16} color={selected.length ? "#FFB43A" : "var(--text-muted)"} style={{ flexShrink: 0 }} />
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontWeight: selected.length ? 700 : 500 }}>
            {summary}
          </span>
          <ChevronRight size={16} color="var(--text-muted)" style={{ flexShrink: 0 }} />
        </button>
        {myGroups.some((g) => groupMembers(g).length > 0) && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {myGroups.filter((g) => groupMembers(g).length > 0).map((g) => {
              const active = groupActive(g, selected);
              return (
                <button type="button" key={g.id} onClick={() => onChange(toggleGroup(g, selected))} style={groupChip(active)}>
                  {active ? <Check size={13} /> : <Users size={13} />} {g.name} ({groupMembers(g).length})
                </button>
              );
            })}
          </div>
        )}
        {selected.length > 2 && (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {selected.map((n) => (
              <span key={n} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12.5, fontWeight: 600, padding: "4px 6px 4px 10px", borderRadius: 999, background: "rgba(255,180,58,0.14)", color: "var(--accent-text)" }}>
                {n}
                <button type="button" onClick={() => onChange(selected.filter((x) => x !== n))} aria-label={`Retirer ${n}`}
                  style={{ background: "none", border: "none", padding: 2, cursor: "pointer", display: "flex", color: "inherit" }}>
                  <X size={12} />
                </button>
              </span>
            ))}
          </div>
        )}
      </div>
    );
  };

  // Bandeau + actions d'une course envoyée à des chauffeurs choisis (encore disponible).
  const renderAssignBlock = (r, { compact = false } = {}) => {
    if (!isAssignedRide(r) || r.status !== "disponible") return null;
    const stop = (fn) => (e) => { e.stopPropagation(); fn(); };
    const btn = compact ? styles.btnGhost : styles.btnSecondaryAction;
    const pending = rideAssigneesPending(r);
    const refusedBy = rideAssignRefused(r);
    if (pending.includes(driverName) && r.postedBy !== driverName) {
      const others = pending.length - 1;
      return (
        <div style={styles.pendingBanner} onClick={(e) => e.stopPropagation()}>
          <div>
            📨 <strong>{r.postedBy}</strong> t'envoie cette course
            {others > 0
              ? <> — proposée aussi à {others} autre{others > 1 ? "s" : ""} chauffeur{others > 1 ? "s" : ""} : le premier qui accepte l'obtient.</>
              : <>, à toi seul.</>}
          </div>
          <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
            <button onClick={stop(() => { acceptAssigned(r); setPriorityAlert(null); })} style={{ ...styles.btnClaim, flex: 1, justifyContent: "center" }}>
              <Check size={14} style={{ marginRight: 4 }} /> Accepter
            </button>
            <button onClick={stop(() => { refuseAssigned(r.id); setPriorityAlert(null); setSelectedRide(null); })} style={btn}>
              Refuser
            </button>
          </div>
        </div>
      );
    }
    if (r.postedBy !== driverName) return null;
    const allRefused = pending.length === 0;
    // Depuis l'envoi (ou le dernier renvoi/relâchement : assignSentAt, écrit par la fonction Cloud).
    const waitingMin = Math.floor((Date.now() - (r.assignSentAt || r.createdAt || Date.now())) / 60000);
    const waitingLabel = waitingMin < 1 ? "" : waitingMin < 60 ? ` depuis ${waitingMin} min` : ` depuis ${Math.floor(waitingMin / 60)} h ${String(waitingMin % 60).padStart(2, "0")}`;
    return (
      <div style={styles.pendingBanner} onClick={(e) => e.stopPropagation()}>
        <div>
          {allRefused
            ? <>❌ {refusedBy.length > 1 ? <>Tous ont refusé ({namesLabel(refusedBy)})</> : <><strong>{refusedBy[0]}</strong> a refusé</>}. Que veux-tu en faire ?</>
            : <>📨 Envoyée à <strong>{namesLabel(pending)}</strong>{pending.length > 1 ? " — le premier qui accepte l'obtient" : " seulement"}. Pas de réponse{waitingLabel}.</>}
        </div>
        {!allRefused && refusedBy.length > 0 && (
          <div style={{ fontSize: 12.5, marginTop: 4, opacity: 0.8 }}>Refusée par {namesLabel(refusedBy)}.</div>
        )}
        {reassignRideId === r.id ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 10 }}>
            {renderDriverPicker(reassignSel, setReassignSel, { allLabel: null })}
            <div style={{ display: "flex", gap: 8 }}>
              <button
                disabled={reassignSel.length === 0}
                onClick={stop(() => sendRideTo(r.id, reassignSel))}
                style={{ ...styles.btnClaim, flex: 1, justifyContent: "center", opacity: reassignSel.length ? 1 : 0.5 }}
              >
                <Send size={13} style={{ marginRight: 4 }} /> Envoyer{reassignSel.length > 1 ? ` aux ${reassignSel.length}` : ""}
              </button>
              <button onClick={stop(() => { setReassignRideId(null); setReassignSel([]); })} style={btn}>Annuler</button>
            </div>
          </div>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 10 }}>
            <button onClick={stop(() => { setReassignRideId(r.id); setReassignSel(allRefused ? [] : pending); })} style={btn}>
              <Send size={13} style={{ marginRight: 4 }} /> {allRefused ? "Envoyer à d'autres" : "Changer les chauffeurs"}
            </button>
            <button onClick={stop(() => sendRideTo(r.id, []))} style={btn}>
              <Users size={13} style={{ marginRight: 4 }} /> Publier à tous
            </button>
          </div>
        )}
      </div>
    );
  };

  const claim = async (ride) => {
    if (rideAssigneesPending(ride).includes(driverName)) return acceptAssigned(ride);
    try {
      await claimRide(ride.id, driverName);
      // Ouvre directement la fenêtre de détail sur la course qu'on vient de
      // prendre, pour que le chauffeur voie tout de suite le compte à rebours
      // de confirmation sans avoir à la rechercher dans la liste.
      setSelectedRide(ride);
    } catch (e) {
      if (e.message === "already_taken") {
        setError("Trop tard — un autre chauffeur vient de prendre cette course.");
        setSelectedRide(null);
      } else if (e.message === "ride_gone") {
        setError("Cette course n'existe plus.");
        setSelectedRide(null);
      } else if (e.code === "permission-denied") {
        // Refus des règles : priorité pas encore attribuée par le serveur, ou réservée
        // à un chauffeur plus proche pendant la fenêtre.
        setError("Cette course n'est pas encore ouverte pour toi — réessaie dans quelques secondes.");
      } else {
        setError("Échec de l'action.");
      }
    }
  };

  const confirmClaim = async (ride) => {
    try {
      await updateRide(ride.id, { status: "prise", takenBy: ride.pendingBy, pendingBy: null, pendingSince: null, pendingAt: null });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  const refuseClaim = async (id) => {
    try {
      await updateRide(id, { status: "disponible", pendingBy: null, pendingSince: null, pendingAt: null });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  const cancelMyClaim = async (id) => {
    try {
      await updateRide(id, { status: "disponible", pendingBy: null, pendingSince: null, pendingAt: null });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  const startRide = async (id) => {
    try {
      await updateRide(id, { status: "en_cours", startedAt: Date.now() });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  const markDone = async (id) => {
    try {
      await updateRide(id, { status: "terminee" });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  // Ne garde que les chauffeurs ayant partagé leur position récemment (15 min) —
  // si un chauffeur arrête de partager ou ferme l'appli, il disparaît de la carte.
  const MAP_STALE_MS = 15 * 60 * 1000;
  const myPosForMap = myPosition;
  const busyDriverNames = new Set(
    rides.filter((r) => r.status === "en_cours" && r.takenBy).map((r) => r.takenBy)
  );
  const mapDrivers = Object.entries(positions).filter(([name, pos]) => {
    if (!pos.updatedAt || Date.now() - pos.updatedAt >= MAP_STALE_MS) return false;
    if (radiusFilter === "all" || !myPosForMap || name === driverName) return true;
    const d = distanceKm(myPosForMap, pos);
    return d == null || d <= parseFloat(radiusFilter);
  });

  useEffect(() => {
    if (filter !== "carte" || !mapContainerRef.current) return;

    if (!mapInstanceRef.current) {
      const center = mapDrivers.length > 0
        ? [mapDrivers[0][1].lat, mapDrivers[0][1].lng]
        : [48.5734, 7.7521]; // Strasbourg par défaut
      const map = L.map(mapContainerRef.current, { zoomControl: false }).setView(center, 11);
      L.control.zoom({ position: "bottomright" }).addTo(map);
      // Style "Voyager" (CARTO) — clé gratuite (jusqu'à 5 millions de requêtes/mois),
      // plus détaillé et lisible que le rendu OpenStreetMap classique.
      L.tileLayer("https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png?key=cb1_28sf_1_983cff967a2309e37d83fc04", {
        attribution: "© OpenStreetMap contributors © CARTO",
        maxZoom: 19,
      }).addTo(map);
      mapInstanceRef.current = map;
      // Leaflet a besoin d'un recalcul de taille une fois le conteneur bien affiché.
      setTimeout(() => map.invalidateSize(), 200);
    }

    const map = mapInstanceRef.current;
    const currentNames = new Set(mapDrivers.map(([name]) => name));

    // Retire les marqueurs des chauffeurs qui ne sont plus visibles
    Object.keys(mapMarkersRef.current).forEach((name) => {
      if (!currentNames.has(name)) {
        map.removeLayer(mapMarkersRef.current[name]);
        delete mapMarkersRef.current[name];
        delete mapMarkerStatusRef.current[name];
      }
    });

    // Ajoute ou déplace les marqueurs des chauffeurs visibles
    mapDrivers.forEach(([name, pos]) => {
      const isMe = name === driverName;
      const isBusy = busyDriverNames.has(name);
      const statusKey = `${isMe ? "me" : "other"}-${isBusy ? "busy" : "free"}`;
      if (mapMarkersRef.current[name]) {
        mapMarkersRef.current[name].setLatLng([pos.lat, pos.lng]);
        // On ne touche à l'icône que si le statut a vraiment changé — la
        // recréer à chaque mise à jour de position perturbait le zoom sur la carte.
        if (mapMarkerStatusRef.current[name] !== statusKey) {
          const carBg = isMe ? "#FFB43A" : "var(--border-subtle)";
          const statusColor = isBusy ? "#E5484D" : "#3BD07A";
          mapMarkersRef.current[name].setIcon(L.divIcon({
            className: "",
            html: `
              <div style="position:relative;width:34px;height:34px;">
                <div style="background:${carBg};width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:18px;border:2px solid var(--bg-screen);box-shadow:0 2px 6px rgba(0,0,0,0.4);">🚗</div>
                <span style="position:absolute;top:-2px;right:-2px;width:13px;height:13px;border-radius:50%;background:${statusColor};border:2px solid var(--bg-screen);"></span>
              </div>
            `,
            iconSize: [34, 34],
            iconAnchor: [17, 17],
          }));
          mapMarkerStatusRef.current[name] = statusKey;
        }
      } else {
        const carBg = isMe ? "#FFB43A" : "var(--border-subtle)";
        const statusColor = isBusy ? "#E5484D" : "#3BD07A";
        const icon = L.divIcon({
          className: "",
          html: `
            <div style="position:relative;width:34px;height:34px;">
              <div style="background:${carBg};width:34px;height:34px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:18px;border:2px solid var(--bg-screen);box-shadow:0 2px 6px rgba(0,0,0,0.4);">🚗</div>
              <span style="position:absolute;top:-2px;right:-2px;width:13px;height:13px;border-radius:50%;background:${statusColor};border:2px solid var(--bg-screen);"></span>
            </div>
          `,
          iconSize: [34, 34],
          iconAnchor: [17, 17],
        });
        const marker = L.marker([pos.lat, pos.lng], { icon }).addTo(map);
        marker.bindPopup(`<strong>${name}${isMe ? " (toi)" : ""}</strong>${isBusy ? " — 🔴 en course" : " — 🟢 libre"}`);
        mapMarkersRef.current[name] = marker;
        mapMarkerStatusRef.current[name] = statusKey;
      }
    });
  }, [filter, positions, driverName, rides]);

  // Nettoie la carte quand on quitte l'onglet, pour éviter les doublons au retour.
  useEffect(() => {
    if (filter !== "carte" && mapInstanceRef.current) {
      mapInstanceRef.current.remove();
      mapInstanceRef.current = null;
      mapMarkersRef.current = {};
    }
  }, [filter]);

  const release = async (id) => {
    try {
      // Course qu'on m'avait envoyée : en la relâchant, je passe dans les refus. Elle repart
      // aux autres chauffeurs choisis, ou revient au posteur s'il n'en reste aucun.
      const r = rides.find((x) => x.id === id);
      if (r && rideAssignees(r).includes(driverName)) await releaseAssignedRide(r, driverName);
      else await updateRide(id, { status: "disponible", takenBy: null });
    } catch (e) {
      setError("Échec de l'action.");
    }
  };

  // Supprimer = mettre à la corbeille (récupérable par l'admin). Un chauffeur ne peut
  // retirer que sa course encore libre ; dès qu'elle est demandée, prise ou terminée,
  // seul l'admin peut la supprimer (mêmes conditions dans firestore.rules).
  const canRemoveRide = (r) =>
    isAdmin || (r.postedBy === driverName && r.status === "disponible" && !r.pendingBy && !r.takenBy);

  const remove = async (id) => {
    try {
      await archiveRide(id, driverName);
    } catch (e) {
      setError(e.code === "permission-denied"
        ? "Cette course a déjà été demandée ou prise : seul l'administrateur peut la supprimer."
        : "Échec de la suppression.");
    }
  };

  const restore = async (id) => {
    try {
      await restoreRide(id);
    } catch (e) {
      setError("Échec de la restauration.");
    }
  };

  const removeForever = async (id) => {
    try {
      await deleteRide(id);
    } catch (e) {
      setError("Échec de la suppression.");
    }
  };

  // Chauffeurs prioritaires sur une course. Dès que le serveur a eu le temps d'écrire sa
  // propre liste sur le document (r.priorityDrivers — voir functions/index.js), on s'y fie :
  // c'est elle qui fait foi pour l'attribution réelle (règles de sécurité Firestore). Avant ça
  // (≈1 s après la publication), il n'y a plus d'estimation locale : elle obligeait chaque
  // téléphone à écouter la position de tous les chauffeurs, ce qui coûte trop cher à grande
  // échelle. "Je la prends" est grisé pendant ce court instant (awaitingServerPriority).
  const priorityDriversFor = (ride) => {
    if (Array.isArray(ride.priorityDrivers)) {
      return ride.priorityDrivers.map((name) => ({ name, dist: null }));
    }
    // Pas encore calculée : "Je la prends" reste grisé (awaitingServerPriority).
    return [];
  };

  // Fin de la fenêtre de priorité : la valeur écrite par le serveur (priorityUntil) fait foi
  // dès qu'elle existe, sinon on l'estime depuis l'heure de création de la course.
  const priorityWindowEndsAt = (ride) => ride.priorityUntil ?? (ride.createdAt + PRIORITY_WINDOW_MS);

  // Tant que la Cloud Function n'a pas écrit priorityDrivers (≈1 s après la publication,
  // plus si elle démarre à froid), les règles Firestore refusent TOUTE prise, même d'un
  // chauffeur prioritaire : on grise donc "Je la prends" plutôt que de laisser le
  // chauffeur tomber sur un échec incompréhensible.
  const awaitingServerPriority = (ride) =>
    ride.status === "disponible" && !Array.isArray(ride.priorityDrivers);

  const renderAwaitingClaimBtn = (style) => (
    <button disabled style={{ ...style, opacity: 0.55, cursor: "wait" }} onClick={(e) => e.stopPropagation()}>
      <Timer size={14} style={{ marginRight: 4 }} /> Attribution en cours…
    </button>
  );

  const myPos = myPosition;

  // Regroupe tous les messages par course pour construire la liste des
  // conversations (dernier message, interlocuteur, nombre de non-lus).
  const conversations = useMemo(() => {
    const byRide = {};
    allMyMessages.forEach((m) => {
      if (!byRide[m.rideId]) byRide[m.rideId] = [];
      byRide[m.rideId].push(m);
    });
    return Object.entries(byRide)
      .map(([rideId, msgs]) => {
        const ride = rides.find((r) => r.id === rideId);
        const last = msgs[msgs.length - 1];
        const lastRead = lastReadByRide[rideId] || 0;
        const unread = msgs.filter((m) => m.senderName !== driverName && m.createdAt > lastRead).length;
        const otherParty = ride
          ? (ride.postedBy === driverName ? ride.takenBy || ride.pendingBy : ride.postedBy)
          : "?";
        return { rideId, ride, last, unread, otherParty };
      })
      .filter((c) => c.last)
      .sort((a, b) => b.last.createdAt - a.last.createdAt);
  }, [allMyMessages, rides, lastReadByRide, driverName]);

  const totalUnreadMessages = conversations.reduce((sum, c) => sum + c.unread, 0);

  // Certains comptes créés avant l'ajout de la création automatique de profil
  // n'ont pas de fiche dans /profiles — on les retrouve quand même via les
  // courses postées/prises ou une position déjà partagée, pour que
  // l'administration les voie tous, même les plus anciens.
  const allKnownDriverNames = Array.from(new Set([
    ...Object.keys(profiles),
    ...Object.keys(positions),
    ...rides.map((r) => r.postedBy).filter(Boolean),
    ...rides.map((r) => r.takenBy).filter(Boolean),
  ]));
  // Dans l'administration, on ne garde que les chauffeurs qui ont encore un compte
  // Firebase (un nom qui ne subsiste que dans d'anciennes courses n'est plus un inscrit).
  const normalizeDriverName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const activeDriverSet = authSync?.activeNames ? new Set(authSync.activeNames.map(normalizeDriverName)) : null;
  const adminDriverNames = activeDriverSet
    ? allKnownDriverNames.filter((n) => activeDriverSet.has(normalizeDriverName(n)))
    : allKnownDriverNames;

  // Mes courses = historique complet (listenMyRides) + le flux général (plus frais pour
  // les courses toutes récentes). Le flux général seul s'arrête aux 200 dernières courses
  // de TOUS les chauffeurs, ce qui vidait le calendrier au bout de quelques jours.
  useEffect(() => {
    if (!user || !user.emailVerified) {
      setMyRides([]);
      return undefined;
    }
    return listenMyRides(driverName, setMyRides);
  }, [user, driverName]);

  const myRidesAll = useMemo(() => {
    const byId = new Map();
    myRides.forEach((r) => byId.set(r.id, r));
    rides.forEach((r) => {
      if (r.postedBy === driverName || r.takenBy === driverName) byId.set(r.id, r);
    });
    return [...byId.values()].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  }, [myRides, rides, driverName]);

  // --- Patient (fiche privée rides/{id}/prive/patient) ---
  // Lue seulement pour les courses où j'y ai droit (posteur, demandeur, preneur, admin), et
  // relue quand le posteur la modifie (patientAt) ou que le preneur change.
  const [patientById, setPatientById] = useState({});
  const canSeePatient = (r) => isAdmin || [r.postedBy, r.takenBy, r.pendingBy].includes(driverName);
  const patientKey = (r) => [r.patientAt || 0, r.takenBy || "", r.pendingBy || ""].join("|");
  useEffect(() => {
    const seen = new Set();
    [...rides, ...myRidesAll].forEach((r) => {
      if (seen.has(r.id)) return;
      seen.add(r.id);
      if (!r.hasPatient || !canSeePatient(r)) return;
      const key = patientKey(r);
      if (patientById[r.id]?.key === key) return;
      setPatientById((m) => ({ ...m, [r.id]: { key, loading: true } }));
      getRidePatient(r.id)
        .then((p) => setPatientById((m) => ({ ...m, [r.id]: { key, patient: p?.patient || "", patientTel: p?.patientTel || "" } })))
        .catch(() => setPatientById((m) => ({ ...m, [r.id]: { key, patient: "", patientTel: "" } })));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rides, myRidesAll, driverName, isAdmin]);
  // Patient d'une course : encore dans la fiche (anciennes courses) ou chargé à part.
  const patientOf = (r) => (r.patient || r.patientTel
    ? { patient: r.patient || "", patientTel: r.patientTel || "" }
    : patientById[r.id] || { patient: "", patientTel: "" });

  // Anciennes courses avec le patient en clair dans la fiche (ou dans le bandeau « course
  // modifiée ») : le posteur (ou l'admin) le range dans la fiche privée, une seule
  // tentative par course et par session.
  const migratedPatientIds = useRef(new Set());
  useEffect(() => {
    [...rides, ...myRidesAll, ...(isAdmin ? deletedRides : [])].forEach((r) => {
      if (!rideLeaksPatient(r) || migratedPatientIds.current.has(r.id)) return;
      if (!(isAdmin || (r.postedBy === driverName && !r.deleted))) return;
      migratedPatientIds.current.add(r.id);
      migrateRidePatient(r).catch(() => {});
    });
  }, [rides, myRidesAll, deletedRides, driverName, isAdmin]);

  const myTakenRides = myRidesAll
    .filter((r) => r.takenBy === driverName)
    .filter((r) => !dateFilter || dateKey(r.createdAt) === dateFilter);
  const myEarnings = myTakenRides.reduce((sum, r) => sum + (parseFloat(String(r.tarif).replace(",", ".")) || 0), 0);

  const myPostedRides = myRidesAll
    .filter((r) => r.postedBy === driverName)
    .filter((r) => !dateFilter || dateKey(r.createdAt) === dateFilter);
  const myPostedValue = myPostedRides.reduce((sum, r) => sum + (parseFloat(String(r.tarif).replace(",", ".")) || 0), 0);

  const earningsLabel =
    dateFilter === todayKey(0) ? "aujourd'hui" :
    dateFilter === todayKey(-1) ? "hier" :
    dateFilter ? `le ${dateFilter.split("-").reverse().join("/")}` :
    "au total";

  // Vitesse moyenne estimée pour convertir une distance à vol d'oiseau en temps de trajet.
  // C'est une approximation (pas un vrai calcul d'itinéraire routier) — prévoir une marge.

  // Course(s) que ce chauffeur a en ce moment (prise ou en cours) — affichées
  // en raccourci permanent en haut de l'écran, quel que soit l'onglet/filtre
  // actif, pour ne pas avoir à la rechercher dans une longue liste.
  const myActiveRides = rides
    .filter((r) => r.takenBy === driverName && (r.status === "prise" || r.status === "en_cours"))
    .sort((a, b) => (a.status === b.status ? 0 : a.status === "en_cours" ? -1 : 1));

  const visibleRides = rides
    .filter((r) => {
      if (dateFilter === "week") {
        const { start, end } = thisWeekRange();
        const d = r.date || dateKey(r.createdAt);
        if (d < start || d > end) return false;
      } else if (dateFilter && (r.date || dateKey(r.createdAt)) !== dateFilter) {
        return false;
      }
      if (filter === "dispo") return r.status === "disponible";
      if (filter === "historique") return r.status === "terminee";
      return true;
    })
    .map((r) => ({ ...r, _dist: myPos ? distanceKm(myPos, ridePickupCoords(r)) : null }))
    .filter((r) => {
      // Le rayon ne s'applique qu'aux vues "Disponibles"/"Toutes" — tes propres
      // courses (Mes courses/Historique) restent visibles quelle que soit la distance.
      if ((filter !== "dispo" && filter !== "toutes") || radiusFilter === "all") return true;
      if (!myPos || r._dist == null) return true; // pas de position = pas filtré, pour ne rien cacher par erreur
      return r._dist <= parseFloat(radiusFilter);
    })
    .sort((a, b) => {
      if (a._dist != null && b._dist != null) return a._dist - b._dist;
      if (a._dist != null) return -1;
      if (b._dist != null) return 1;
      return b.createdAt - a.createdAt;
    });

  if (authLoading) {
    return (
      <div className="rp-force-dark" style={styles.pageAuth}>
        <AuthBackdrop />
        <div style={styles.gateCard}>
          <div style={styles.logoBadgeLarge}>
            <Car size={30} color="#1A1206" />
            <span style={styles.logoBeaconLarge} />
          </div>
          <h1 style={styles.gateTitle}>RoulePartner</h1>
        </div>
        <AuthVehicleStrip />
      </div>
    );
  }

  if (!user) {
    if (!splashSeen) {
      return <AuthSplash onChoose={(mode) => { setAuthMode(mode); dismissSplash(); }} />;
    }
    return (
      <div className="rp-force-dark" style={styles.pageAuth}>
        <AuthBackdrop />
        <div style={styles.gateCard}>
          <div style={styles.logoBadgeLarge}>
            <Car size={30} color="#1A1206" />
            <span style={styles.logoBeaconLarge} />
          </div>
          <h1 style={styles.gateTitle}>RoulePartner</h1>
          {bannedNotice ? (
            <p style={{ ...styles.gateSub, color: "#E5484D" }}>
              Ton compte a été suspendu par l'administrateur. Contacte-le si tu penses que c'est une erreur.
            </p>
          ) : (
          <p style={styles.gateSub}>
            Le tableau de bord partagé entre chauffeurs pour redistribuer les
            courses — fini les groupes WhatsApp.
          </p>
          )}

          <div style={{ display: "flex", gap: 8, margin: "20px 0 4px" }}>
            <button
              type="button"
              onClick={() => { setAuthMode("login"); setAuthError(""); setResetSent(false); }}
              style={{ ...styles.tab, flex: 1, ...(authMode === "login" ? styles.tabActive : {}) }}
            >
              Connexion
            </button>
            <button
              type="button"
              onClick={() => { setAuthMode("signup"); setAuthError(""); setResetSent(false); }}
              style={{ ...styles.tab, flex: 1, ...(authMode === "signup" ? styles.tabActive : {}) }}
            >
              Créer un compte
            </button>
          </div>

          <form
            onSubmit={authMode === "signup" ? handleSignUp : handleLogIn}
            style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 12 }}
          >
            {authMode === "signup" && (
              <>
                <input
                  value={authDisplayName}
                  onChange={(e) => setAuthDisplayName(e.target.value)}
                  placeholder="Ton nom ou pseudo"
                  style={styles.input}
                  required
                />
                <input
                  value={authLicense}
                  onChange={(e) => setAuthLicense(e.target.value)}
                  placeholder="Numéro de licence taxi"
                  style={styles.input}
                  required
                />
                <input
                  value={authCommune}
                  onChange={(e) => setAuthCommune(e.target.value)}
                  placeholder="Commune de rattachement"
                  style={styles.input}
                  required
                />
              </>
            )}
            <input
              type="email"
              value={authEmail}
              onChange={(e) => setAuthEmail(e.target.value)}
              placeholder="Adresse email"
              style={styles.input}
              required
              autoComplete="email"
            />
            <PasswordInput
              value={authPassword}
              onChange={(e) => setAuthPassword(e.target.value)}
              placeholder="Mot de passe (6 caractères min.)"
              style={styles.input}
              required
              autoComplete={authMode === "signup" ? "new-password" : "current-password"}
            />
            {authMode === "login" && (
              <button
                type="button"
                onClick={handleForgotPassword}
                disabled={authBusy}
                style={{ background: "none", border: "none", color: "var(--text-muted)", fontSize: 12.5, textAlign: "right", cursor: "pointer", padding: 0, textDecoration: "underline" }}
              >
                Mot de passe oublié ?
              </button>
            )}
            {resetSent && (
              <span style={{ color: "var(--positive-text)", fontSize: 13 }}>
                Si un compte existe avec cet email, un lien de réinitialisation vient d'être envoyé.
              </span>
            )}
            {authError && <span style={{ color: "#E5484D", fontSize: 13 }}>{authError}</span>}
            <button type="submit" style={styles.btnPrimary} disabled={authBusy}>
              {authBusy ? "…" : authMode === "signup" ? "Créer mon compte" : "Se connecter"}
            </button>
          </form>
        </div>
        <AuthVehicleStrip />
      </div>
    );
  }

  if (!user.emailVerified) {
    return (
      <div className="rp-force-dark" style={styles.pageAuth}>
        <AuthBackdrop />
        <div style={styles.gateCard}>
          <div style={styles.logoBadgeLarge}>
            <Car size={30} color="#1A1206" />
            <span style={styles.logoBeaconLarge} />
          </div>
          <h1 style={styles.gateTitle}>RoulePartner</h1>
          <p style={styles.gateSub}>
            Un email de confirmation a été envoyé à <strong>{user.email}</strong>. Clique sur le lien qu'il
            contient : l'appli s'ouvrira toute seule dès que c'est fait.
          </p>
          <p style={styles.gateSub}>
            <strong>Tu ne le trouves pas ?</strong> Regarde dans tes <strong>spams</strong> ou ton dossier
            <strong> courrier indésirable</strong> : il y arrive souvent. Pense à le marquer comme « non spam ».
          </p>
          {authError && <p style={{ color: "#E5484D", fontSize: 13 }}>{authError}</p>}
          {verifyNotice && <p style={{ color: "#30A46C", fontSize: 13 }}>{verifyNotice}</p>}
          <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 20 }}>
            <button
              type="button"
              style={styles.btnPrimary}
              onClick={async () => {
                setAuthError("");
                setVerifyNotice("");
                const refreshed = await reloadUser();
                if (refreshed && !refreshed.emailVerified) {
                  setAuthError("Toujours pas confirmé — vérifie ta boîte mail (et les spams).");
                }
                setUser(refreshed);
              }}
            >
              J'ai confirmé, actualiser
            </button>
            <button
              type="button"
              style={{ ...styles.btnGhost, opacity: resendCooldown > 0 ? 0.5 : 1 }}
              disabled={resendCooldown > 0}
              onClick={async () => {
                setAuthError("");
                setVerifyNotice("");
                try {
                  await resendVerificationEmail();
                  setVerifyNotice(`Email renvoyé à ${user.email}. Regarde aussi dans les spams.`);
                  setResendCooldown(60);
                } catch (e) {
                  console.error("resendVerificationEmail", e);
                  if (e.code === "auth/too-many-requests") {
                    // Firebase bloque les renvois rapprochés (le mail de l'inscription compte).
                    setAuthError("Un email vient déjà de partir. Attends une minute avant d'en redemander un.");
                    setResendCooldown(60);
                  } else if (e.code === "auth/network-request-failed") {
                    setAuthError("Pas de connexion internet. Vérifie ton réseau et réessaie.");
                  } else if (e.code === "auth/user-token-expired" || e.code === "auth/requires-recent-login") {
                    setAuthError("Ta session a expiré : déconnecte-toi, reconnecte-toi, puis réessaie.");
                  } else {
                    setAuthError(`Échec de l'envoi (${e.code || "erreur inconnue"}). Réessaie dans un instant.`);
                  }
                }
              }}
            >
              {resendCooldown > 0 ? `Renvoyer l'email (${resendCooldown} s)` : "Renvoyer l'email"}
            </button>
            <button type="button" style={styles.btnGhost} onClick={() => logOut()}>
              Se déconnecter
            </button>
          </div>
        </div>
        <AuthVehicleStrip />
      </div>
    );
  }

  const viewTabs = [
    { id: "carte", label: "Carte", icon: MapIcon },
    { id: "historique", label: "Historique", icon: History },
    { id: "toutes", label: "Toutes", icon: List },
    ...(isAdmin ? [{ id: "corbeille", label: `Corbeille (${deletedRides.length})`, icon: Trash2 }] : []),
  ];
  const activeViewTab = viewTabs.find((t) => t.id === filter);
  const hasActiveFilters = !!dateFilter || radiusFilter !== "all" || !!activeViewTab;

  // Couleur propre à chaque sens dans "Mes courses" : une course prise (à un autre
  // chauffeur) et une course donnée (postée par moi) doivent se distinguer d'un coup d'œil.
  const myRideRole = (r) => r.takenBy === driverName
    ? { label: "Prise", color: MY_TAKEN_COLOR, icon: Car }
    : { label: "Donnée", color: MY_POSTED_COLOR, icon: Send };

  // Carte compacte utilisée dans la page "Mes courses" (prises ET données) — ouvre la fiche
  // détaillée existante au clic plutôt que de dupliquer toutes ses actions ici.
  const renderMyCourseCard = (r) => {
    const meta = typeMeta(r.type);
    const role = myRideRole(r);
    return (
      <div
        key={r.id}
        style={{ ...styles.card, cursor: "pointer", borderLeft: `4px solid ${role.color}` }}
        onClick={() => { setSelectedRide(r); setShowMyCoursesPanel(false); }}
      >
        <div style={styles.cardHeader}>
          <span style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <span style={{ ...styles.typeTag, background: tintBg(role.color, 0.16), color: role.color }}>
              <role.icon size={12} style={{ marginRight: 4 }} />
              {role.label}
            </span>
            <span style={{ ...styles.typeTag, background: tintBg(meta.color, 0.12), color: meta.color }}>
              <meta.icon size={12} style={{ marginRight: 4 }} />
              {meta.label}
            </span>
          </span>
          <span
            style={{
              ...styles.statusTag,
              color: statusColor(r.status), background: tintBg(statusColor(r.status), 0.14),
            }}
          >
            {r.status === "disponible" ? "Disponible"
              : r.status === "en_attente" ? "En attente"
              : r.status === "en_cours" ? "En cours"
              : r.status === "terminee" ? "Terminée"
              : r.status === "prise" ? "Prise"
              : r.status}
          </span>
        </div>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 10 }}>
          <div style={{ display: "flex", gap: 10, flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 8, flexShrink: 0, padding: "4px 0" }}>
              <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#FFB43A", flexShrink: 0 }} />
              <span style={{ flex: 1, width: 2, minHeight: 16, background: "var(--border-outline)", margin: "3px 0", borderRadius: 1 }} />
              <span style={{ width: 8, height: 8, borderRadius: 2, background: "var(--text-faint)", flexShrink: 0 }} />
            </div>
            <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 14, minWidth: 0, flex: 1 }}>
              <span style={{ fontWeight: 700, fontSize: 15, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cardLocality(r.depart)}</span>
              <span style={{ fontWeight: 600, fontSize: 15, color: "var(--text-tertiary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cardLocality(r.arrivee)}</span>
            </div>
          </div>
          {r.tarif && <span style={styles.tarifTag}>{r.tarif} €{r.forfait ? " · forfait" : ""}</span>}
        </div>
        <div style={styles.metaRow}>
          <span style={styles.metaItem}><Clock size={13} /> {formatRideDate(r.date)} à {r.heure} — {trajetLabel(r.trajet)}</span>
        </div>
      </div>
    );
  };

  // ---- Calendrier "Mes courses" : courses prises + données, rangées par ride.date ----
  const myCalendarRides = myRidesAll.filter((r) => r.date);
  const calRidesByDay = myCalendarRides.reduce((acc, r) => {
    (acc[r.date] = acc[r.date] || []).push(r);
    return acc;
  }, {});
  Object.values(calRidesByDay).forEach((list) =>
    list.sort((a, b) => String(a.heure || "").localeCompare(String(b.heure || "")))
  );

  const calShift = (dir) => {
    if (calPeriod === "jour") setCalAnchor(addDaysKey(calAnchor, dir));
    else if (calPeriod === "semaine") setCalAnchor(addDaysKey(calAnchor, 7 * dir));
    else {
      const d = dateFromKey(calAnchor);
      setCalAnchor(keyFromDate(new Date(d.getFullYear(), d.getMonth() + dir, 1)));
    }
  };

  const calTitle = (() => {
    if (calPeriod === "jour") {
      const d = dateFromKey(calAnchor);
      const label = calAnchor === todayKey(0) ? "Aujourd'hui" : calAnchor === todayKey(1) ? "Demain" : calAnchor === todayKey(-1) ? "Hier" : FRENCH_WEEKDAYS_SHORT[d.getDay()];
      return `${label} ${formatDayMonth(calAnchor)}`;
    }
    if (calPeriod === "semaine") {
      const start = startOfWeekKey(calAnchor);
      return `${formatDayMonth(start)} – ${formatDayMonth(addDaysKey(start, 6))}`;
    }
    const d = dateFromKey(calAnchor);
    return `${FRENCH_MONTHS[d.getMonth()]} ${d.getFullYear()}`;
  })();

  const renderCalRideRow = (r) => {
    const meta = typeMeta(r.type);
    const role = myRideRole(r);
    return (
      <div
        key={r.id}
        onClick={() => { setSelectedRide(r); setShowMyCoursesPanel(false); }}
        style={{
          display: "flex", alignItems: "center", gap: 10, cursor: "pointer",
          background: "var(--bg-screen)", border: "1px solid var(--border-subtle)", borderLeft: `4px solid ${role.color}`,
          borderRadius: 10, padding: "10px 12px",
        }}
      >
        <span className="rp-meter" style={{ fontSize: 15, fontWeight: 800, color: "var(--text-primary)", minWidth: 44 }}>{r.heure || "--:--"}</span>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontWeight: 700, fontSize: 14, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {cardLocality(r.depart)} → {cardLocality(r.arrivee)}
          </div>
          <div style={{ fontSize: 12, color: "var(--text-muted)", marginTop: 2 }}>
            <span style={{ color: role.color, fontWeight: 700 }}>{role.label}</span> · {meta.label}
            {r.status === "terminee" ? " · Terminée" : r.status === "en_cours" ? " · En cours" : r.status === "en_attente" ? " · En attente" : ""}
          </div>
        </div>
        {r.tarif && <span style={styles.tarifTag}>{r.tarif} €{r.forfait ? " · forfait" : ""}</span>}
      </div>
    );
  };

  const renderCalDayList = (key) => {
    const list = calRidesByDay[key] || [];
    return list.length === 0 ? (
      <p style={{ color: "var(--text-faint)", fontSize: 13, margin: "4px 0 0" }}>Aucune course ce jour-là.</p>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>{list.map(renderCalRideRow)}</div>
    );
  };

  const renderMyCoursesCalendar = () => {
    const today = todayKey(0);
    const periodBtn = (id, label) => (
      <button
        key={id}
        onClick={() => { setCalPeriod(id); if (id === "mois") setCalSelectedDay(calAnchor); }}
        style={{
          flex: 1, border: "none", borderRadius: 8, padding: "9px 0", fontSize: 13.5, fontWeight: 700, cursor: "pointer",
          background: calPeriod === id ? "#FFB43A" : "transparent", color: calPeriod === id ? "#1A1206" : "var(--text-tertiary)",
        }}
      >
        {label}
      </button>
    );

    let body;
    if (calPeriod === "jour") {
      body = renderCalDayList(calAnchor);
    } else if (calPeriod === "semaine") {
      const start = startOfWeekKey(calAnchor);
      body = (
        <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
          {Array.from({ length: 7 }, (_, i) => addDaysKey(start, i)).map((key) => {
            const count = (calRidesByDay[key] || []).length;
            return (
              <div key={key}>
                <div style={{ ...styles.myCoursesSectionTitle, color: key === today ? "var(--accent-text)" : "var(--text-muted)", marginBottom: 8 }}>
                  {FRENCH_WEEKDAYS_SHORT[dateFromKey(key).getDay()]} {formatDayMonth(key)}
                  {count > 0 && <span style={{ color: "var(--text-faint)" }}>· {count}</span>}
                </div>
                {count > 0 ? renderCalDayList(key) : <div style={{ height: 1, background: "var(--divider)" }} />}
              </div>
            );
          })}
        </div>
      );
    } else {
      const a = dateFromKey(calAnchor);
      const firstKey = keyFromDate(new Date(a.getFullYear(), a.getMonth(), 1));
      const gridStart = startOfWeekKey(firstKey);
      const daysInMonth = new Date(a.getFullYear(), a.getMonth() + 1, 0).getDate();
      const cellCount = Math.ceil(((dateFromKey(firstKey).getDay() + 6) % 7 + daysInMonth) / 7) * 7;
      body = (
        <>
          <div style={{ display: "grid", gridTemplateColumns: "repeat(7, 1fr)", gap: 4, marginBottom: 16 }}>
            {["L", "M", "M", "J", "V", "S", "D"].map((l, i) => (
              <div key={i} style={{ textAlign: "center", fontSize: 11, fontWeight: 800, color: "var(--text-faint)", paddingBottom: 4 }}>{l}</div>
            ))}
            {Array.from({ length: cellCount }, (_, i) => addDaysKey(gridStart, i)).map((key) => {
              const inMonth = dateFromKey(key).getMonth() === a.getMonth();
              const count = (calRidesByDay[key] || []).length;
              const selected = key === calSelectedDay;
              return (
                <button
                  key={key}
                  onClick={() => setCalSelectedDay(key)}
                  style={{
                    aspectRatio: "1", border: key === today ? "1.5px solid #FFB43A" : "1px solid var(--border-subtle)",
                    borderRadius: 8, cursor: "pointer", padding: 0,
                    background: selected ? "#FFB43A" : "var(--bg-screen)",
                    color: selected ? "#1A1206" : inMonth ? "var(--text-secondary)" : "var(--text-disabled)",
                    display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 3,
                    fontSize: 13.5, fontWeight: 700,
                  }}
                >
                  {dateFromKey(key).getDate()}
                  <span style={{
                    minWidth: 16, height: 16, borderRadius: 8, fontSize: 10, fontWeight: 800, lineHeight: "16px",
                    background: count ? (selected ? "#1A1206" : "#FFB43A") : "transparent",
                    color: selected ? "var(--accent-text)" : "#1A1206",
                  }}>
                    {count || ""}
                  </span>
                </button>
              );
            })}
          </div>
          <div style={styles.myCoursesSectionTitle}>
            {FRENCH_WEEKDAYS_SHORT[dateFromKey(calSelectedDay).getDay()]} {formatDayMonth(calSelectedDay)}
          </div>
          {renderCalDayList(calSelectedDay)}
        </>
      );
    }

    return (
      <>
        <div style={{ display: "flex", gap: 4, background: "var(--surface-card)", borderRadius: 10, padding: 4, marginBottom: 14 }}>
          {periodBtn("jour", "Aujourd'hui")}
          {periodBtn("semaine", "Semaine")}
          {periodBtn("mois", "Mois")}
        </div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 16 }}>
          <button onClick={() => calShift(-1)} style={styles.wizardNavBtn} aria-label="Précédent"><ChevronLeft size={20} /></button>
          <div style={{ textAlign: "center" }}>
            <div style={{ fontWeight: 800, fontSize: 15.5, color: "var(--text-primary)", textTransform: calPeriod === "mois" ? "capitalize" : "none" }}>{calTitle}</div>
            <button
              onClick={() => { setCalAnchor(today); setCalSelectedDay(today); }}
              style={{ background: "none", border: "none", color: "var(--accent-text)", fontSize: 12.5, fontWeight: 700, cursor: "pointer", padding: "2px 0" }}
            >
              Revenir à aujourd'hui
            </button>
          </div>
          <button onClick={() => calShift(1)} style={styles.wizardNavBtn} aria-label="Suivant"><ChevronRight size={20} /></button>
        </div>
        {body}
      </>
    );
  };

  return (
    <div style={styles.page}>
      <style>{`
        /* Barre du bas et bouton + : seul accès à Courses, Messages, Compte et à la
           publication, donc affichés sur toutes les tailles d'écran (tablette, PC compris).
           Sur grand écran, les onglets restent regroupés au centre (le + reste au milieu). */
        .rp-bottom-nav { display: flex; }
        .rp-bottom-spacer { height: 80px; }
        .rp-fab-floating { display: flex !important; }
        @media (min-width: 721px) {
          .rp-bottom-nav { padding-left: calc(50% - 280px) !important; padding-right: calc(50% - 280px) !important; }
        }
        .rp-nav-item { -webkit-tap-highlight-color: transparent; transition: transform 0.12s ease; }
        .rp-nav-item:active { transform: scale(0.92); }
        .rp-fab-floating { -webkit-tap-highlight-color: transparent; transition: transform 0.15s ease, box-shadow 0.15s ease; }
        .rp-fab-floating:active { transform: translateX(-50%) scale(0.92) !important; }
        .rp-bottom-nav.rp-nav-hidden, .rp-fab-floating.rp-nav-hidden { display: none !important; }
      `}</style>

      {/* Fenêtre « Envoyer à » : recherche + liste à cocher, raccourcis de groupes. */}
      {driverPicker && (() => {
        const { sel, allLabel } = driverPicker;
        const q = foldName(driverSearch.trim());
        const setSel = (next) => setDriverPicker({ ...driverPicker, sel: next });
        const close = () => setDriverPicker(null);
        const done = () => { driverPicker.onDone(sel); close(); };
        const canValidate = sel.length > 0 || !!allLabel;
        return (
          <div style={{ ...styles.modalOverlay, zIndex: 260, alignItems: "flex-end", padding: 0 }} onClick={close}>
            <div
              style={{ ...styles.modalCard, maxWidth: 480, borderRadius: "16px 16px 0 0", padding: 20, maxHeight: "88vh", display: "flex", flexDirection: "column", overflow: "hidden" }}
              onClick={(e) => e.stopPropagation()}
            >
              <div style={{ ...styles.modalHeader, marginBottom: 12 }}>
                <h2 style={{ ...styles.modalTitle, margin: 0 }}>
                  Envoyer à{sel.length > 0 && <span style={{ color: "var(--accent-text)" }}> · {sel.length}</span>}
                </h2>
                <button type="button" onClick={close} style={styles.iconBtn}><X size={16} /></button>
              </div>
              {renderDriverSearch(driverSearch, setDriverSearch)}
              {!q && myGroups.length > 0 && (
                <div style={{ marginBottom: 12 }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 700, letterSpacing: 0.3, color: "var(--text-muted)" }}>MES GROUPES</span>
                    <button type="button" onClick={openGroupsManager}
                      style={{ background: "none", border: "none", color: "var(--accent-text)", fontWeight: 700, cursor: "pointer", fontSize: 12.5 }}>
                      Gérer mes groupes ›
                    </button>
                  </div>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {myGroups.map((g) => {
                      const members = groupMembers(g);
                      const active = groupActive(g, sel);
                      return (
                        <button type="button" key={g.id} disabled={!members.length} onClick={() => setSel(toggleGroup(g, sel))}
                          style={{ ...groupChip(active), opacity: members.length ? 1 : 0.5 }}>
                          {active ? <Check size={13} /> : <Users size={13} />} {g.name} ({members.length})
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
              {sel.length > 0 && (groupNameDraft === null ? (
                <button type="button" onClick={() => setGroupNameDraft("")}
                  style={{ background: "none", border: "1.5px dashed var(--border-outline)", borderRadius: 10, padding: "9px 12px", marginBottom: 10, cursor: "pointer", color: "var(--accent-text)", fontWeight: 700, fontSize: 13, display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
                  <Plus size={14} /> Créer un groupe avec ces {sel.length} chauffeur{sel.length > 1 ? "s" : ""}
                </button>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!groupNameDraft.trim()) return;
                    createGroup(groupNameDraft, sel);
                    setGroupNameDraft(null);
                  }}
                  style={{ display: "flex", gap: 6, marginBottom: 10 }}
                >
                  <input autoFocus maxLength={40} style={{ ...styles.input, flex: 1, minWidth: 0, minHeight: 44, padding: "10px 12px", fontSize: 15 }}
                    placeholder="Nom du groupe (ex : Équipe Strasbourg)" value={groupNameDraft}
                    onChange={(e) => setGroupNameDraft(e.target.value)} />
                  <button type="submit" disabled={!groupNameDraft.trim()} style={{ ...styles.btnClaim, opacity: groupNameDraft.trim() ? 1 : 0.5 }}>
                    <Check size={14} />
                  </button>
                  <button type="button" onClick={() => setGroupNameDraft(null)} style={styles.iconBtn}><X size={14} /></button>
                </form>
              ))}
              {renderDriverList(sel, setSel, driverSearch, { flex: 1, minHeight: 120 })}
              <div style={{ display: "flex", gap: 8, paddingTop: 12, borderTop: "1px solid var(--border-outline)", marginTop: 8 }}>
                <button type="button" onClick={close} style={{ ...styles.btnGhost, minHeight: 50 }}>Annuler</button>
                <button
                  type="button"
                  disabled={!canValidate}
                  onClick={done}
                  style={{ ...styles.btnPrimary, flex: 1, minHeight: 50, justifyContent: "center", opacity: canValidate ? 1 : 0.5 }}
                >
                  {sel.length === 0 ? (allLabel ? "Tous les chauffeurs" : "Choisis au moins un chauffeur")
                    : `Valider (${sel.length} chauffeur${sel.length > 1 ? "s" : ""})`}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* Alerte course prioritaire — s'affiche par-dessus n'importe quel écran
          de l'appli (accueil, carte, messages, compte...) sans faire sortir le
          chauffeur de ce qu'il était en train de faire. */}
      {priorityAlert && (() => {
        const r = priorityAlert.ride;
        const meta = typeMeta(r.type);
        const secondsLeft = Math.max(
          0,
          Math.ceil((priorityWindowEndsAt(r) - Date.now()) / 1000)
        );
        const dist = myPos ? distanceKm(myPos, ridePickupCoords(r)) : null;
        return (
          <div style={styles.priorityAlertOverlay}>
            <div style={styles.priorityAlertCard}>
              <div style={styles.priorityAlertTop}>
                <span className="rp-beacon-pulse" style={styles.priorityAlertPill}>
                  {priorityAlert.assigned ? "COURSE POUR TOI" : "COURSE PRIORITAIRE"}
                </span>
                {!priorityAlert.assigned && <span className="rp-meter" style={{ fontSize: 26 }}>{secondsLeft}s</span>}
              </div>

              <p style={styles.priorityAlertSub}>
                {priorityAlert.assigned
                  ? rideAssignees(r).length > 1
                    ? `${r.postedBy} t'envoie cette course, ainsi qu'à ${rideAssignees(r).length - 1} autre${rideAssignees(r).length > 2 ? "s" : ""} — le premier qui accepte l'obtient.`
                    : `${r.postedBy} t'envoie cette course, à toi seul.`
                  : priorityAlert.shared
                  ? "Tu fais partie des chauffeurs les plus proches — le premier qui accepte l'obtient."
                  : "Tu es le chauffeur le plus proche."}
              </p>

              <div style={styles.priorityAlertBody}>
                <span style={{ ...styles.typeTag, background: tintBg(meta.color, 0.12), color: meta.color, marginBottom: 10, display: "inline-flex" }}>
                  {meta.label}
                </span>
                {r.urgent && (
                  <div className="rp-beacon-pulse" style={{ ...styles.urgentBadge, position: "static", marginBottom: 10, display: "inline-flex" }}>
                    <Siren size={12} style={{ marginRight: 4 }} /> URGENT
                  </div>
                )}
                <div style={styles.priorityAlertRoute}>
                  <div><strong>Départ</strong> · {r.depart}</div>
                  <div><strong>Arrivée</strong> · {r.arrivee}</div>
                </div>
                <div style={styles.priorityAlertMeta}>
                  <span><Clock size={12} /> {r.heure}</span>
                  {r.date && <span>{formatRideDate(r.date)}</span>}
                  {dist != null && <span><Navigation size={12} /> à {dist.toFixed(1)} km de toi</span>}
                  {r.tarif && <span className="rp-meter">{Number(r.tarif).toFixed(2)} €</span>}
                </div>
                {r.notes && <p style={styles.notes}>{r.notes}</p>}
              </div>

              {priorityAlert.assigned ? (
                <div style={styles.priorityAlertActions}>
                  <button
                    style={{ ...styles.btnGhost, flex: 1, minHeight: 52, fontSize: 15 }}
                    onClick={() => setPriorityAlert(null)}
                  >
                    Plus tard
                  </button>
                  <button
                    style={{ ...styles.btnGhost, flex: 1, minHeight: 52, fontSize: 15 }}
                    onClick={async () => {
                      await refuseAssigned(r.id);
                      setPriorityAlert(null);
                    }}
                  >
                    Refuser
                  </button>
                  <button
                    style={{ ...styles.btnPrimary, flex: 1, minHeight: 52, fontSize: 15, justifyContent: "center" }}
                    onClick={async () => {
                      await acceptAssigned(r);
                      setPriorityAlert(null);
                    }}
                  >
                    Accepter
                  </button>
                </div>
              ) : (
              <div style={styles.priorityAlertActions}>
                <button
                  style={{ ...styles.btnGhost, flex: 1, minHeight: 52, fontSize: 15 }}
                  onClick={() => setPriorityAlert(null)}
                >
                  Je la laisse
                </button>
                {awaitingServerPriority(rides.find((x) => x.id === r.id) || r)
                  ? renderAwaitingClaimBtn({ ...styles.btnPrimary, flex: 1, minHeight: 52, fontSize: 15, justifyContent: "center" })
                  : (
                    <button
                      style={{ ...styles.btnPrimary, flex: 1, minHeight: 52, fontSize: 15, justifyContent: "center" }}
                      onClick={async () => {
                        await claim(r);
                        setPriorityAlert(null);
                      }}
                    >
                      Je la prends
                    </button>
                  )}
              </div>
              )}
            </div>
          </div>
        );
      })()}

      {claimAlert && (() => {
        const r = claimAlert.ride;
        const remainingMs = r.pendingSince ? CLAIM_CONFIRM_WINDOW_MS - (Date.now() - r.pendingSince) : 0;
        return (
          <div style={styles.claimToast}>
            <div style={styles.claimToastHeader}>
              <span style={styles.claimToastTitle}>
                <Check size={14} style={{ marginRight: 6 }} />
                <strong>{r.pendingBy}</strong>&nbsp;veut prendre ta course
              </span>
              <button onClick={() => setClaimAlert(null)} style={{ background: "none", border: "none", cursor: "pointer", padding: 2 }}>
                <X size={15} color="#8A9099" />
              </button>
            </div>
            <div style={styles.claimToastRoute}>{r.depart} → {r.arrivee}</div>
            <div style={styles.claimToastActions}>
              <button
                style={{ ...styles.btnGhost, flex: 1 }}
                onClick={() => { refuseClaim(r.id); setClaimAlert(null); }}
              >
                Refuser
              </button>
              <button
                style={{ ...styles.btnPrimary, flex: 1, justifyContent: "center" }}
                onClick={() => { confirmClaim(r); setClaimAlert(null); }}
              >
                Confirmer
              </button>
            </div>
            {remainingMs > 0 && (
              <div style={styles.claimToastHint}>
                Confirmation automatique dans {Math.max(0, Math.ceil(remainingMs / 1000))}s si tu ne réponds pas
              </div>
            )}
          </div>
        );
      })()}

      {releaseAlert && (() => {
        const r = releaseAlert.ride;
        return (
          <div style={{ ...styles.claimToast, borderColor: "#E5484D" }}>
            <div style={styles.claimToastHeader}>
              <span style={styles.claimToastTitle}>
                😬 Mince — <strong>&nbsp;{releaseAlert.takenByName}</strong>&nbsp;a relâché ta course
              </span>
              <button onClick={() => setReleaseAlert(null)} style={{ background: "none", border: "none", cursor: "pointer", padding: 2 }}>
                <X size={15} color="#8A9099" />
              </button>
            </div>
            <div style={styles.claimToastRoute}>{r.depart} → {r.arrivee} — elle est de nouveau disponible</div>
          </div>
        );
      })()}

      {pulling && (
        <div style={styles.pullBanner}>
          ↓ Relâche pour actualiser
        </div>
      )}
      <header style={styles.header}>
        <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 0 }}>
          <div style={styles.logoBadge}>
            <Car size={18} color="#1A1206" />
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
            <h1 style={styles.title}>Roule<span style={{ color: "var(--positive-text)" }}>Partner</span></h1>
            <span style={styles.headerSubtitle}>
              {driverName}{profiles[driverName]?.commune ? ` · ${profiles[driverName].commune}` : ""}
            </span>
          </div>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          {isAdmin && (
            <span
              style={styles.onlineDriversBadge}
              title="Chauffeurs en ligne (visible admin uniquement)"
            >
              <Users size={13} />
              {Object.values(positions).filter((p) => p.updatedAt && Date.now() - p.updatedAt < POSITION_FRESH_MS).length}
            </span>
          )}
          <button
            onClick={sharePosition}
            aria-label="Basculer en service / hors service"
            aria-pressed={myPosStatus === "ok"}
            style={{ ...styles.statusPill, ...(myPosStatus === "ok" ? styles.statusPillOn : styles.statusPillOff) }}
          >
            {myPosStatus === "ok" ? "ON" : myPosStatus === "locating" ? "Localisation…" : "OFF"}
            <span style={{
              position: "relative", width: 34, height: 20, borderRadius: 999, flexShrink: 0,
              background: myPosStatus === "ok" ? "#3BD07A" : "var(--border-outline)",
              transition: "background 0.2s",
            }}>
              <span style={{
                position: "absolute", top: 2, left: myPosStatus === "ok" ? 16 : 2,
                width: 16, height: 16, borderRadius: "50%", background: "#fff",
                transition: "left 0.2s", boxShadow: "0 1px 3px rgba(0,0,0,0.4)",
              }} />
            </span>
          </button>
        </div>
      </header>
      {myPosStatus === "denied" && (
        <div style={styles.hintBanner}>Position refusée — vérifie les réglages du navigateur pour recevoir les courses proches de toi.</div>
      )}

      <div style={{ display: "flex", justifyContent: "flex-end", alignItems: "center", gap: 8, padding: "12px 24px 14px" }}>
        <button
          onClick={() => setShowFiltersPanel(true)}
          aria-label="Filtres"
          style={{ ...styles.iconCircleBtn, ...(hasActiveFilters ? styles.iconCircleBtnActive : {}) }}
        >
          <Filter size={17} />
          {hasActiveFilters && <span style={styles.iconCircleDot} />}
        </button>
        <button
          onClick={() => setShowNotifPanel(true)}
          aria-label="Notifications"
          style={styles.iconCircleBtn}
        >
          <Bell size={17} />
        </button>
      </div>

      {myActiveRides.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "0 24px 14px" }}>
          {myActiveRides.map((r) => (
            <div
              key={r.id}
              onClick={() => setSelectedRide(r)}
              style={{
                display: "flex", alignItems: "center", gap: 10, padding: "11px 14px", borderRadius: 12,
                cursor: "pointer", background: r.status === "en_cours" ? "rgba(255,180,58,0.14)" : "rgba(59,208,122,0.12)",
                border: `1px solid ${r.status === "en_cours" ? "#FFB43A" : "#3BD07A"}`,
              }}
            >
              <Car size={18} color={r.status === "en_cours" ? "#FFB43A" : "#3BD07A"} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 11.5, fontWeight: 800, letterSpacing: 0.2, color: r.status === "en_cours" ? "var(--accent-text)" : "var(--positive-text)" }}>
                  {r.status === "en_cours" ? "COURSE EN COURS" : "TA COURSE À PRENDRE EN CHARGE"}
                </div>
                <div style={{ fontSize: 13.5, fontWeight: 700, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {cardLocality(r.depart)} → {cardLocality(r.arrivee)}
                </div>
              </div>
              <ChevronRight size={18} color="#8A9099" />
            </div>
          ))}
        </div>
      )}

      {showFiltersPanel && (
        <div style={styles.modalOverlay} onClick={() => setShowFiltersPanel(false)}>
          <div style={{ ...styles.modalCard, maxWidth: 340 }} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHeader}>
              <h2 style={styles.modalTitle}>Filtres</h2>
              <button onClick={() => setShowFiltersPanel(false)} style={styles.iconBtn}><X size={16} /></button>
            </div>

            <div style={styles.sectionLabel}>Date</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 6 }}>
              <button
                onClick={() => setDateFilter(dateFilter === todayKey(0) ? "" : todayKey(0))}
                style={{ ...styles.togglePill, borderColor: dateFilter === todayKey(0) ? "#FFB43A" : "var(--border-outline)", background: dateFilter === todayKey(0) ? "#FFB43A" : "transparent", color: dateFilter === todayKey(0) ? "#1A1206" : "var(--text-tertiary)" }}
              >
                Aujourd'hui
              </button>
              <button
                onClick={() => setDateFilter(dateFilter === todayKey(1) ? "" : todayKey(1))}
                style={{ ...styles.togglePill, borderColor: dateFilter === todayKey(1) ? "#FFB43A" : "var(--border-outline)", background: dateFilter === todayKey(1) ? "#FFB43A" : "transparent", color: dateFilter === todayKey(1) ? "#1A1206" : "var(--text-tertiary)" }}
              >
                Demain
              </button>
              <button
                onClick={() => setDateFilter(dateFilter === "week" ? "" : "week")}
                style={{ ...styles.togglePill, borderColor: dateFilter === "week" ? "#FFB43A" : "var(--border-outline)", background: dateFilter === "week" ? "#FFB43A" : "transparent", color: dateFilter === "week" ? "#1A1206" : "var(--text-tertiary)" }}
              >
                Cette semaine
              </button>
              <label style={styles.fieldLabel}>
                Autre date (courses futures ou passées)
                <input
                  type="date"
                  lang="fr-FR"
                  value={dateFilter}
                  onChange={(e) => { setDateFilter(e.target.value); }}
                  style={styles.input}
                />
              </label>
              {dateFilter && (
                <button onClick={() => setDateFilter("")} style={styles.btnGhost}>
                  Effacer le filtre de date
                </button>
              )}
            </div>

            <div style={styles.sectionDivider} />
            <div style={styles.sectionLabel}>Rayon</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 6 }}>
              <p style={{ color: "var(--text-muted)", fontSize: 12.5, margin: "0 0 2px" }}>
                Ne montrer que les courses dans ce rayon autour de toi (nécessite d'être "en service").
              </p>
              {["15", "30", "50", "100", "all"].map((v) => (
                <button
                  key={v}
                  onClick={() => updateRadiusFilter(v)}
                  style={{
                    ...styles.togglePill, width: "100%", justifyContent: "flex-start",
                    borderColor: radiusFilter === v ? "#FFB43A" : "var(--border-outline)",
                    color: radiusFilter === v ? "#1A1206" : "var(--text-tertiary)",
                    background: radiusFilter === v ? "#FFB43A" : "transparent",
                  }}
                >
                  {v === "all" ? "Toute distance" : `Rayon de ${v} km`}
                </button>
              ))}
            </div>

            <div style={styles.sectionDivider} />
            <div style={styles.sectionLabel}>Vue</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {viewTabs.map((t) => (
                <button
                  key={t.id}
                  onClick={() => { setFilter(filter === t.id ? "dispo" : t.id); setShowFiltersPanel(false); }}
                  style={{
                    ...styles.togglePill, width: "100%", justifyContent: "flex-start", gap: 8,
                    borderColor: filter === t.id ? "#FFB43A" : "var(--border-outline)",
                    color: filter === t.id ? "#1A1206" : "var(--text-tertiary)",
                    background: filter === t.id ? "#FFB43A" : "transparent",
                  }}
                >
                  <t.icon size={14} /> {t.label}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {showNotifPanel && (
        <div style={styles.modalOverlay} onClick={() => setShowNotifPanel(false)}>
          <div style={{ ...styles.modalCard, maxWidth: 320 }} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHeader}>
              <h2 style={{ ...styles.modalTitle, display: "flex", alignItems: "center", gap: 8 }}><Bell size={18} /> Notifications</h2>
              <button onClick={() => setShowNotifPanel(false)} style={styles.iconBtn}><X size={16} /></button>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 13.5, lineHeight: 1.5 }}>
              Rien pour l'instant — cet espace accueillera bientôt les notifications de l'appli.
            </p>
          </div>
        </div>
      )}

      {!myPos && (
        <div style={styles.hintBanner}>
          Mets-toi en service pour trier les courses par proximité et profiter
          de la priorité "plus proche".
        </div>
      )}

      {error && (
        <div style={styles.errorBanner}>
          {error}
          <button onClick={() => setError("")} style={{ background: "none", border: "none", cursor: "pointer" }}>
            <X size={14} color="#F2F4F7" />
          </button>
        </div>
      )}

      {showForm && (
        <div style={styles.wizardOverlay}>
          <form
            onSubmit={handlePost}
            onKeyDown={(e) => {
              // Empêche la soumission implicite du navigateur (touche Entrée, ou "OK"/"Terminé"
              // du clavier mobile sur un champ heure/date) qui publierait la course en sautant
              // les étapes suivantes du parcours — seul le bouton "Publier" doit soumettre.
              if (e.key === "Enter" && e.target.tagName !== "TEXTAREA") {
                e.preventDefault();
              }
            }}
            style={styles.wizardForm}
          >
            <div style={styles.wizardHeader}>
              <button
                type="button"
                onClick={() => {
                  if (formStep === 1) {
                    setShowForm(false);
                    setEditingId(null);
                    setForm(emptyForm);
                    editOriginalTarifInputs.current = null;
                  } else {
                    setFormStep(formStep - 1);
                  }
                }}
                style={styles.wizardNavBtn}
                aria-label={formStep === 1 ? "Fermer" : "Étape précédente"}
              >
                {formStep === 1 ? <X size={20} /> : <ChevronLeft size={20} />}
              </button>
              <div style={{ flex: 1 }}>
                <div style={styles.wizardStepLabel}>Étape {formStep}/4</div>
                <div style={styles.wizardStepDots}>
                  {[1, 2, 3, 4].map((s) => (
                    <span key={s} style={{ ...styles.wizardStepDot, ...(s <= formStep ? styles.wizardStepDotActive : {}) }} />
                  ))}
                </div>
              </div>
              <button
                type="button"
                onClick={() => { setShowForm(false); setEditingId(null); setForm(emptyForm); setSendToDrivers([]); editOriginalTarifInputs.current = null; }}
                style={styles.wizardNavBtn}
                aria-label="Annuler"
              >
                <X size={20} />
              </button>
            </div>

            <div style={styles.wizardBody} ref={wizBodyRef}>
              {formStep === 1 && (
                <>
                  <h2 style={styles.wizardTitle}>Quel type de course ?</h2>
                  <p style={styles.wizardSubtitle}>Choisis la catégorie, puis renseigne le trajet.</p>
                  <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 8, marginBottom: 24 }}>
                    {TYPES.map((t) => (
                      <button
                        type="button"
                        key={t.id}
                        onClick={() => setForm({ ...form, type: t.id })}
                        style={{
                          display: "flex", flexDirection: "column", alignItems: "center", gap: 7,
                          background: form.type === t.id ? tintBg(t.color, 0.12) : "var(--surface-card)",
                          border: `1.5px solid ${form.type === t.id ? t.color : "var(--border-subtle)"}`,
                          borderRadius: 13, padding: "12px 5px", cursor: "pointer", textAlign: "center", minHeight: 82,
                          position: "relative",
                        }}
                      >
                        {form.type === t.id && (
                          <Check size={13} color={t.color} style={{ position: "absolute", top: 6, right: 6 }} />
                        )}
                        <span style={{
                          width: 32, height: 32, borderRadius: 9, flexShrink: 0,
                          background: tintBg(t.color, 0.15),
                          display: "flex", alignItems: "center", justifyContent: "center",
                        }}>
                          <t.icon size={17} color={t.color} />
                        </span>
                        <span style={{ fontSize: 11.5, fontWeight: 700, color: "var(--text-primary)", lineHeight: 1.2 }}>{t.label}</span>
                      </button>
                    ))}
                  </div>

                  <div style={styles.formLabel}>Trajet</div>
                  <div style={styles.routeCard}>
                    <div style={{ position: "relative" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "20px 46px 20px 16px", borderBottom: "1px solid var(--border-subtle)" }}>
                        <span style={{ width: 11, height: 11, borderRadius: "50%", background: "#FFB43A", flexShrink: 0 }} />
                        <input
                          style={{ ...styles.routeRowInput, fontSize: 17.5, fontWeight: 700 }}
                          placeholder="Adresse de départ"
                          value={form.depart}
                          onChange={(e) => {
                            setForm({ ...form, depart: e.target.value });
                            setActiveField("depart");
                            setSuggestionActiveIndex(-1);
                            searchAddress(e.target.value, setDepartSuggestions);
                          }}
                          onFocus={() => { setActiveField("depart"); setSuggestionActiveIndex(-1); }}
                          onBlur={() => setTimeout(() => setActiveField((f) => (f === "depart" ? null : f)), 120)}
                          onKeyDown={(e) => handleAddressKeyDown("depart", e)}
                          required
                        />
                      </div>
                      {renderAddressSuggestions("depart")}
                    </div>
                    <div style={{ position: "relative" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 12, padding: "20px 46px 20px 16px" }}>
                        <span style={{ width: 11, height: 11, borderRadius: 3, background: "var(--text-faint)", flexShrink: 0 }} />
                        <input
                          style={{ ...styles.routeRowInput, fontSize: 17.5, fontWeight: 700 }}
                          placeholder="Adresse d'arrivée"
                          value={form.arrivee}
                          onChange={(e) => {
                            setForm({ ...form, arrivee: e.target.value });
                            setActiveField("arrivee");
                            setSuggestionActiveIndex(-1);
                            searchAddress(e.target.value, setArriveeSuggestions, debounceRefArrivee);
                          }}
                          onFocus={() => { setActiveField("arrivee"); setSuggestionActiveIndex(-1); }}
                          onBlur={() => setTimeout(() => setActiveField((f) => (f === "arrivee" ? null : f)), 120)}
                          onKeyDown={(e) => handleAddressKeyDown("arrivee", e)}
                          required
                        />
                      </div>
                      {renderAddressSuggestions("arrivee")}
                    </div>
                    <button type="button" onClick={swapDepartArrivee} style={styles.swapBtn} aria-label="Inverser départ et arrivée" title="Inverser départ et arrivée">
                      ⇅
                    </button>
                  </div>
                </>
              )}

              {formStep === 2 && (
                <>
                  <h2 style={styles.wizardTitle}>Aller, retour ou aller-retour ?</h2>
                  <p style={styles.wizardSubtitle}>Précise ensuite quand a lieu la prise en charge.</p>

                  <div style={{ ...styles.formRow, marginBottom: form.trajet === "allerRetour" ? 16 : 26 }}>
                    {TRAJET_TYPES.map((t) => (
                      <button
                        type="button"
                        key={t.id}
                        onClick={() => setForm({ ...form, trajet: t.id })}
                        style={{
                          ...styles.typeChip, flex: 1,
                          color: form.trajet === t.id ? "#1A1206" : "var(--text-tertiary)",
                          background: form.trajet === t.id ? "#FFB43A" : "var(--surface-tile)",
                        }}
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                  {form.trajet === "allerRetour" && (
                    <label style={{ ...styles.formLabel, marginBottom: 26 }}>
                      Heure de prise en charge retour (optionnel)
                      <input style={styles.input} type="time" value={form.heureRetour}
                        onChange={(e) => setForm({ ...form, heureRetour: e.target.value })} />
                    </label>
                  )}

                  <div style={styles.wizardSectionTitle}>Quand a lieu la prise en charge ?</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div>
                      <button
                        type="button"
                        onClick={() => { setPickupMode("now"); setForm({ ...form, date: todayKey(0), heure: timePlusMinutes(0) }); }}
                        style={{ ...styles.wizardModeBtn, ...(pickupMode === "now" ? styles.wizardModeBtnActive : {}) }}
                      >
                        Maintenant (patient prêt)
                      </button>
                      {pickupMode === "now" && (
                        <p style={{ fontSize: 13, color: "var(--text-muted)", margin: "8px 2px 0" }}>
                          Prise en charge immédiate — {form.heure}.
                        </p>
                      )}
                    </div>
                    <div>
                      <button
                        type="button"
                        onClick={() => { setPickupMode("time"); setForm((f) => ({ ...f, date: f.date || todayKey(0) })); }}
                        style={{ ...styles.wizardModeBtn, ...(pickupMode === "time" ? styles.wizardModeBtnActive : {}) }}
                      >
                        Choisir l'heure
                      </button>
                      {pickupMode === "time" && (
                        <input
                          style={{ ...styles.input, width: "100%", marginTop: 10 }}
                          type="time" value={form.heure}
                          onChange={(e) => setForm({ ...form, heure: e.target.value })}
                          required autoFocus
                        />
                      )}
                    </div>
                    <div>
                      <button
                        type="button"
                        onClick={() => setPickupMode("datetime")}
                        style={{ ...styles.wizardModeBtn, ...(pickupMode === "datetime" ? styles.wizardModeBtnActive : {}) }}
                      >
                        Date et heure
                      </button>
                      {pickupMode === "datetime" && (
                        <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
                          <input style={{ ...styles.input, flex: 1 }} type="date" lang="fr-FR" value={form.date}
                            onChange={(e) => setForm({ ...form, date: e.target.value })} required />
                          <input style={{ ...styles.input, flex: 1 }} type="time" value={form.heure}
                            onChange={(e) => setForm({ ...form, heure: e.target.value })} required />
                        </div>
                      )}
                    </div>
                  </div>

                  {/* Publication express : départ, arrivée et heure suffisent. Le reste
                      (patient, notes, pièces jointes) est facultatif et se complète après
                      via "Modifier" si besoin. Pas en mode modification. */}
                  {!editingId && form.heure && (
                    <div style={styles.expressBox}>
                      <div style={{ fontSize: 14, color: "var(--text-tertiary)", marginBottom: 10 }}>
                        Pressé ? Publie tout de suite — patient, notes et documents sont facultatifs.
                        {form.tarif && !calculatingTarif && <> Tarif calculé : <strong style={{ color: "var(--text-primary)" }}>{form.tarif} €</strong>.</>}
                      </div>
                      <div style={{ marginBottom: 10 }}>
                        {renderDriverPicker(sendToDrivers, setSendToDrivers, { allLabel: "Envoyer à tous les chauffeurs" })}
                      </div>
                      <button
                        type="button"
                        disabled={calculatingTarif}
                        onClick={submitRide}
                        style={{ ...styles.btnPrimaryAction, opacity: calculatingTarif ? 0.6 : 1 }}
                      >
                        <Send size={18} /> {calculatingTarif ? "Calcul du tarif…" : sendToDrivers.length ? sendToLabel : "Publier maintenant"}
                      </button>
                    </div>
                  )}
                </>
              )}

              {formStep === 3 && (
                <>
                  <h2 style={styles.wizardTitle}>Détails de la course</h2>
                  <p style={styles.wizardSubtitle}>Renseigne le patient et les pièces jointes si besoin.</p>

                  <label style={styles.formLabel}>
                    Nom de la personne transportée (optionnel)
                    <input style={styles.input} placeholder="Ex: Jean Dupont" value={form.patient}
                      onChange={(e) => setForm({ ...form, patient: e.target.value })} />
                  </label>
                  <label style={{ ...styles.formLabel, marginTop: 14 }}>
                    Téléphone patient (optionnel)
                    <input style={styles.input} placeholder="Ex: 06 12 34 56 78" value={form.patientTel}
                      onChange={(e) => setForm({ ...form, patientTel: e.target.value })} />
                  </label>
                  <label style={{ ...styles.formLabel, marginTop: 14 }}>
                    Notes
                    <textarea style={{ ...styles.input, width: "100%", minHeight: 60 }}
                      placeholder="Brancard, fauteuil roulant, code d'accès..." value={form.notes}
                      onChange={(e) => setForm({ ...form, notes: e.target.value })} />
                  </label>

                  <div style={{ ...styles.formRow, marginTop: 16 }}>
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, urgent: !form.urgent })}
                      style={{
                        ...styles.togglePill,
                        borderColor: form.urgent ? "#E5484D" : "var(--border-outline)",
                        color: form.urgent ? "#fff" : "var(--text-tertiary)",
                        background: form.urgent ? "#E5484D" : "transparent",
                      }}
                    >
                      <Siren size={17} /> Urgent
                    </button>
                    <button
                      type="button"
                      onClick={() => setForm({ ...form, tpmr: !form.tpmr })}
                      style={{
                        ...styles.togglePill,
                        borderColor: form.tpmr ? "#8FB3F5" : "var(--border-outline)",
                        color: form.tpmr ? "#fff" : "var(--text-tertiary)",
                        background: form.tpmr ? "#8FB3F5" : "transparent",
                      }}
                    >
                      TPMR
                    </button>
                  </div>

                  <div style={styles.sectionDivider} />
                  <div style={{ ...styles.sectionLabel, marginTop: 18 }}>Pièces jointes</div>

                  <div style={{ ...styles.formLabel, marginTop: 10 }}>
                    Photo du bon de transport (optionnel)
                    <input
                      ref={photoInputRef}
                      type="file"
                      accept="image/*"
                      capture="environment"
                      onChange={handlePhotoChange}
                      style={{ display: "none" }}
                    />
                    <input
                      ref={photoLibraryInputRef}
                      type="file"
                      accept="image/*"
                      onChange={handlePhotoChange}
                      style={{ display: "none" }}
                    />
                    <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                      <button type="button" onClick={() => photoInputRef.current?.click()} style={{ ...styles.btnGhost, flex: 1 }}>
                        {form.photo ? "Reprendre une photo" : "Prendre une photo"}
                      </button>
                      <button type="button" onClick={() => photoLibraryInputRef.current?.click()} style={{ ...styles.btnGhost, flex: 1 }}>
                        Photothèque
                      </button>
                    </div>
                  </div>
                  {form.photo && (
                    <div style={{ position: "relative", display: "inline-block", marginTop: 8 }}>
                      <img src={form.photo} alt="Bon de transport" style={styles.photoPreview} />
                      <button
                        type="button"
                        onClick={() => setForm({ ...form, photo: null })}
                        style={styles.photoRemoveBtn}
                        title="Retirer la photo"
                      >
                        <X size={14} />
                      </button>
                    </div>
                  )}
                  <label style={{ ...styles.formLabel, marginTop: 14 }}>
                    Bon de transport en PDF (optionnel — visible seulement une fois la course prise)
                    <input
                      ref={documentInputRef}
                      type="file"
                      accept="application/pdf"
                      onChange={handleDocumentChange}
                      style={{ display: "none" }}
                    />
                    <button type="button" onClick={() => documentInputRef.current?.click()} style={styles.btnGhost}>
                      {form.document ? "Changer le PDF" : "Joindre un PDF"}
                    </button>
                  </label>
                  {form.document && (
                    <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "var(--text-muted)", marginTop: 8 }}>
                      <FileText size={14} /> {form.documentName || "bon-de-transport.pdf"}
                      <button
                        type="button"
                        onClick={() => setForm({ ...form, document: null, documentName: "" })}
                        style={styles.iconBtn}
                        title="Retirer le PDF"
                      >
                        <X size={13} />
                      </button>
                    </div>
                  )}
                </>
              )}

              {formStep === 4 && (
                <>
                  <h2 style={styles.wizardTitle}>Résumé et confirmation</h2>
                  <p style={styles.wizardSubtitle}>Vérifie les informations avant de publier.</p>
                  {editingId && editOriginalRideRef.current && editOriginalRideRef.current.status !== "disponible" && (
                    <div style={styles.pendingBanner}>
                      Cette course est déjà acceptée : le chauffeur sera prévenu de tes modifications et pourra la relâcher si elles ne lui conviennent pas.
                    </div>
                  )}

                  <div style={styles.wizardSummaryCard}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 12 }}>
                      <span style={{ ...styles.typeTag, background: tintBg(typeMeta(form.type).color, 0.12), color: typeMeta(form.type).color }}>
                        {(() => { const Icon = typeMeta(form.type).icon; return <Icon size={12} style={{ marginRight: 4 }} />; })()}
                        {typeMeta(form.type).label}
                      </span>
                      <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{trajetLabel(form.trajet)}</span>
                    </div>
                    <div style={{ display: "flex", gap: 14, marginBottom: 14 }}>
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 10, flexShrink: 0, padding: "5px 0" }}>
                        <span style={{ width: 10, height: 10, borderRadius: "50%", background: "#FFB43A", flexShrink: 0 }} />
                        <span style={{ flex: 1, width: 2, minHeight: 20, background: "var(--border-outline)", margin: "4px 0", borderRadius: 1 }} />
                        <span style={{ width: 10, height: 10, borderRadius: 3, background: "var(--text-faint)", flexShrink: 0 }} />
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 18, flex: 1, minWidth: 0 }}>
                        <span style={{ fontWeight: 700, fontSize: 16.5, color: "var(--text-primary)" }}>{form.depart || "—"}</span>
                        <span style={{ fontWeight: 600, fontSize: 16.5, color: "var(--text-tertiary)" }}>{form.arrivee || "—"}</span>
                      </div>
                    </div>
                    <div style={{ fontSize: 13, color: "var(--text-muted)", marginBottom: 14 }}>
                      {formatRideDate(form.date)} à {form.heure || "—"}
                      {form.trajet === "allerRetour" && form.heureRetour && ` · retour ${form.heureRetour}`}
                    </div>

                    {form.type === "taxi" ? (
                      <>
                        <label style={styles.checkboxRow}>
                          <input type="checkbox" checked={form.majorationNuitWeekend}
                            onChange={(e) => setForm({ ...form, majorationNuitWeekend: e.target.checked })} />
                          Nuit/dimanche/férié (+50 %) — détecté automatiquement
                        </label>
                        <label style={{ ...styles.checkboxRow, marginTop: 8 }} title="Marseille, Paris, Nice, Toulouse, Lyon, Strasbourg, Montpellier, Rennes, Bordeaux, Lille, Grenoble, Nantes, départements 92/93/94, ou CMCO/Clinique du Ried (Schiltigheim) et UGECAM (Illkirch) — coche-la toi-même pour un autre établissement limitrophe non détecté">
                          <input type="checkbox" checked={form.grandeVille}
                            onChange={(e) => setForm({ ...form, grandeVille: e.target.checked })} />
                          Forfait grande ville (+15 €) — détecté automatiquement
                        </label>
                        <label style={{ ...styles.checkboxRow, marginTop: 8 }} title="Hospitalisation, chimio, radiothérapie, dialyse... dont l'aller ou le retour se fait à vide">
                          <input type="checkbox" checked={form.retourAVide}
                            onChange={(e) => setForm({ ...form, retourAVide: e.target.checked })} />
                          Retour à vide (hospitalisation/dialyse)
                        </label>
                        {renderDistanceCheck()}
                        <div style={{ padding: "18px 16px", borderRadius: 14, background: "var(--surface-tile)", display: "flex", alignItems: "center", justifyContent: "center", marginTop: 12 }}>
                          <span style={{ fontFamily: "'Manrope', sans-serif", fontSize: 30, fontWeight: 800, letterSpacing: "-0.02em", color: "var(--text-primary)" }}>
                            {calculatingTarif ? "…" : form.tarif ? `${form.tarif} €` : "—"}
                          </span>
                        </div>
                        <div style={{ textAlign: "center", marginTop: 8 }}>
                          <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, fontWeight: 600, color: calculatingTarif ? "var(--accent-text)" : "var(--text-muted)" }}>
                            {calculatingTarif ? "calcul en cours…" : "grille CPAM · calculé automatiquement"}
                          </span>
                        </div>
                      </>
                    ) : form.type === "taxi_payant" ? (() => {
                      const ar = form.trajet === "allerRetour";
                      const lettre = form.tarifLettre || (ar ? (form.payantNuit ? "B" : "A") : (form.payantNuit ? "D" : "C"));
                      const stepper = (label, key, min, hint) => (
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginTop: 8 }}>
                          <span style={{ fontSize: 14, color: "var(--text-tertiary)" }}>
                            {label}{hint && <span style={{ display: "block", fontSize: 11.5, color: "var(--text-muted)" }}>{hint}</span>}
                          </span>
                          <span style={{ display: "flex", alignItems: "center", gap: 8 }}>
                            <button type="button" style={styles.iconBtn} aria-label={`Moins — ${label}`}
                              onClick={() => setForm({ ...form, [key]: Math.max(min, (Number(form[key]) || 0) - (key === "attenteMin" ? 5 : 1)) })}>−</button>
                            <strong style={{ minWidth: 42, textAlign: "center" }}>{form[key] || 0}{key === "attenteMin" ? " min" : ""}</strong>
                            <button type="button" style={styles.iconBtn} aria-label={`Plus — ${label}`}
                              onClick={() => setForm({ ...form, [key]: (Number(form[key]) || 0) + (key === "attenteMin" ? 5 : 1) })}>+</button>
                          </span>
                        </div>
                      );
                      const modeBtn = (active) => ({
                        flex: 1, minHeight: 40, borderRadius: 10, cursor: "pointer", fontWeight: 700, fontSize: 13.5,
                        border: `1.5px solid ${active ? "#FFB43A" : "var(--border-outline)"}`,
                        background: active ? "#FFB43A" : "transparent", color: active ? "#1A1206" : "var(--text-tertiary)",
                      });
                      const modeSwitch = (
                        <div style={{ display: "flex", gap: 8, marginBottom: 12 }} role="group" aria-label="Mode de tarif">
                          <button type="button" style={modeBtn(!form.forfait)} onClick={() => setForm({ ...form, forfait: false })}>
                            Tarif compteur
                          </button>
                          <button type="button" style={modeBtn(form.forfait)} onClick={() => setForm({ ...form, forfait: true, tarifLettre: "" })}>
                            Forfait (prix libre)
                          </button>
                        </div>
                      );
                      if (form.forfait) {
                        return (
                          <>
                            {modeSwitch}
                            <label style={styles.formLabel}>
                              Prix du forfait (€)
                              <input
                                style={{ ...styles.input, width: "100%", fontSize: 24, fontWeight: 800, textAlign: "center" }}
                                inputMode="decimal" placeholder="Ex : 60" value={form.tarif}
                                onChange={(e) => setForm({ ...form, tarif: e.target.value })}
                              />
                              <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 400 }}>
                                Prix convenu avec le client, sans calcul au compteur.
                              </span>
                            </label>
                          </>
                        );
                      }
                      return (
                        <>
                          {modeSwitch}
                          <label style={styles.checkboxRow}>
                            <input type="checkbox" checked={form.payantNuit}
                              onChange={(e) => setForm({ ...form, payantNuit: e.target.checked })} />
                            Nuit (19h-7h), dimanche ou férié — détecté automatiquement
                          </label>
                          {stepper("Passagers", "passagers", 1, "+4 € par passager à partir du 5e")}
                          {stepper("Bagages volumineux", "bagages", 0, "+2 € par bagage qui ne tient pas sur les genoux")}
                          {ar && stepper("Attente sur place", "attenteMin", 0, `${TAXI_PAYANT_HEURE_ATTENTE.toFixed(2).replace(".", ",")} €/h`)}
                          {renderDistanceCheck()}
                          <div style={{ padding: "14px 16px", borderRadius: 14, background: "var(--surface-tile)", marginTop: 12, display: "flex", flexDirection: "column", alignItems: "center", gap: 4 }}>
                            <input
                              aria-label="Tarif de la course (€)"
                              inputMode="decimal"
                              value={calculatingTarif ? "…" : form.tarif}
                              onChange={(e) => setForm({ ...form, tarif: e.target.value })}
                              placeholder="—"
                              style={{ fontFamily: "'Manrope', sans-serif", fontSize: 30, fontWeight: 800, letterSpacing: "-0.02em", color: "var(--text-primary)", background: "transparent", border: "none", textAlign: "center", width: "100%", outline: "none" }}
                            />
                            <span style={{ fontFamily: "'IBM Plex Mono', monospace", fontSize: 11, fontWeight: 600, color: calculatingTarif ? "var(--accent-text)" : "var(--text-muted)", textAlign: "center" }}>
                              {calculatingTarif ? "calcul en cours…"
                                : `tarif ${lettre} · ${TAXI_PAYANT_KM_RATES[lettre].toFixed(2).replace(".", ",")} €/km${ar ? " × aller + retour" : ""} · prise en charge ${TAXI_PAYANT_PEC.toFixed(2).replace(".", ",")} €`}
                            </span>
                            <span style={{ fontSize: 11, color: "var(--text-muted)", textAlign: "center" }}>
                              Tarifs préfectoraux Bas-Rhin 2026 · modifiable à la main
                            </span>
                          </div>
                        </>
                      );
                    })() : (
                      <label style={styles.formLabel}>
                        Tarif estimé (€)
                        <input style={{ ...styles.input, width: "100%" }} placeholder="Ex: 65" value={form.tarif}
                          onChange={(e) => setForm({ ...form, tarif: e.target.value })} />
                      </label>
                    )}
                  </div>

                  {!editingId && (
                    <div style={{ ...styles.formLabel, marginTop: 16 }}>
                      Envoyer à
                      {renderDriverPicker(sendToDrivers, setSendToDrivers, { allLabel: "Tous les chauffeurs (publication normale)" })}
                      {sendToDrivers.length > 0 && (
                        <span style={{ fontSize: 12, color: "var(--text-muted)", fontWeight: 500 }}>
                          {sendToDrivers.length > 1
                            ? `Seuls ces ${sendToDrivers.length} chauffeurs verront cette course — le premier qui l'accepte l'obtient.`
                            : `Seul ${sendToDrivers[0]} verra cette course et pourra l'accepter ou la refuser.`}
                        </span>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>

            <div style={styles.wizardFooter}>
              {formStep < 4 ? (
                <>
                  <button
                    type="button"
                    onClick={() => { setShowForm(false); setEditingId(null); setForm(emptyForm); setSendToDrivers([]); editOriginalTarifInputs.current = null; }}
                    style={{ ...styles.btnGhost, minHeight: 52, fontSize: 15 }}
                  >
                    Annuler
                  </button>
                  {(() => {
                    const isBlocked = formStep === 1 ? (!form.depart || !form.arrivee) : formStep === 2 ? !form.heure : false;
                    return (
                      <button
                        type="button"
                        disabled={isBlocked}
                        onClick={() => {
                          const next = formStep + 1;
                          if (next === 4) step3EnteredAtRef.current = Date.now();
                          setFormStep(next);
                        }}
                        style={{
                          ...styles.btnPrimary, flex: 1, minHeight: 52, fontSize: 16, justifyContent: "center",
                          opacity: isBlocked ? 0.5 : 1,
                          cursor: isBlocked ? "not-allowed" : "pointer",
                        }}
                      >
                        Continuer
                      </button>
                    );
                  })()}
                </>
              ) : (
                <>
                  <button type="button" onClick={() => setFormStep(3)} style={{ ...styles.btnGhost, minHeight: 52, fontSize: 15 }}>
                    Retour
                  </button>
                  <button type="submit" style={{ ...styles.btnPrimary, flex: 1, minHeight: 52, fontSize: 16, justifyContent: "center" }}>
                    {editingId ? "Enregistrer les modifications" : sendToDrivers.length ? sendToLabel : "Publier la course"}
                  </button>
                </>
              )}
            </div>
          </form>
        </div>
      )}

      {filter === "carte" ? (
        <main style={{ padding: "0 24px" }}>
          <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 6 }}>
            {mapDrivers.length === 0
              ? "Aucun chauffeur ne partage sa position pour l'instant."
              : `${mapDrivers.length} chauffeur${mapDrivers.length > 1 ? "s" : ""} visible${mapDrivers.length > 1 ? "s" : ""} (position partagée il y a moins de 15 min)${radiusFilter !== "all" && myPosForMap ? `, dans un rayon de ${radiusFilter} km` : ""}.`}
          </p>
          <p style={{ color: "var(--text-faint)", fontSize: 12, marginBottom: 12, display: "flex", gap: 14, alignItems: "center" }}>
            <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 7, height: 7, borderRadius: "50%", background: "#3BD07A", display: "inline-block" }} /> Libre</span>
            <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 7, height: 7, borderRadius: "50%", background: "#E5484D", display: "inline-block" }} /> En course</span>
            <span style={{ display: "flex", alignItems: "center", gap: 5 }}><span style={{ width: 7, height: 7, borderRadius: "50%", background: "#FFB43A", display: "inline-block" }} /> Toi</span>
          </p>
          <div ref={mapContainerRef} style={styles.mapContainer} />
        </main>
      ) : filter === "corbeille" && isAdmin ? (
        <main style={styles.board}>
          {deletedRides.length === 0 ? (
            <div style={styles.emptyState}>
              <p style={{ color: "var(--text-muted)", fontSize: 14 }}>La corbeille est vide.</p>
            </div>
          ) : (
            [...deletedRides].sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0)).map((r) => (
              <div key={r.id} style={styles.card}>
                <div style={{ fontWeight: 700, fontSize: 14, color: "var(--text-primary)" }}>
                  {r.depart} → {r.arrivee}
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 4 }}>
                  {r.date} à {r.heure} · publiée par {r.postedBy}
                  {r.takenBy ? ` · prise par ${r.takenBy}` : ""} · {r.status}
                </div>
                <div style={{ fontSize: 12.5, color: "#E5484D", marginTop: 4 }}>
                  Supprimée par {r.deletedBy || "?"}
                  {r.deletedAt ? ` le ${new Date(r.deletedAt).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" })}` : ""}
                </div>
                <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 12 }}>
                  <button onClick={() => restore(r.id)} style={styles.btnUtilityAction}>
                    <RotateCcw size={14} /> Restaurer
                  </button>
                  <button
                    onClick={() => {
                      if (window.confirm("Supprimer DÉFINITIVEMENT cette course ? Elle ne pourra plus être récupérée.")) removeForever(r.id);
                    }}
                    style={{ ...styles.btnUtilityAction, color: "#E5484D", borderColor: "#E5484D" }}
                  >
                    <Trash2 size={14} /> Supprimer définitivement
                  </button>
                </div>
              </div>
            ))
          )}
        </main>
      ) : (
      <main style={styles.board}>
        {visibleRides.length === 0 ? (
          <div style={styles.emptyState}>
            <div style={{ ...styles.emptyIcon, position: "relative", background: filter === "dispo" ? "rgba(59,208,122,0.08)" : "var(--border-subtle)" }}>
              {filter === "dispo" && (
                <>
                  <span className="rp-radar-ring" />
                  <span className="rp-radar-ring" />
                  <span className="rp-radar-ring" />
                </>
              )}
              <Car size={32} color={filter === "dispo" ? "#3BD07A" : "var(--border-outline)"} style={{ position: "relative" }} />
            </div>
            <p style={styles.emptyTitle}>
              {filter === "dispo" ? "Aucune course disponible pour l'instant" : "Rien à afficher ici"}
            </p>
            <p style={styles.emptySub}>
              {filter === "dispo"
                ? "Le réseau s'enrichit au fil des courses postées par les chauffeurs. Reviens bientôt, ou poste la première."
                : "Change d'onglet ou de filtre de date pour voir d'autres courses."}
              {(filter === "dispo" || filter === "toutes") && radiusFilter !== "all" && myPos && (
                <> Essaie aussi d'élargir le rayon de recherche ci-dessus.</>
              )}
            </p>
          </div>
        ) : (
          visibleRides.map((r) => {
            const meta = typeMeta(r.type);
            const mine = r.postedBy === driverName;
            const takenByMe = r.takenBy === driverName;
            const pendingByMe = r.pendingBy === driverName;
            const pendingRemainingMs = r.pendingSince ? CLAIM_CONFIRM_WINDOW_MS - (Date.now() - r.pendingSince) : 0;
            const priorityDrivers = priorityDriversFor(r);
            const withinWindow = Date.now() < priorityWindowEndsAt(r);
            const remainingMs = priorityWindowEndsAt(r) - Date.now();
            const remainingLabel = remainingMs > 0 ? `${Math.ceil(remainingMs / 1000)}s` : null;
            const iAmPriority = priorityDrivers.some((d) => d.name === driverName);
            const isPriorityLocked =
              r.status === "disponible" && !isAssignedRide(r) && priorityDrivers.length > 0 && withinWindow && !iAmPriority && !mine;
            const timing = rideTimingBadge(r);

            return (
              <div
                key={r.id}
                style={{ ...styles.card, cursor: "pointer" }}
                onClick={() => setSelectedRide(r)}
              >
                {r.urgent && (
                  <div className="rp-beacon-pulse" style={styles.urgentBadge}>
                    <Siren size={12} style={{ marginRight: 4 }} />
                    URGENT
                  </div>
                )}
                <div style={styles.cardHeader}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ ...styles.typeTag, background: tintBg(meta.color, 0.12), color: meta.color }}>
                      <meta.icon size={12} style={{ marginRight: 4 }} />
                      {meta.label}
                    </span>
                    {r.tpmr && (
                      <span style={styles.tpmrBadge} title="Transport de personne à mobilité réduite">TPMR</span>
                    )}
                  </div>
                  <span style={{
                    ...styles.statusTag,
                    color: statusColor(r.status), background: tintBg(statusColor(r.status), 0.14),
                  }}>
                    {r.status === "disponible" ? "Disponible"
                      : r.status === "en_attente" ? `En attente (${r.pendingBy})`
                      : r.status === "en_cours" ? `En cours (${r.takenBy})`
                      : r.status === "terminee" ? "Terminée"
                      : `Prise par ${r.takenBy}`}
                  </span>
                </div>

                {timing && (
                  <div
                    className={timing.pulse ? "rp-beacon-pulse" : undefined}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px", borderRadius: 20, fontSize: 12.5, fontWeight: 800, background: timing.bg, color: timing.color, marginBottom: 10 }}
                  >
                    <Clock size={12} /> {timing.label}
                  </div>
                )}

                {(r.hasPhoto || r.photo) && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-faint)", fontSize: 12, marginBottom: 10 }}>
                    <Camera size={12} /> Photo du bon jointe
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 10, marginBottom: 10 }}>
                  <div style={{ display: "flex", gap: 10, flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 8, flexShrink: 0, padding: "4px 0" }}>
                      <span style={{ width: 8, height: 8, borderRadius: "50%", background: "#FFB43A", flexShrink: 0 }} />
                      <span style={{ flex: 1, width: 2, minHeight: 16, background: "var(--border-outline)", margin: "3px 0", borderRadius: 1 }} />
                      <span style={{ width: 8, height: 8, borderRadius: 2, background: "var(--text-faint)", flexShrink: 0 }} />
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 14, minWidth: 0, flex: 1 }}>
                      <span style={{ fontWeight: 700, fontSize: 15, color: "var(--text-primary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cardLocality(r.depart)}</span>
                      <span style={{ fontWeight: 600, fontSize: 15, color: "var(--text-tertiary)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{cardLocality(r.arrivee)}</span>
                    </div>
                  </div>
                  {r.tarif && <span style={styles.tarifTag}>{r.tarif} €{r.forfait ? " · forfait" : ""}</span>}
                </div>

                <div style={styles.metaRow}>
                  <span style={styles.metaItem}><Clock size={13} /> Prise en charge : {formatRideDate(r.date)} à {r.heure} — {trajetLabel(r.trajet)}</span>
                  {r.heureRetour && <span style={styles.metaItem}>Retour : {r.heureRetour}</span>}
                  {r.calcDistanceKm != null && (
                    <span style={styles.metaItem}>
                      ({r.calcDistanceKm} km {r.calcKmManual ? "saisis à la main" : r.calcIsRoadDistance ? "réels (route)" : "à vol d'oiseau"})
                    </span>
                  )}
                  {patientOf(r).patient && <span style={styles.metaItem}>Patient : {patientOf(r).patient}</span>}
                  {patientOf(r).patientTel && (
                    <a
                      href={`tel:${patientOf(r).patientTel.replace(/\s/g, "")}`}
                      onClick={(e) => e.stopPropagation()}
                      style={{ ...styles.metaItem, color: "var(--accent-text)", textDecoration: "underline" }}
                    >
                      <Phone size={12} /> {patientOf(r).patientTel}
                    </a>
                  )}
                  {r._dist != null && (
                    <span style={{ ...styles.metaItem, color: "var(--accent-text)", fontWeight: 600 }}>
                      <Navigation size={12} /> À {r._dist.toFixed(1)} km de vous · ~{Math.round((r._dist / AVG_SPEED_KMH) * 60)} min
                    </span>
                  )}
                </div>

                {r.notes && <p style={styles.notes}>{r.notes}</p>}

                {isPriorityLocked && (
                  <div style={styles.priorityBanner}>
                    <Timer size={13} style={{ marginRight: 6 }} />
                    {priorityDrivers.length === 1
                      ? `Priorité à ${priorityDrivers[0].name}${priorityDrivers[0].dist != null ? ` (${priorityDrivers[0].dist.toFixed(1)} km)` : ""}`
                      : `Priorité aux ${priorityDrivers.length} chauffeurs les plus proches`}
                    {" "}— ouvert à tous dans {remainingLabel}
                  </div>
                )}

                {r.status === "disponible" && !isAssignedRide(r) && withinWindow && iAmPriority && !mine && (
                  <div style={styles.priorityBanner}>
                    <Timer size={13} style={{ marginRight: 6 }} />
                    {priorityDrivers.length === 1
                      ? `Tu es le plus proche — priorité pendant ${remainingLabel}`
                      : `Tu fais partie des ${priorityDrivers.length} plus proches — premier arrivé, premier servi (${remainingLabel})`}
                  </div>
                )}

                {renderModifBanner(r, { compact: true })}
                {renderAssignBlock(r, { compact: true })}
                {r.status === "en_attente" && mine && (
                  <div style={styles.pendingBanner}>
                    <strong>{r.pendingBy}</strong> veut prendre cette course — confirmation automatique dans{" "}
                    {Math.max(0, Math.ceil(pendingRemainingMs / 1000))}s
                  </div>
                )}
                {r.status === "en_attente" && pendingByMe && (
                  <div style={styles.pendingBanner}>
                    En attente de confirmation de {r.postedBy}… ({Math.max(0, Math.ceil(pendingRemainingMs / 1000))}s)
                  </div>
                )}

                <div style={styles.cardFooter}>
                  <span style={styles.postedBy}>Posté par {r.postedBy} · {formatPostedAt(r.createdAt)}</span>
                  <div style={{ display: "flex", gap: 8 }}>
                    {r.status === "disponible" && !mine && !isAssignedRide(r) && !isPriorityLocked && (
                      awaitingServerPriority(r) ? renderAwaitingClaimBtn(styles.btnClaim) : (
                        <button onClick={(e) => { e.stopPropagation(); claim(r); }} style={styles.btnClaim}>
                          <Check size={14} style={{ marginRight: 4 }} />
                          Je la prends
                        </button>
                      )
                    )}
                    {r.status === "en_attente" && mine && (
                      <>
                        <button onClick={(e) => { e.stopPropagation(); confirmClaim(r); }} style={styles.btnClaim}>
                          Confirmer
                        </button>
                        <button onClick={(e) => { e.stopPropagation(); refuseClaim(r.id); }} style={styles.btnGhost}>
                          Refuser
                        </button>
                      </>
                    )}
                    {r.status === "en_attente" && pendingByMe && (
                      <button onClick={(e) => { e.stopPropagation(); cancelMyClaim(r.id); }} style={styles.btnGhost}>
                        Annuler ma demande
                      </button>
                    )}
                    {r.status === "prise" && takenByMe && (
                      <>
                        <button onClick={(e) => { e.stopPropagation(); startRide(r.id); }} style={styles.btnClaim}>
                          <Car size={14} style={{ marginRight: 4 }} /> Commencer
                        </button>
                        <button onClick={(e) => { e.stopPropagation(); release(r.id); }} style={styles.btnGhost}>Relâcher</button>
                      </>
                    )}
                    {r.status === "en_cours" && takenByMe && (
                      <button onClick={(e) => { e.stopPropagation(); markDone(r.id); }} style={styles.btnClaim}>
                        <Check size={14} style={{ marginRight: 4 }} /> Terminer
                      </button>
                    )}
                    {canRemoveRide(r) && (
                      <button
                        onClick={(e) => {
                          e.stopPropagation();
                          if (window.confirm("Supprimer cette course ?")) remove(r.id);
                        }}
                        style={styles.iconBtn}
                        title="Supprimer"
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })
        )}
      </main>
      )}

      {selectedRide && (() => {
        // Dérivé de la liste live plutôt que figé sur l'instantané passé à
        // setSelectedRide, pour que la fenêtre reflète en direct les
        // changements de statut (ex. confirmation d'une demande en attente).
        const r = rides.find((x) => x.id === selectedRide.id) || selectedRide;
        const meta = typeMeta(r.type);
        const mine = r.postedBy === driverName;
        const takenByMe = r.takenBy === driverName;
        const pendingByMe = r.pendingBy === driverName;
        const pendingRemainingMs = r.pendingSince ? CLAIM_CONFIRM_WINDOW_MS - (Date.now() - r.pendingSince) : 0;
        const priorityDrivers = priorityDriversFor(r);
        const withinWindow = Date.now() < priorityWindowEndsAt(r);
        const iAmPriority = priorityDrivers.some((d) => d.name === driverName);
        const isPriorityLocked =
          r.status === "disponible" && !isAssignedRide(r) && priorityDrivers.length > 0 && withinWindow && !iAmPriority && !mine;
        const dist = myPos ? distanceKm(myPos, ridePickupCoords(r)) : null;
        const timing = rideTimingBadge(r);
        return (
          <div style={styles.modalOverlay} onClick={() => setSelectedRide(null)}>
            <div style={styles.modalCard} onClick={(e) => e.stopPropagation()}>
              <div style={styles.modalHeader}>
                <span style={{ ...styles.typeTag, background: tintBg(meta.color, 0.12), color: meta.color }}>
                  <meta.icon size={12} style={{ marginRight: 4 }} />
                  {meta.label}
                </span>
                <button onClick={() => setSelectedRide(null)} style={styles.iconBtn}>
                  <X size={16} />
                </button>
              </div>

              {timing && (
                <div
                  className={timing.pulse ? "rp-beacon-pulse" : undefined}
                  style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 12px", borderRadius: 20, fontSize: 13, fontWeight: 800, background: timing.bg, color: timing.color, marginBottom: 12 }}
                >
                  <Clock size={13} /> {timing.label}
                </div>
              )}

              {r.urgent && (
                <div className="rp-beacon-pulse" style={{ ...styles.urgentBadge, position: "static", display: "inline-flex", marginBottom: 12 }}>
                  <Siren size={12} style={{ marginRight: 4 }} />
                  URGENT
                </div>
              )}

              <div style={{ background: "var(--surface-card)", border: "1px solid var(--border-subtle)", borderRadius: 14, marginBottom: 18, padding: "14px 14px", display: "flex", gap: 12 }}>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", width: 9, flexShrink: 0, padding: "5px 0" }}>
                  <span style={{ width: 9, height: 9, borderRadius: "50%", background: "#FFB43A", flexShrink: 0 }} />
                  <span style={{ flex: 1, width: 2, minHeight: 26, background: "var(--border-outline)", margin: "4px 0", borderRadius: 1 }} />
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: "var(--text-faint)", flexShrink: 0 }} />
                </div>
                <div style={{ display: "flex", flexDirection: "column", justifyContent: "space-between", gap: 20, flex: 1, minWidth: 0 }}>
                  {/* Adresse complète sur plusieurs lignes si besoin : le chauffeur doit pouvoir
                      la lire en entier, les boutons Waze/Maps restent alignés sur la 1re ligne. */}
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontWeight: 700, fontSize: 15.5, lineHeight: 1.35, color: "var(--text-primary)", overflowWrap: "anywhere", minWidth: 0, paddingTop: 6 }}>{r.depart}</span>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      <a href={wazeUrl(r.departLat, r.departLng, r.depart)} target="_blank" rel="noopener noreferrer" style={{ ...styles.navIconBtn, background: "#05C8F7" }} aria-label="Waze vers le départ" title="Waze">W</a>
                      <a href={googleMapsUrl(r.departLat, r.departLng, r.depart)} target="_blank" rel="noopener noreferrer" style={{ ...styles.navIconBtn, background: "#4285F4" }} aria-label="Maps vers le départ" title="Maps">M</a>
                    </div>
                  </div>
                  <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
                    <span style={{ fontWeight: 600, fontSize: 15.5, lineHeight: 1.35, color: "var(--text-tertiary)", overflowWrap: "anywhere", minWidth: 0, paddingTop: 6 }}>{r.arrivee}</span>
                    <div style={{ display: "flex", gap: 6, flexShrink: 0 }}>
                      <a href={wazeUrl(r.arriveeLat, r.arriveeLng, r.arrivee)} target="_blank" rel="noopener noreferrer" style={{ ...styles.navIconBtn, background: "#05C8F7" }} aria-label="Waze vers l'arrivée" title="Waze">W</a>
                      <a href={googleMapsUrl(r.arriveeLat, r.arriveeLng, r.arrivee)} target="_blank" rel="noopener noreferrer" style={{ ...styles.navIconBtn, background: "#4285F4" }} aria-label="Maps vers l'arrivée" title="Maps">M</a>
                    </div>
                  </div>
                </div>
              </div>

              <div style={styles.modalGrid}>
                <div style={styles.modalRow}>
                  <Clock size={16} color="#FFB43A" />
                  <span>Prise en charge {formatRideDate(r.date)} à {r.heure} — {trajetLabel(r.trajet)}</span>
                </div>
                {r.heureRetour && (
                  <div style={styles.modalRow}>
                    <Clock size={16} color="#8A9099" />
                    <span>Retour prévu à {r.heureRetour}</span>
                  </div>
                )}
                {r.tarif && (
                  <div style={styles.modalRow}>
                    <span className="rp-meter" style={{ fontSize: 28 }}>{r.tarif} €</span>
                    {r.forfait && <span style={{ marginLeft: 8, fontSize: 13, color: "var(--text-muted)" }}>forfait</span>}
                  </div>
                )}
                {r.calcDistanceKm != null && (
                  <div style={styles.modalRow}>
                    <span style={{ color: "var(--text-muted)", fontSize: 13 }}>
                      Distance {r.calcKmManual ? "saisie à la main" : r.calcIsRoadDistance ? "routière réelle" : "estimée (à vol d'oiseau)"} : {r.calcDistanceKm} km
                    </span>
                  </div>
                )}
                {patientOf(r).patient && (
                  <div style={styles.modalRow}>
                    <User size={16} color="#8A9099" />
                    <span>Patient : {patientOf(r).patient}</span>
                  </div>
                )}
                {r.hasPatient && !canSeePatient(r) && (
                  <div style={styles.modalRow}>
                    <User size={16} color="#8A9099" />
                    <span style={{ color: "var(--text-muted)" }}>Coordonnées du patient visibles une fois la course demandée</span>
                  </div>
                )}
                {patientOf(r).patientTel && (
                  <a href={`tel:${patientOf(r).patientTel.replace(/\s/g, "")}`} style={styles.callBtn}>
                    <span style={styles.callBtnIcon}><Phone size={16} color="#fff" /></span>
                    <span style={styles.callBtnText}>
                      <span style={styles.callBtnLabel}>Appeler le patient</span>
                      <span style={styles.callBtnSub}>{patientOf(r).patientTel}</span>
                    </span>
                  </a>
                )}
                {r.tpmr && (
                  <div style={styles.modalRow}>
                    <span style={styles.tpmrBadge}>TPMR</span>
                    <span>Mobilité réduite</span>
                  </div>
                )}
                {dist != null && (
                  <div style={styles.modalRow}>
                    <Navigation size={16} color="#FFB43A" />
                    <span>{dist.toFixed(1)} km de toi</span>
                  </div>
                )}
                <div style={styles.modalRow}>
                  <span style={{
                    ...styles.statusTag,
                    color: statusColor(r.status), background: tintBg(statusColor(r.status), 0.14),
                  }}>
                    {r.status === "disponible" ? "Disponible"
                      : r.status === "en_attente" ? `En attente de confirmation (${r.pendingBy})`
                      : r.status === "en_cours" ? `En cours (${r.takenBy})`
                      : r.status === "terminee" ? "Terminée"
                      : `Prise par ${r.takenBy}`}
                  </span>
                </div>
                <div style={styles.modalRow}>
                  <span style={{ color: "var(--text-faint)", fontSize: 13 }}>Posté par {r.postedBy} · publiée le {formatPostedAt(r.createdAt)}</span>
                </div>
                {!mine && profiles[r.postedBy]?.phone && (
                  <div style={{ display: "flex", gap: 8, marginTop: 4 }}>
                    <a href={`tel:${profiles[r.postedBy].phone.replace(/\s/g, "")}`} style={{ ...styles.callBtn, flex: 1 }}>
                      <span style={styles.callBtnIcon}><Phone size={16} color="#fff" /></span>
                      <span style={styles.callBtnText}>
                        <span style={styles.callBtnLabel}>Appeler {r.postedBy}</span>
                        <span style={styles.callBtnSub}>a posté cette course</span>
                      </span>
                    </a>
                    <a href={`sms:${profiles[r.postedBy].phone.replace(/\s/g, "")}`} style={styles.smsIconBtn} aria-label="Envoyer un SMS" title="SMS">
                      <MessageCircle size={18} />
                    </a>
                  </div>
                )}
                {(mine || takenByMe || pendingByMe) && (
                  <button
                    onClick={() => setChatRideId(r.id)}
                    style={{ ...styles.btnPrimaryAction, marginTop: 4 }}
                  >
                    <MessageCircle size={16} /> Discuter dans l'appli
                  </button>
                )}
              </div>

              {r.notes && (
                <div style={{ ...styles.notes, marginTop: 12 }}>
                  <strong>Notes :</strong> {r.notes}
                </div>
              )}

              {(r.hasPhoto || r.photo) && (mine || takenByMe || pendingByMe) && (
                <button
                  type="button"
                  onClick={() => openRideAttachment(r, "photo")}
                  style={{
                    ...styles.contactBtn, display: "block", width: "100%", marginTop: 10,
                    textAlign: "center", border: "none", cursor: "pointer",
                  }}
                >
                  <Camera size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> Voir la photo du bon de transport
                </button>
              )}
              {(r.hasPhoto || r.photo) && !mine && !takenByMe && !pendingByMe && (
                <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: 10, display: "flex", alignItems: "center", gap: 5 }}>
                  <Camera size={12} /> Une photo du bon est jointe — accessible une fois la course prise.
                </p>
              )}

              {(r.hasDocument || r.document) && (mine || takenByMe || pendingByMe) && (
                <button
                  type="button"
                  onClick={() => openRideAttachment(r, "document")}
                  style={{
                    ...styles.contactBtn, display: "block", width: "100%", marginTop: 10,
                    textAlign: "center", border: "none", cursor: "pointer",
                  }}
                >
                  <FileText size={13} style={{ verticalAlign: -2, marginRight: 4 }} /> Ouvrir le bon de transport (PDF)
                </button>
              )}
              {(r.hasDocument || r.document) && !mine && !takenByMe && !pendingByMe && (
                <p style={{ color: "var(--text-faint)", fontSize: 12, marginTop: 10, display: "flex", alignItems: "center", gap: 5 }}>
                  <FileText size={12} /> Un bon de transport est joint — accessible une fois la course prise.
                </p>
              )}

              {isPriorityLocked && (
                <div style={styles.priorityBanner}>
                  <Timer size={13} style={{ marginRight: 6 }} />
                  {priorityDrivers.length === 1
                    ? `Priorité à ${priorityDrivers[0].name}${priorityDrivers[0].dist != null ? ` (${priorityDrivers[0].dist.toFixed(1)} km)` : ""}`
                    : `Priorité aux ${priorityDrivers.length} chauffeurs les plus proches`}
                </div>
              )}

              {r.status === "disponible" && !isAssignedRide(r) && withinWindow && iAmPriority && !mine && (
                <div style={styles.priorityBanner}>
                  <Timer size={13} style={{ marginRight: 6 }} />
                  {priorityDrivers.length === 1
                    ? "Tu es le plus proche — tu es prioritaire sur cette course."
                    : `Tu fais partie des ${priorityDrivers.length} plus proches — le premier qui accepte l'obtient.`}
                </div>
              )}

              {renderModifBanner(r)}
              {renderAssignBlock(r)}
              {r.status === "en_attente" && mine && (
                <div style={styles.pendingBanner}>
                  <strong>{r.pendingBy}</strong> veut prendre cette course — confirmation automatique dans{" "}
                  {Math.max(0, Math.ceil(pendingRemainingMs / 1000))}s
                </div>
              )}
              {r.status === "en_attente" && pendingByMe && (
                <div style={styles.pendingBanner}>
                  En attente de confirmation de {r.postedBy}… ({Math.max(0, Math.ceil(pendingRemainingMs / 1000))}s)
                </div>
              )}

              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 20, paddingTop: 16, borderTop: "1px solid var(--border-outline)" }}>
                {r.status === "disponible" && !mine && !isAssignedRide(r) && !isPriorityLocked && (
                  awaitingServerPriority(r) ? renderAwaitingClaimBtn(styles.btnPrimaryAction) : (
                    <button onClick={() => claim(r)} style={styles.btnPrimaryAction}>
                      <Check size={16} /> Je la prends
                    </button>
                  )
                )}
                {r.status === "en_attente" && mine && (
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => { confirmClaim(r); setSelectedRide(null); }} style={{ ...styles.btnPrimaryAction, width: "auto", flex: 1 }}>
                      Confirmer
                    </button>
                    <button onClick={() => { refuseClaim(r.id); setSelectedRide(null); }} style={styles.btnSecondaryAction}>
                      Refuser
                    </button>
                  </div>
                )}
                {r.status === "en_attente" && pendingByMe && (
                  <button onClick={() => { cancelMyClaim(r.id); setSelectedRide(null); }} style={styles.btnSecondaryAction}>
                    Annuler ma demande
                  </button>
                )}
                {r.status === "prise" && takenByMe && (
                  <div style={{ display: "flex", gap: 8 }}>
                    <button onClick={() => { startRide(r.id); setSelectedRide(null); }} style={{ ...styles.btnPrimaryAction, width: "auto", flex: 1 }}>
                      <Car size={16} /> Commencer
                    </button>
                    <button onClick={() => { release(r.id); setSelectedRide(null); }} style={styles.btnSecondaryAction}>
                      Relâcher
                    </button>
                  </div>
                )}
                {r.status === "en_cours" && takenByMe && (
                  <button onClick={() => { markDone(r.id); setSelectedRide(null); }} style={styles.btnPrimaryAction}>
                    <Check size={16} /> Terminer
                  </button>
                )}

                <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                  <button onClick={() => duplicateRide(r)} style={styles.btnUtilityAction}>
                    <Copy size={14} /> Dupliquer
                  </button>
                  {mine && ["disponible", "en_attente", "prise", "en_cours"].includes(r.status) && (
                    <button onClick={() => startEdit(r)} style={styles.btnUtilityAction}>
                      <Pencil size={14} /> Modifier
                    </button>
                  )}
                  {canRemoveRide(r) && (
                    <button
                      onClick={() => {
                        if (window.confirm("Supprimer cette course ?")) {
                          remove(r.id);
                          setSelectedRide(null);
                        }
                      }}
                      style={{ ...styles.btnUtilityAction, color: "#E5484D", borderColor: "#E5484D" }}
                    >
                      <Trash2 size={14} /> Supprimer
                    </button>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      <div className="rp-bottom-spacer" />

      <nav className={`rp-bottom-nav${typingFocus ? " rp-nav-hidden" : ""}`} style={styles.bottomNav}>
        <BottomNavItem icon={Home} label="Accueil" active={!tabPanelOpen && filter === "dispo"} badge={newRidesBadge} onClick={() => openTab("accueil")} />
        <BottomNavItem icon={Car} label="Courses" active={showMyCoursesPanel} onClick={() => openTab("courses")} />
        {/* Emplacement réservé au bouton + flottant, pour qu'il ne recouvre aucun onglet. */}
        <div style={styles.bottomNavFabSlot} aria-hidden="true" />
        <BottomNavItem icon={MessageCircle} label="Messages" active={showMessagesPanel} badge={totalUnreadMessages} onClick={() => openTab("messages")} />
        <BottomNavItem icon={User} label="Compte" active={showAccountPanel} onClick={() => openTab("compte")} />
      </nav>
      <button
        onClick={() => {
          if (showForm) {
            setShowForm(false);
            setEditingId(null);
            setForm(emptyForm);
            editOriginalTarifInputs.current = null;
          } else {
            setEditingId(null);
            setForm(emptyForm);
            editOriginalTarifInputs.current = null;
            setFormStep(1);
            setPickupMode(null);
            setShowForm(true);
          }
        }}
        className={`rp-fab-floating${typingFocus ? " rp-nav-hidden" : ""}`}
        style={styles.bottomNavFabFloating}
        aria-label={showForm ? "Fermer le formulaire" : "Poster une course"}
      >
        {showForm ? <X size={26} color="#1A1206" /> : <Plus size={26} color="#1A1206" />}
      </button>

      {showAccountPanel && (
        <div style={tabPanelStyle}>
          <div style={styles.fullPageHeader}>
            {accountSubPanel ? (
              <button onClick={() => (groupEdit ? setGroupEdit(null) : setAccountSubPanel(null))} style={styles.wizardNavBtn} aria-label="Retour">
                <ChevronLeft size={20} />
              </button>
            ) : (
              <span style={{ width: 38 }} />
            )}
            <h2 style={styles.fullPageTitle}>
              {accountSubPanel === "profile" ? "Modifier mon profil"
                : accountSubPanel === "settings" ? "Réglages"
                : accountSubPanel === "company" ? "Ma société"
                : accountSubPanel === "dashboard" ? "Tableau de bord"
                : accountSubPanel === "support" ? "Aide & réclamations"
                : accountSubPanel === "groups" ? (groupEdit ? (groupEdit.id ? "Modifier le groupe" : "Nouveau groupe") : "Mes groupes")
                : driverName}
            </h2>
            <button onClick={() => { setShowAccountPanel(false); setAccountSubPanel(null); setGroupEdit(null); }} style={styles.wizardNavBtn} aria-label="Fermer">
              <X size={20} />
            </button>
          </div>
          <div style={styles.wizardBody}>

            {!accountSubPanel && (
              <>
                <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 16 }}>{user?.email}</p>
                <div style={styles.gainsCard}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    <span style={styles.gainsLabel}>Gains {earningsLabel}</span>
                    <span style={styles.gainsAmount}>{myEarnings.toFixed(2)} €</span>
                  </div>
                  <span style={styles.gainsCount}>
                    {myTakenRides.length} course{myTakenRides.length > 1 ? "s" : ""}<br />reprise{myTakenRides.length > 1 ? "s" : ""}
                  </span>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 16 }}>
                  <button onClick={() => setAccountSubPanel("profile")} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><User size={16} /> Modifier mon profil</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </button>
                  <button onClick={() => setAccountSubPanel("settings")} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><Settings size={16} /> Réglages (service, notifications)</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </button>
                  <button onClick={() => { setGroupEdit(null); setAccountSubPanel("groups"); }} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><Users size={16} /> Mes groupes de chauffeurs</span>
                    <span style={{ color: "var(--text-faint)" }}>{myGroups.length || ""} ›</span>
                  </button>
                  <button onClick={() => setAccountSubPanel("company")} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><Building2 size={16} /> Ma société</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </button>
                  <button onClick={() => setAccountSubPanel("dashboard")} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><LayoutDashboard size={16} /> Tableau de bord</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </button>
                  <button onClick={() => setAccountSubPanel("support")} style={styles.categoryBtn}>
                    <span style={styles.categoryBtnLeft}><LifeBuoy size={16} /> Aide & réclamations</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </button>
                  {isAdmin && (
                    <button
                      onClick={() => { setShowAdminPanel(true); setShowAccountPanel(false); }}
                      style={{ ...styles.categoryBtn, borderColor: "#FFB43A", color: "var(--accent-text)" }}
                    >
                      <span style={styles.categoryBtnLeft}><Shield size={16} /> Administration</span>
                      <span>›</span>
                    </button>
                  )}
                  <button
                    onClick={() => logOut()}
                    style={{ ...styles.categoryBtn, borderColor: "#E5484D", color: "#E5484D" }}
                  >
                    <span style={styles.categoryBtnLeft}><LogOut size={16} /> Se déconnecter</span>
                  </button>
                  {!isAdmin && (
                    <button
                      onClick={() => { setDeleteMyPassword(""); setDeleteMyStatus(null); setShowDeleteMyAccount(true); }}
                      style={{ ...styles.categoryBtn, border: "none", background: "transparent", color: "var(--text-faint)", fontSize: 13, justifyContent: "center" }}
                    >
                      <span style={styles.categoryBtnLeft}><Trash2 size={14} /> Supprimer mon compte</span>
                    </button>
                  )}
                </div>
              </>
            )}

            {accountSubPanel === "groups" && !groupEdit && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <p style={{ color: "var(--text-muted)", fontSize: 13.5, margin: "0 0 4px" }}>
                  Les chauffeurs avec qui tu travailles le plus. Au moment d'envoyer une course, un appui sur le groupe le
                  sélectionne en entier. Tes groupes sont privés : personne d'autre ne les voit.
                </p>
                {myGroups.map((g) => {
                  const members = groupMembers(g);
                  return (
                    <div key={g.id} style={{ ...styles.categoryBtn, cursor: "default", flexDirection: "column", alignItems: "stretch", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <Users size={16} color="#FFB43A" style={{ flexShrink: 0 }} />
                        <strong style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{g.name}</strong>
                        <button type="button" onClick={() => { setGroupSearch(""); setGroupEdit({ id: g.id, name: g.name, members }); }} style={styles.iconBtn}>
                          <Pencil size={13} style={{ marginRight: 4 }} /> Modifier
                        </button>
                        <button type="button" aria-label={`Supprimer ${g.name}`}
                          onClick={() => { if (window.confirm(`Supprimer le groupe « ${g.name} » ?`)) deleteGroup(g.id); }}
                          style={{ ...styles.iconBtn, color: "#E5484D" }}>
                          <Trash2 size={13} />
                        </button>
                      </div>
                      <span style={{ fontSize: 13, color: "var(--text-muted)", fontWeight: 400, textAlign: "left" }}>
                        {members.length ? `${members.length} chauffeur${members.length > 1 ? "s" : ""} : ${members.join(", ")}` : "Aucun chauffeur"}
                      </span>
                    </div>
                  );
                })}
                {myGroups.length === 0 && (
                  <p style={{ textAlign: "center", color: "var(--text-muted)", fontSize: 13.5, padding: "12px 0" }}>Tu n'as pas encore de groupe.</p>
                )}
                <button type="button" onClick={() => { setGroupSearch(""); setGroupEdit({ id: null, name: "", members: [] }); }}
                  style={{ ...styles.btnPrimary, justifyContent: "center", minHeight: 50, marginTop: 4 }}>
                  <Plus size={16} /> Nouveau groupe
                </button>
              </div>
            )}

            {accountSubPanel === "groups" && groupEdit && (() => {
              const canSave = groupEdit.name.trim() && groupEdit.members.length > 0;
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                  <label style={styles.fieldLabel}>
                    Nom du groupe
                    <input autoFocus={!groupEdit.id} maxLength={40} style={styles.input} placeholder="Ex : Équipe Strasbourg"
                      value={groupEdit.name} onChange={(e) => setGroupEdit({ ...groupEdit, name: e.target.value })} />
                  </label>
                  <div style={styles.fieldLabel}>
                    Chauffeurs du groupe{groupEdit.members.length > 0 && <span style={{ color: "var(--accent-text)" }}> · {groupEdit.members.length}</span>}
                  </div>
                  <div>
                    {renderDriverSearch(groupSearch, setGroupSearch)}
                    {renderDriverList(groupEdit.members, (members) => setGroupEdit({ ...groupEdit, members }), groupSearch)}
                  </div>
                  <div style={{ display: "flex", gap: 8, position: "sticky", bottom: 0, paddingTop: 10, paddingBottom: 6, background: "var(--bg-screen)" }}>
                    <button type="button" onClick={() => setGroupEdit(null)} style={{ ...styles.btnGhost, minHeight: 50 }}>Annuler</button>
                    <button type="button" disabled={!canSave} onClick={saveGroupEdit}
                      style={{ ...styles.btnPrimary, flex: 1, minHeight: 50, justifyContent: "center", opacity: canSave ? 1 : 0.5 }}>
                      {groupEdit.id ? "Enregistrer" : "Créer le groupe"}
                    </button>
                  </div>
                </div>
              );
            })()}

            {accountSubPanel === "profile" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <label style={styles.fieldLabel}>
                  Pseudo
                  <input style={{ ...styles.input, opacity: 0.6 }} value={driverName} disabled />
                  <span style={{ color: "var(--text-faint)", fontSize: 12, fontWeight: 400 }}>
                    Fixe — il sert d'identifiant technique pour tes courses et messages. Contacte l'administrateur si tu as vraiment besoin d'en changer.
                  </span>
                </label>

                <label style={styles.fieldLabel}>
                  Adresse email de connexion
                  <span style={{ color: "var(--text-muted)", fontSize: 13, fontWeight: 400 }}>Actuelle : {user?.email}</span>
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="email"
                      placeholder="Nouvelle adresse email"
                      value={newEmailInput}
                      onChange={(e) => setNewEmailInput(e.target.value)}
                      style={{ ...styles.input, flex: 1 }}
                    />
                    <button type="button" onClick={handleEmailChange} style={styles.btnGhost}>
                      Changer
                    </button>
                  </div>
                  {emailChangeStatus && (
                    <span style={{ fontSize: 12.5, color: emailChangeStatus.ok ? "var(--positive-text)" : "#E5484D" }}>
                      {emailChangeStatus.text}
                    </span>
                  )}
                </label>

                <label style={styles.fieldLabel}>
                  Ton numéro de téléphone (pour que les autres te contactent)
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      type="tel"
                      placeholder="Ex: 06 12 34 56 78"
                      value={phoneInput || profiles[driverName]?.phone || ""}
                      onChange={(e) => setPhoneInput(e.target.value)}
                      style={{ ...styles.input, flex: 1 }}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const val = phoneInput || profiles[driverName]?.phone || "";
                        try {
                          await setDriverPhone(driverName, val);
                          setError("");
                        } catch (e) {
                          setError("Échec de l'enregistrement du numéro.");
                        }
                      }}
                      style={styles.btnGhost}
                    >
                      Enregistrer
                    </button>
                  </div>
                </label>

                <label style={styles.fieldLabel}>
                  Ta commune de rattachement
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      placeholder="Ex: Haguenau"
                      value={communeInput}
                      onChange={(e) => setCommuneInput(e.target.value)}
                      style={{ ...styles.input, flex: 1 }}
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        try {
                          await updateProfileFields(driverName, { commune: communeInput.trim() });
                          setError("");
                        } catch (e) {
                          setError("Échec de l'enregistrement de la commune.");
                        }
                      }}
                      style={styles.btnGhost}
                    >
                      Enregistrer
                    </button>
                  </div>
                </label>

                <label style={styles.fieldLabel}>
                  Numéro de licence taxi
                  <div style={{ display: "flex", gap: 6 }}>
                    <input
                      placeholder="Numéro de licence"
                      value={licenseInput}
                      onChange={(e) => setLicenseInput(e.target.value)}
                      style={{ ...styles.input, flex: 1 }}
                    />
                    <button type="button" onClick={handleLicenseChange} style={styles.btnGhost}>
                      Enregistrer
                    </button>
                  </div>
                  {licenseChangeStatus && (
                    <span style={{ fontSize: 12.5, color: licenseChangeStatus.ok ? "var(--positive-text)" : "#E5484D" }}>
                      {licenseChangeStatus.text}
                    </span>
                  )}
                </label>

                <label style={styles.fieldLabel}>
                  Ton département de licence (taxi conventionné)
                  <select
                    value={driverDept}
                    onChange={(e) => updateDriverDept(e.target.value)}
                    style={styles.input}
                  >
                    {DEPARTMENT_KM_RATES.map(([code, name, rate]) => (
                      <option key={code} value={code}>
                        {code} — {name} ({rate.toFixed(2)} €/km)
                      </option>
                    ))}
                  </select>
                </label>
              </div>
            )}

            {accountSubPanel === "settings" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <div style={styles.myCoursesSectionTitle}>Affichage</div>
                <div style={{ display: "flex", gap: 4, background: "var(--surface-card)", border: "1px solid var(--border-subtle)", borderRadius: 12, padding: 4, marginBottom: 14 }}>
                  {[
                    { id: "auto", label: "Automatique" },
                    { id: "light", label: "Clair" },
                    { id: "dark", label: "Sombre" },
                  ].map((t) => (
                    <button
                      key={t.id}
                      onClick={() => setTheme(t.id)}
                      style={{
                        flex: 1, border: "none", borderRadius: 9, minHeight: 44, fontSize: 14.5, fontWeight: 700, cursor: "pointer",
                        background: theme === t.id ? "#FFB43A" : "transparent",
                        color: theme === t.id ? "#1A1206" : "var(--text-tertiary)",
                      }}
                    >
                      {t.label}
                    </button>
                  ))}
                </div>
                <p style={{ color: "var(--text-muted)", fontSize: 13, margin: "-8px 2px 14px" }}>
                  « Automatique » suit le réglage clair/sombre du téléphone.
                </p>
                <div style={styles.myCoursesSectionTitle}>Service et notifications</div>
                <button
                  onClick={() => {
                    sharePosition();
                  }}
                  style={{
                    ...styles.btnGhost,
                    borderColor: myPosStatus === "ok" ? "#3BD07A" : "var(--border-outline)",
                    color: myPosStatus === "ok" ? "var(--positive-text)" : "var(--text-primary)",
                    textAlign: "left",
                  }}
                >
                  <Navigation size={14} style={{ marginRight: 8 }} />
                  {myPosStatus === "ok" ? "En service — toucher pour se mettre hors service" : "Se mettre en service"}
                </button>
                {notifPermission !== "unsupported" && (
                  <button
                    onClick={requestNotifPermission}
                    disabled={notifPermission === "granted"}
                    style={{
                      ...styles.btnGhost,
                      borderColor: notifPermission === "granted" ? "#3BD07A" : "var(--border-outline)",
                      color: notifPermission === "granted" ? "var(--positive-text)" : "var(--text-primary)",
                      textAlign: "left",
                    }}
                  >
                    <Siren size={14} style={{ marginRight: 8 }} />
                    {notifPermission === "granted"
                      ? "Notifications activées"
                      : notifPermission === "denied"
                      ? "Notifications bloquées (à réactiver dans les réglages du navigateur)"
                      : "Activer les notifications"}
                  </button>
                )}
              </div>
            )}

            {accountSubPanel === "company" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <label style={styles.fieldLabel}>
                  Nom de la société
                  <input
                    placeholder="Ex: Taxi Dupont SARL"
                    value={companyInput.companyName}
                    onChange={(e) => setCompanyInput({ ...companyInput, companyName: e.target.value })}
                    style={styles.input}
                  />
                </label>
                <label style={styles.fieldLabel}>
                  Numéro SIRET
                  <input
                    placeholder="14 chiffres"
                    value={companyInput.siret}
                    onChange={(e) => setCompanyInput({ ...companyInput, siret: e.target.value })}
                    style={styles.input}
                  />
                </label>
                <label style={styles.fieldLabel}>
                  Adresse de la société
                  <textarea
                    placeholder="Adresse complète"
                    value={companyInput.companyAddress}
                    onChange={(e) => setCompanyInput({ ...companyInput, companyAddress: e.target.value })}
                    style={{ ...styles.input, minHeight: 60 }}
                  />
                </label>
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      await updateProfileFields(driverName, companyInput);
                      setError("");
                    } catch (e) {
                      setError("Échec de l'enregistrement des informations société.");
                    }
                  }}
                  style={styles.btnPrimary}
                >
                  Enregistrer
                </button>
              </div>
            )}

            {accountSubPanel === "dashboard" && (
              <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
                  Résumé {earningsLabel} — change le filtre de date depuis l'accueil pour changer la période.
                </p>
                <div style={styles.gainsCard}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    <span style={styles.gainsLabel}>Courses déposées</span>
                    <span style={styles.gainsAmount}>{myPostedValue.toFixed(2)} €</span>
                  </div>
                  <span style={styles.gainsCount}>
                    {myPostedRides.length} course{myPostedRides.length > 1 ? "s" : ""}<br />postée{myPostedRides.length > 1 ? "s" : ""}
                  </span>
                </div>
                <div style={styles.gainsCard}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                    <span style={styles.gainsLabel}>Courses prises</span>
                    <span style={styles.gainsAmount}>{myEarnings.toFixed(2)} €</span>
                  </div>
                  <span style={styles.gainsCount}>
                    {myTakenRides.length} course{myTakenRides.length > 1 ? "s" : ""}<br />reprise{myTakenRides.length > 1 ? "s" : ""}
                  </span>
                </div>
              </div>
            )}

            {accountSubPanel === "support" && (() => {
              const adminEntry = Object.entries(profiles).find(([, p]) => p.email === ADMIN_EMAIL);
              const adminPhone = adminEntry?.[1]?.phone || null;
              const mailSubject = encodeURIComponent("Réclamation / support RoulePartner");
              const mailBody = encodeURIComponent(`Chauffeur : ${driverName}\n\nDécris ton problème ici :\n`);
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
                  <p style={{ color: "var(--text-muted)", fontSize: 13 }}>
                    Un souci avec une course, un chauffeur, ou l'application ? Précise ton pseudo et,
                    si besoin, la course concernée — ça aide à traiter la demande plus vite.
                  </p>
                  <a
                    href={`mailto:${ADMIN_EMAIL}?subject=${mailSubject}&body=${mailBody}`}
                    style={{ ...styles.categoryBtn, textDecoration: "none" }}
                  >
                    <span style={styles.categoryBtnLeft}><Mail size={16} /> Envoyer un email</span>
                    <span style={{ color: "var(--text-faint)" }}>›</span>
                  </a>
                  {adminPhone ? (
                    <a
                      href={`sms:${adminPhone.replace(/\s/g, "")}`}
                      style={{ ...styles.categoryBtn, textDecoration: "none" }}
                    >
                      <span style={styles.categoryBtnLeft}><MessageCircle size={16} /> Envoyer un SMS</span>
                      <span style={{ color: "var(--text-faint)" }}>›</span>
                    </a>
                  ) : (
                    <p style={{ color: "var(--text-faint)", fontSize: 12 }}>
                      Numéro de l'administrateur non renseigné pour l'instant — passe par email.
                    </p>
                  )}
                </div>
              );
            })()}
          </div>
        </div>
      )}


      {showAdminPanel && isAdmin && (
        <div style={styles.modalOverlay} onClick={() => setShowAdminPanel(false)}>
          <div
            style={{ ...styles.modalCard, maxWidth: 500, maxHeight: "80vh" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={styles.modalHeader}>
              <h2 style={{ ...styles.modalTitle, display: "flex", alignItems: "center", gap: 8 }}><Shield size={18} /> Administration</h2>
              <button onClick={() => setShowAdminPanel(false)} style={styles.iconBtn}>
                <X size={16} />
              </button>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 6 }}>
              {adminDriverNames.length} chauffeur{adminDriverNames.length > 1 ? "s" : ""} inscrit{adminDriverNames.length > 1 ? "s" : ""}.
              Bannir un chauffeur le déconnecte immédiatement et l'empêche de se reconnecter.
            </p>
            <p style={{ color: authSync?.error ? "#E5484D" : "var(--text-faint)", fontSize: 12, marginBottom: 16 }}>
              {authSync === "loading" ? "Synchronisation avec Firebase…"
                : authSync?.error ? `Synchro Firebase impossible : ${authSync.error}`
                : authSync?.removed?.length > 0 ? `Synchronisé avec Firebase — retiré${authSync.removed.length > 1 ? "s" : ""} : ${authSync.removed.join(", ")}.`
                : authSync ? "Synchronisé avec Firebase." : ""}
            </p>
            <div style={{ marginBottom: 16 }}>
              <button
                onClick={async () => {
                  setEmailRepairStatus("loading");
                  try {
                    const res = await backfillProfileEmails();
                    setEmailRepairStatus(res);
                  } catch (e) {
                    setEmailRepairStatus({ error: e.message || "Échec" });
                  }
                }}
                disabled={emailRepairStatus === "loading"}
                style={{ ...styles.btnGhost, fontSize: 12.5, padding: "8px 12px" }}
              >
                {emailRepairStatus === "loading" ? "Réparation en cours…" : "Réparer les emails manquants"}
              </button>
              {emailRepairStatus && emailRepairStatus !== "loading" && (
                <p style={{ color: emailRepairStatus.error ? "#E5484D" : "var(--text-muted)", fontSize: 12, marginTop: 6 }}>
                  {emailRepairStatus.error
                    ? `Erreur : ${emailRepairStatus.error}`
                    : `${emailRepairStatus.updated} profil(s) complété(s) sur ${emailRepairStatus.checked} vérifié(s). ${emailRepairStatus.authUserCount} compte(s) Firebase Auth trouvé(s).${emailRepairStatus.authError ? ` Erreur Auth : ${emailRepairStatus.authError}` : ""}`}
                </p>
              )}
              {emailRepairStatus?.missing?.length > 0 && (
                <div style={{ marginTop: 4 }}>
                  <p style={{ color: "var(--text-muted)", fontSize: 12, margin: "0 0 6px" }}>
                    Toujours sans email — choisis le bon compte ci-dessous si tu le reconnais :
                  </p>
                  {emailRepairStatus.missing.map((name) => {
                    const candidates = emailRepairStatus.suggestions?.[name] || [];
                    return (
                      <div key={name} style={{ marginBottom: 8 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 700 }}>{name}</div>
                        {candidates.length === 0 ? (
                          <div style={{ fontSize: 11.5, color: "var(--text-faint)" }}>Aucun compte Auth ressemblant trouvé.</div>
                        ) : (
                          candidates.map((c) => (
                            <button
                              key={c.email}
                              onClick={async () => {
                                await assignProfileEmail(name, c.email);
                                setEmailRepairStatus((prev) => ({
                                  ...prev,
                                  missing: prev.missing.filter((n) => n !== name),
                                }));
                              }}
                              style={{ ...styles.btnGhost, fontSize: 11.5, padding: "4px 8px", marginRight: 6, marginTop: 3 }}
                            >
                              {c.email}{c.displayName ? ` (${c.displayName})` : " (sans nom)"}
                            </button>
                          ))
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {[...adminDriverNames]
                .sort((a, b) => a.localeCompare(b))
                .map((name) => {
                  const p = profiles[name] || {};
                  const isOnline = positions[name]?.updatedAt && Date.now() - positions[name].updatedAt < 15 * 60 * 1000;
                  return (
                  <div
                    key={name}
                    style={{
                      display: "flex", alignItems: "center", justifyContent: "space-between",
                      background: "var(--surface-card)", border: "1px solid var(--border-strong)", borderRadius: 8, padding: "10px 12px",
                      opacity: p.deleted ? 0.5 : 1,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 700, fontSize: 14 }}>
                        {name} {name === driverName && "(toi)"}{" "}
                        <span style={{ fontSize: 11, fontWeight: 600, color: isOnline ? "var(--positive-text)" : "var(--text-faint)", display: "inline-flex", alignItems: "center", gap: 4 }}>
                          <span style={{ width: 6, height: 6, borderRadius: "50%", background: isOnline ? "#3BD07A" : "var(--text-faint)", display: "inline-block" }} />
                          {isOnline ? "en ligne" : "hors ligne"}
                        </span>
                      </div>
                      <div style={{ fontSize: 12, color: "var(--text-faint)" }}>
                        {p.email || "email inconnu"} {p.phone && `· ${p.phone}`}
                        {p.licenseNumber && ` · Licence ${p.licenseNumber}`}
                        {p.commune && ` · ${p.commune}`}
                      </div>
                      {p.deleted ? (
                        <div style={{ fontSize: 12, color: "#E5484D", marginTop: 2 }}>Compte supprimé</div>
                      ) : p.banned && (
                        <div style={{ fontSize: 12, color: "#E5484D", marginTop: 2 }}>
                          Banni {p.bannedReason && `— ${p.bannedReason}`}
                        </div>
                      )}
                    </div>
                    {name !== driverName && (
                      <div style={{ display: "flex", gap: 6 }}>
                        {p.deleted ? (
                          <button
                            onClick={() => restoreDriverAccount(name)}
                            style={{ ...styles.btnGhost, borderColor: "#3BD07A", color: "var(--positive-text)", fontSize: 12, padding: "6px 10px" }}
                          >
                            Restaurer
                          </button>
                        ) : (
                          <>
                            <button
                              onClick={async () => {
                                if (p.banned) {
                                  await setDriverBanned(name, false);
                                } else {
                                  setBanTarget(name);
                                  setBanReason("");
                                }
                              }}
                              style={{
                                ...styles.btnGhost,
                                borderColor: p.banned ? "#3BD07A" : "#E5484D",
                                color: p.banned ? "var(--positive-text)" : "#E5484D",
                                fontSize: 12, padding: "6px 10px",
                              }}
                            >
                              {p.banned ? "Réactiver" : "Bannir"}
                            </button>
                            <button
                              onClick={() => { setDeleteStatus(null); setDeleteTarget(name); }}
                              style={{ ...styles.btnGhost, borderColor: "#E5484D", color: "#E5484D", fontSize: 12, padding: "6px 10px" }}
                            >
                              Supprimer
                            </button>
                          </>
                        )}
                      </div>
                    )}
                  </div>
                  );
                })}
            </div>
          </div>
        </div>
      )}

      {showDeleteMyAccount && (() => {
        // Courses qu'on ne peut pas laisser en plan : celles que le chauffeur a prises ou
        // demandées, et les siennes déjà acceptées par un collègue. Il doit d'abord les
        // terminer ou les relâcher. Ses courses encore libres sont archivées automatiquement.
        const ACTIVE = ["en_attente", "prise", "en_cours"];
        const seen = new Map();
        [...myRides, ...rides].forEach((r) => { if (!r.deleted) seen.set(r.id, r); });
        const mine = [...seen.values()];
        const blocking = mine.filter((r) => ACTIVE.includes(r.status)
          && (r.postedBy === driverName || r.takenBy === driverName || r.pendingBy === driverName));
        const freeOwn = mine.filter((r) => r.postedBy === driverName && r.status === "disponible");
        const close = () => { if (deleteMyStatus !== "loading") setShowDeleteMyAccount(false); };
        return (
          // Ouverte depuis l'écran Compte (wizardOverlay, zIndex 200) : elle doit passer par-dessus.
          <div style={{ ...styles.modalOverlay, zIndex: 300 }} onClick={close}>
            <div style={{ ...styles.modalCard, maxWidth: 400 }} onClick={(e) => e.stopPropagation()}>
              <div style={styles.modalHeader}>
                <h2 style={styles.modalTitle}>Supprimer mon compte</h2>
                <button onClick={close} style={styles.iconBtn}>
                  <X size={16} />
                </button>
              </div>
              {blocking.length > 0 ? (
                <>
                  <p style={{ color: "var(--text-muted)", fontSize: 13.5, marginBottom: 12 }}>
                    Tu as encore {blocking.length} course{blocking.length > 1 ? "s" : ""} en cours ou en attente
                    (prise{blocking.length > 1 ? "s" : ""} par toi, ou acceptée{blocking.length > 1 ? "s" : ""} par un collègue).
                    Termine-{blocking.length > 1 ? "les" : "la"} ou relâche-{blocking.length > 1 ? "les" : "la"} d'abord, puis reviens ici.
                  </p>
                  <div style={styles.modalActions}>
                    <button onClick={close} style={styles.btnGhost}>Fermer</button>
                  </div>
                </>
              ) : (
                <>
                  <p style={{ color: "var(--text-muted)", fontSize: 13.5, marginBottom: 12 }}>
                    Ton compte sera supprimé définitivement : tu ne pourras plus te connecter, et ta fiche, ta position,
                    tes groupes et ton numéro de licence seront effacés.
                    {freeOwn.length > 0 && ` Tes ${freeOwn.length > 1 ? `${freeOwn.length} courses encore libres seront retirées` : "course encore libre sera retirée"} du tableau.`}
                    {" "}Les courses déjà faites restent dans l'historique de tes collègues.
                  </p>
                  <label style={styles.fieldLabel}>Pour confirmer, tape ton mot de passe</label>
                  <PasswordInput
                    autoComplete="current-password"
                    value={deleteMyPassword}
                    onChange={(e) => setDeleteMyPassword(e.target.value)}
                    style={{ ...styles.input, width: "100%", marginBottom: 12 }}
                  />
                  {deleteMyStatus?.error && (
                    <p style={{ color: "#E5484D", fontSize: 12.5, marginBottom: 12 }}>{deleteMyStatus.error}</p>
                  )}
                  <div style={styles.modalActions}>
                    <button onClick={close} style={styles.btnGhost} disabled={deleteMyStatus === "loading"}>
                      Annuler
                    </button>
                    <button
                      onClick={async () => {
                        setDeleteMyStatus("loading");
                        try {
                          await deleteOwnAccount(deleteMyPassword, async () => {
                            if (watchIdRef.current != null) {
                              navigator.geolocation.clearWatch(watchIdRef.current);
                              watchIdRef.current = null;
                            }
                            localStorage.setItem("rp-sharing-enabled", "0");
                            for (const r of freeOwn) await archiveRide(r.id, driverName).catch(() => {});
                          });
                          // Le compte n'existe plus : l'écouteur d'authentification ramène à l'écran de connexion.
                          setShowDeleteMyAccount(false);
                          setDeleteMyStatus(null);
                        } catch (e) {
                          const code = e?.code || "";
                          setDeleteMyStatus({
                            error: code === "auth/wrong-password" || code === "auth/invalid-credential" || code === "auth/missing-password"
                              ? "Mot de passe incorrect."
                              : code === "auth/too-many-requests"
                                ? "Trop d'essais. Réessaie dans quelques minutes."
                                : "La suppression a échoué. Vérifie ta connexion internet et réessaie.",
                          });
                        }
                      }}
                      disabled={deleteMyStatus === "loading" || !deleteMyPassword}
                      style={{ ...styles.btnPrimary, background: "#E5484D" }}
                    >
                      {deleteMyStatus === "loading" ? "Suppression…" : "Supprimer définitivement"}
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        );
      })()}

      {deleteTarget && (
        <div style={styles.modalOverlay} onClick={() => setDeleteTarget(null)}>
          <div style={{ ...styles.modalCard, maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHeader}>
              <h2 style={styles.modalTitle}>Supprimer {deleteTarget}</h2>
              <button onClick={() => setDeleteTarget(null)} style={styles.iconBtn}>
                <X size={16} />
              </button>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 12 }}>
              Son compte sera supprimé de Firebase : il ne pourra plus se connecter, sa fiche, sa position
              et sa licence seront effacées (le numéro de licence redevient libre). C'est définitif — il
              devra se réinscrire. Ses courses et messages passés restent dans l'historique.
            </p>
            {deleteStatus?.error && (
              <p style={{ color: "#E5484D", fontSize: 12.5, marginBottom: 12 }}>Échec de la suppression : {deleteStatus.error}</p>
            )}
            <div style={styles.modalActions}>
              <button onClick={() => setDeleteTarget(null)} style={styles.btnGhost}>
                Annuler
              </button>
              <button
                onClick={async () => {
                  setDeleteStatus("loading");
                  try {
                    await deleteDriverAccount(deleteTarget);
                    // La liste admin filtre sur les comptes encore actifs : on retire le nom tout de suite.
                    setAuthSync((prev) => (prev?.activeNames
                      ? { ...prev, activeNames: prev.activeNames.filter((n) => n !== deleteTarget) }
                      : prev));
                    setDeleteStatus(null);
                    setDeleteTarget(null);
                  } catch (e) {
                    setDeleteStatus({ error: e.message || "Échec" });
                  }
                }}
                disabled={deleteStatus === "loading"}
                style={{ ...styles.btnPrimary, background: "#E5484D" }}
              >
                {deleteStatus === "loading" ? "Suppression…" : "Supprimer définitivement"}
              </button>
            </div>
          </div>
        </div>
      )}

      {banTarget && (
        <div style={styles.modalOverlay} onClick={() => setBanTarget(null)}>
          <div style={{ ...styles.modalCard, maxWidth: 380 }} onClick={(e) => e.stopPropagation()}>
            <div style={styles.modalHeader}>
              <h2 style={styles.modalTitle}>Bannir {banTarget}</h2>
              <button onClick={() => setBanTarget(null)} style={styles.iconBtn}>
                <X size={16} />
              </button>
            </div>
            <p style={{ color: "var(--text-muted)", fontSize: 13, marginBottom: 12 }}>
              Ce chauffeur sera déconnecté immédiatement et ne pourra plus se reconnecter tant que tu ne le réactives pas.
            </p>
            <label style={styles.fieldLabel}>
              Raison (optionnel, visible par toi seulement)
              <textarea
                value={banReason}
                onChange={(e) => setBanReason(e.target.value)}
                placeholder="Ex : comportement inapproprié, licence invalide…"
                style={{ ...styles.input, minHeight: 70, width: "100%" }}
              />
            </label>
            <div style={styles.modalActions}>
              <button onClick={() => setBanTarget(null)} style={styles.btnGhost}>
                Annuler
              </button>
              <button
                onClick={async () => {
                  await setDriverBanned(banTarget, true, banReason);
                  setBanTarget(null);
                }}
                style={{ ...styles.btnPrimary, background: "#E5484D" }}
              >
                Confirmer le bannissement
              </button>
            </div>
          </div>
        </div>
      )}

      {showMyCoursesPanel && (
        <div style={tabPanelStyle}>
          <div style={styles.fullPageHeader}>
            <span style={{ width: 38 }} />
            <h2 style={styles.fullPageTitle}>Mes courses</h2>
            <button onClick={() => setShowMyCoursesPanel(false)} style={styles.wizardNavBtn} aria-label="Fermer">
              <X size={20} />
            </button>
          </div>
          <div style={styles.wizardBody}>
            <div style={{ display: "flex", gap: 8, marginBottom: 18 }}>
              {[
                { id: "liste", label: "Liste", icon: List },
                { id: "calendrier", label: "Calendrier", icon: CalendarDays },
              ].map((t) => (
                <button
                  key={t.id}
                  onClick={() => setMyCoursesView(t.id)}
                  style={{
                    flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 7,
                    borderRadius: 10, padding: "11px 0", fontSize: 14, fontWeight: 700, cursor: "pointer",
                    border: myCoursesView === t.id ? "1.5px solid #FFB43A" : "1.5px solid var(--border-subtle)",
                    background: myCoursesView === t.id ? "rgba(255,180,58,0.12)" : "transparent",
                    color: myCoursesView === t.id ? "var(--accent-text)" : "var(--text-tertiary)",
                  }}
                >
                  <t.icon size={16} /> {t.label}
                </button>
              ))}
            </div>

            {myCoursesView === "calendrier" ? renderMyCoursesCalendar() : (<>
            <div style={{ ...styles.myCoursesSectionTitle, color: MY_TAKEN_COLOR }}>
              <Car size={13} /> Courses prises ({myTakenRides.length})
            </div>
            {myTakenRides.length === 0 ? (
              <p style={{ color: "var(--text-faint)", fontSize: 13, marginBottom: 26 }}>
                Aucune course prise pour l'instant — les courses que tu prends à d'autres chauffeurs apparaîtront ici.
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, marginBottom: 26 }}>
                {myTakenRides.map((r) => renderMyCourseCard(r))}
              </div>
            )}

            <div style={{ ...styles.myCoursesSectionTitle, color: MY_POSTED_COLOR }}>
              <Send size={13} /> Courses données ({myPostedRides.length})
            </div>
            {myPostedRides.length === 0 ? (
              <p style={{ color: "var(--text-faint)", fontSize: 13 }}>
                Aucune course donnée pour l'instant — les courses que tu postes toi-même apparaîtront ici.
              </p>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                {myPostedRides.map((r) => renderMyCourseCard(r))}
              </div>
            )}
            </>)}
          </div>
        </div>
      )}

      {showMessagesPanel && (
        <div style={tabPanelStyle}>
          <div style={{ ...styles.fullPageHeader, paddingTop: "calc(env(safe-area-inset-top, 0px) + 16px)" }}>
            <span style={{ width: 38 }} />
            <h2 style={{ ...styles.fullPageTitle, display: "flex", alignItems: "center", justifyContent: "center", gap: 8 }}>
              <MessageCircle size={18} /> Messages
              {totalUnreadMessages > 0 && (
                <span style={{ ...styles.navBadge, position: "static", fontSize: 11, height: 18, minWidth: 18, borderRadius: 9 }}>
                  {totalUnreadMessages > 9 ? "9+" : totalUnreadMessages}
                </span>
              )}
            </h2>
            <button onClick={() => setShowMessagesPanel(false)} style={styles.wizardNavBtn} aria-label="Fermer">
              <X size={20} />
            </button>
          </div>
          <div style={{ ...styles.wizardBody, padding: "8px 0 20px" }}>
            {conversations.length === 0 ? (
              <div style={{ textAlign: "center", padding: "56px 32px", color: "var(--text-muted)" }}>
                <div style={styles.chatEmptyIcon}><MessageCircle size={26} /></div>
                <div style={{ fontWeight: 800, fontSize: 16, color: "var(--text-primary)", marginBottom: 6 }}>Aucune conversation</div>
                <div style={{ fontSize: 13.5, lineHeight: 1.5 }}>
                  Elles apparaissent ici dès qu'une course que tu as postée ou prise a un message.
                </div>
              </div>
            ) : (
              conversations.map((c) => {
                const unread = c.unread > 0;
                return (
                  <button
                    key={c.rideId}
                    onClick={() => { setChatRideId(c.rideId); setShowMessagesPanel(false); }}
                    style={styles.chatListRow}
                  >
                    <div style={styles.chatAvatar}>{chatInitials(c.otherParty)}</div>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                        <span style={{ flex: 1, minWidth: 0, fontWeight: 800, fontSize: 15, color: "var(--text-primary)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {c.otherParty || "?"}
                        </span>
                        <span className="rp-meter" style={{ fontSize: 11.5, flexShrink: 0, color: unread ? "var(--accent-text)" : "var(--text-faint)", fontWeight: unread ? 800 : 600 }}>
                          {chatListTime(c.last.createdAt)}
                        </span>
                      </div>
                      {c.ride && (
                        <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 12, color: "var(--text-muted)", marginTop: 2, whiteSpace: "nowrap", overflow: "hidden" }}>
                          <MapPin size={11} style={{ flexShrink: 0 }} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{c.ride.depart} → {c.ride.arrivee}</span>
                        </div>
                      )}
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 4 }}>
                        <span style={{
                          flex: 1, minWidth: 0, fontSize: 13.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
                          color: unread ? "var(--text-primary)" : "var(--text-muted)", fontWeight: unread ? 700 : 500,
                        }}>
                          {c.last.senderName === driverName ? "Toi : " : ""}{c.last.text}
                        </span>
                        {unread && (
                          <span style={{ ...styles.navBadge, position: "static", flexShrink: 0, background: "#FFB43A", color: "#1A1206", border: "none", height: 20, minWidth: 20, borderRadius: 10, fontSize: 11 }}>
                            {c.unread > 9 ? "9+" : c.unread}
                          </span>
                        )}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {chatRideId && (() => {
        const chatRide = rides.find((r) => r.id === chatRideId);
        const otherParty = chatRide
          ? (chatRide.postedBy === driverName ? chatRide.takenBy || chatRide.pendingBy : chatRide.postedBy)
          : null;
        const otherPhone = otherParty ? profiles[otherParty]?.phone : null;
        const canSend = chatInput.trim().length > 0;
        return (
        <div style={{
          ...styles.wizardOverlay,
          // Calé sur la zone visible : le clavier ne recouvre plus la saisie.
          ...(chatViewport ? { bottom: "auto", top: chatViewport.top, height: chatViewport.height } : {}),
        }}>
          <div style={styles.chatHeader}>
            <button onClick={() => setChatRideId(null)} style={styles.chatHeaderBtn} aria-label="Retour">
              <ChevronLeft size={24} />
            </button>
            <div style={{ ...styles.chatAvatar, width: 40, height: 40, fontSize: 14 }}>{chatInitials(otherParty)}</div>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ fontWeight: 800, fontSize: 16, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {otherParty || "Discussion"}
              </div>
              {chatRide && (
                <div style={{ fontSize: 12, color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {chatRide.date ? `${formatRideDate(chatRide.date)}${chatRide.heure ? ` · ${chatRide.heure}` : ""} · ` : ""}
                  {chatRide.depart} → {chatRide.arrivee}
                </div>
              )}
            </div>
            {otherPhone && (
              <a href={`tel:${otherPhone.replace(/\s/g, "")}`} style={{ ...styles.chatHeaderBtn, color: "#3BD07A", background: "rgba(59,208,122,0.12)" }} aria-label={`Appeler ${otherParty}`}>
                <Phone size={19} />
              </a>
            )}
          </div>

          <div ref={chatScrollRef} style={styles.chatScroll}>
            {chatMessages.length === 0 && (
              <div style={{ margin: "auto", textAlign: "center", padding: "0 24px", color: "var(--text-muted)" }}>
                <div style={styles.chatEmptyIcon}><MessageCircle size={26} /></div>
                <div style={{ fontWeight: 800, fontSize: 15, color: "var(--text-primary)", marginBottom: 4 }}>Démarre la discussion</div>
                <div style={{ fontSize: 13 }}>Écris un message ou choisis une réponse rapide ci-dessous.</div>
              </div>
            )}
            {chatMessages.map((m, i) => {
              const isMe = m.senderName === driverName;
              const prev = chatMessages[i - 1];
              const next = chatMessages[i + 1];
              const newDay = !prev || new Date(prev.createdAt).toDateString() !== new Date(m.createdAt).toDateString();
              const joinPrev = !newDay && prev.senderName === m.senderName && m.createdAt - prev.createdAt < CHAT_GROUP_GAP_MS;
              const joinNext = next && next.senderName === m.senderName && next.createdAt - m.createdAt < CHAT_GROUP_GAP_MS
                && new Date(next.createdAt).toDateString() === new Date(m.createdAt).toDateString();
              const r = 18, tight = 5;
              const radius = isMe
                ? `${r}px ${joinPrev ? tight : r}px ${joinNext ? tight : r}px ${r}px`
                : `${joinPrev ? tight : r}px ${r}px ${r}px ${joinNext ? tight : r}px`;
              return (
                <React.Fragment key={m.id}>
                  {newDay && (
                    <div style={styles.chatDaySep}><span style={styles.chatDayPill}>{chatDayLabel(m.createdAt)}</span></div>
                  )}
                  <div style={{
                    alignSelf: isMe ? "flex-end" : "flex-start",
                    maxWidth: "80%",
                    marginTop: joinPrev ? 2 : 10,
                    background: isMe ? "#FFB43A" : "var(--surface-tile)",
                    color: isMe ? "#1A1206" : "var(--text-primary)",
                    padding: "9px 13px 6px",
                    borderRadius: radius,
                    fontSize: 15,
                    fontWeight: 500,
                    lineHeight: 1.4,
                    whiteSpace: "pre-wrap",
                    overflowWrap: "anywhere",
                  }}>
                    {m.text}
                    <span style={{ display: "block", textAlign: "right", fontSize: 10.5, marginTop: 2, opacity: isMe ? 0.6 : 0.55, fontWeight: 600 }}>
                      {chatTime(m.createdAt)}
                    </span>
                  </div>
                </React.Fragment>
              );
            })}
          </div>

          <div style={styles.chatComposer}>
            <div style={styles.chatQuickRow}>
              {CHAT_QUICK_REPLIES.map((q) => (
                <button key={q} onClick={() => handleSendMessage(q)} style={styles.chatQuickChip}>{q}</button>
              ))}
            </div>
            <div style={{ display: "flex", gap: 8, alignItems: "flex-end", padding: "0 12px" }}>
              <textarea
                ref={chatInputRef}
                rows={1}
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                onKeyDown={(e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSendMessage(); } }}
                placeholder="Écrire un message…"
                style={styles.chatInput}
              />
              <button
                onClick={() => handleSendMessage()}
                disabled={!canSend}
                aria-label="Envoyer"
                style={{
                  ...styles.chatSendBtn,
                  background: canSend ? "#FFB43A" : "var(--surface-tile)",
                  color: canSend ? "#1A1206" : "var(--text-faint)",
                  cursor: canSend ? "pointer" : "default",
                }}
              >
                <Send size={18} />
              </button>
            </div>
          </div>
        </div>
        );
      })()}
    </div>
  );
}
