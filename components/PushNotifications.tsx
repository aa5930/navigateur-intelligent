"use client";

import { useEffect, useState } from "react";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

function encodeApplicationServerKey(value: string): ArrayBuffer {
  const padding = "=".repeat((4 - (value.length % 4)) % 4);
  const base64 = (value + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = window.atob(base64);
  const bytes = Uint8Array.from(raw, (character) => character.charCodeAt(0));
  return bytes.buffer as ArrayBuffer;
}

export default function PushNotifications() {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission | "unsupported">("unsupported");
  const [active, setActive] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");

  useEffect(() => {
    const available = typeof window !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
    setSupported(available);
    if (!available) return;
    setPermission(Notification.permission);
    void navigator.serviceWorker.register("/sw.js").then(async (registration) => {
      const subscription = await registration.pushManager.getSubscription();
      setActive(Boolean(subscription));
    }).catch(() => setMessage("Le service de notifications n'a pas pu être initialisé sur ce navigateur."));
  }, []);

  async function enable() {
    const supabase = getSupabaseBrowserClient();
    const publicKey = process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY;
    if (!supabase) {
      setMessage("Connecte-toi à ton compte avant d'activer les notifications.");
      return;
    }
    if (!publicKey) {
      setMessage("La configuration des notifications n'est pas encore terminée sur le serveur.");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const { data: { session } } = await supabase.auth.getSession();
      if (!session) throw new Error("Connecte-toi à ton compte avant d'activer les notifications.");
      const result = await Notification.requestPermission();
      setPermission(result);
      if (result !== "granted") throw new Error("L'autorisation des notifications n'a pas été accordée.");
      const registration = await navigator.serviceWorker.register("/sw.js");
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: encodeApplicationServerKey(publicKey),
      });
      const response = await fetch("/api/push/subscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
        body: JSON.stringify({ subscription: subscription.toJSON() }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Impossible d'enregistrer cet appareil.");
      setActive(true);
      setMessage("Notifications activées sur cet appareil.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Activation impossible.");
    } finally {
      setBusy(false);
    }
  }

  async function sendTest() {
    const supabase = getSupabaseBrowserClient();
    setBusy(true);
    setMessage("");
    try {
      const { data: { session } } = await supabase?.auth.getSession() ?? { data: { session: null } };
      if (!session) throw new Error("Connecte-toi à ton compte pour tester les notifications.");
      const response = await fetch("/api/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
        body: JSON.stringify({ eventType: "test", title: "Test des notifications", body: "Parfait ! Les notifications de Trajet arrivent bien sur cet appareil." }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "L’envoi du test a échoué.");
      if (data.sent > 0) setMessage("Notification de test envoyée. Vérifie ton téléphone.");
      else setMessage("Aucun appareil inscrit n’a reçu le test. Réactive les notifications sur cet appareil.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Impossible d’envoyer le test.");
    } finally {
      setBusy(false);
    }
  }

  async function disable() {
    setBusy(true);
    setMessage("");
    try {
      const supabase = getSupabaseBrowserClient();
      const { data: { session } } = await supabase?.auth.getSession() ?? { data: { session: null } };
      if (!session) throw new Error("Connecte-toi à ton compte pour désactiver les notifications.");
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = await registration?.pushManager.getSubscription();
      if (subscription) {
        await fetch("/api/push/subscribe", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
          body: JSON.stringify({ endpoint: subscription.endpoint }),
        });
        await subscription.unsubscribe();
      }
      setActive(false);
      setMessage("Notifications désactivées sur cet appareil.");
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Désactivation impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="push-panel" aria-label="Notifications sur téléphone">
      <div className="push-panel-copy">
        <span className="account-kicker">ALERTES SUR TÉLÉPHONE</span>
        <strong>Notifications de Trajet</strong>
        <p>{!supported ? "Les notifications push ne sont pas prises en charge par ce navigateur." : active ? "Cet appareil est inscrit pour recevoir les alertes." : "Autorise les notifications pour recevoir les informations importantes de tes tournées."}</p>
      </div>
      {supported && (
        <div className="push-actions">
          <button type="button" className={active ? "account-secondary" : "account-google"} onClick={active ? disable : enable} disabled={busy || permission === "denied"}>
            {busy ? "Patiente…" : active ? "Désactiver" : "Activer les notifications"}
          </button>
          {active && <button type="button" className="account-secondary" onClick={sendTest} disabled={busy}>Envoyer un test</button>}
        </div>
      )}
      {permission === "denied" && <p className="push-message">Les notifications sont bloquées dans les réglages du navigateur.</p>}
      {message && <p className="push-message" role="status">{message}</p>}
      <small>Les alertes sont facultatives. Elles ne remplacent pas les consignes vocales de navigation et ne doivent pas être consultées en conduisant.</small>
    </section>
  );
}