import React from "react";
import ReactDOM from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import App from "./App.jsx";
import "./index.css";

// Vérifie et applique une nouvelle version dès qu'elle est disponible, pour qu'une
// PWA déjà installée sur l'écran d'accueil ne reste pas bloquée sur un ancien build.
// Une appli laissée ouverte toute la journée ne revérifie pas d'elle-même : on regarde
// toutes les heures s'il y a une nouvelle version (indispensable quand les règles Firestore
// évoluent avec l'appli — un ancien build pourrait se voir refuser ses lectures).
registerSW({
  immediate: true,
  onRegisteredSW(_url, registration) {
    if (!registration) return;
    setInterval(() => registration.update().catch(() => {}), 60 * 60 * 1000);
  },
});

// Thème choisi par le chauffeur ("auto" | "dark" | "light"), appliqué AVANT le premier
// affichage pour éviter un flash de la mauvaise couleur au démarrage.
try {
  const theme = localStorage.getItem("rp-theme");
  if (theme === "dark" || theme === "light") document.documentElement.dataset.theme = theme;
} catch (e) {
  // stockage indisponible : thème automatique
}

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
