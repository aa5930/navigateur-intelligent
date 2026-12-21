"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type TourStep = {
  id: string;
  kind: "Chargement" | "Livraison" | "Retour au dépôt" | "Étape";
  place: string;
  detail?: string;
};

type LoginEvent = { id: string; created_at: string; metadata: { email?: string | null } | null };

type HistoryTour = {
  id: string;
  title: string;
  plan_day: string | null;
  departure_time: string | null;
  status: string;
  created_at: string;
  tour_stops: {
    position: number;
    kind: string;
    place: string;
    completed_at: string | null;
  }[];
};

export default function AccountHistory({
  steps,
  planDay,
  departureTime,
  sourceText,
  routeSaveToken,
  onSavedTourIdChange,
}: {
  steps: TourStep[];
  planDay: string;
  departureTime: string;
  sourceText: string;
  routeSaveToken: number;
  onSavedTourIdChange: (id: string | null) => void;
}) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [history, setHistory] = useState<HistoryTour[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [historyLoading, setHistoryLoading] = useState(false);
  const [loginHistory, setLoginHistory] = useState<LoginEvent[]>([]);
  const [loginHistoryLoading, setLoginHistoryLoading] = useState(false);
  const lastSavedKey = useRef("");
  const lastRecordedSession = useRef("");

  async function sendAdminNotification(accessToken: string, eventType: "login" | "tour_created", title?: string) {
    try {
      await fetch("/api/notify", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${accessToken}`,
        },
        body: JSON.stringify({ eventType, title }),
      });
    } catch {
      // La sauvegarde de la tournée ne dépend pas du service de notification.
    }
  }

  async function recordActivity(
    userId: string,
    eventType: "login" | "tour_created",
    accessToken: string,
    metadata: Record<string, unknown> = {},
  ) {
    if (!supabase) return;
    const { error } = await supabase.from("activity_events").insert({
      user_id: userId,
      event_type: eventType,
      metadata,
    });
    if (error) {
      setMessage("L'activité n'a pas pu être enregistrée : " + error.message);
      return;
    }
    if (eventType === "login") {
      const { data: recentLogins } = await supabase
        .from("activity_events")
        .select("id,created_at,metadata")
        .eq("user_id", userId)
        .eq("event_type", "login")
        .order("created_at", { ascending: false })
        .limit(10);
      if (recentLogins) setLoginHistory(recentLogins as LoginEvent[]);
    }
    await sendAdminNotification(accessToken, eventType, typeof metadata.title === "string" ? metadata.title : undefined);
  }

  async function loadHistory() {
    if (!supabase || !session) return;
    setHistoryLoading(true);
    const { data, error } = await supabase
      .from("tours")
      .select("id,title,plan_day,departure_time,status,created_at,tour_stops(position,kind,place,completed_at)")
      .order("created_at", { ascending: false })
      .limit(30);
    if (error) {
      setMessage("Impossible de charger l'historique : " + error.message);
    } else {
      setHistory((data ?? []) as HistoryTour[]);
    }
    setHistoryLoading(false);
  }

  async function loadLoginHistory(userId = session?.user.id) {
    if (!supabase || !userId) return;
    setLoginHistoryLoading(true);
    const { data, error } = await supabase
      .from("activity_events")
      .select("id,created_at,metadata")
      .eq("user_id", userId)
      .eq("event_type", "login")
      .order("created_at", { ascending: false })
      .limit(10);
    if (!error) setLoginHistory((data ?? []) as LoginEvent[]);
    setLoginHistoryLoading(false);
  }

  useEffect(() => {
    if (!supabase) return;

    void supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      setSession(nextSession);
      if ((event === "SIGNED_IN" || event === "INITIAL_SESSION") && nextSession?.user) {
        const marker = nextSession.user.id + "-" + (nextSession.expires_at ?? "session");
        if (lastRecordedSession.current !== marker) {
          lastRecordedSession.current = marker;
          window.setTimeout(() => {
            void recordActivity(nextSession.user.id, "login", nextSession.access_token, {
              email: nextSession.user.email ?? null,
            });
          }, 0);
        }
      }
      if (event === "SIGNED_OUT") {
        setHistory([]);
        setLoginHistory([]);
        onSavedTourIdChange(null);
      }
    });

    return () => subscription.unsubscribe();
  }, [supabase]);

  useEffect(() => {
    if (session) {
      void loadHistory();
      void loadLoginHistory(session.user.id);
    }
  }, [session]);

  useEffect(() => {
    if (!supabase || !session || routeSaveToken <= 0 || steps.length === 0) return;
    const saveKey = session.user.id + ":" + routeSaveToken;
    if (lastSavedKey.current === saveKey) return;
    lastSavedKey.current = saveKey;

    void (async () => {
      setBusy(true);
      setMessage("Enregistrement de la tournée dans ton historique…");
      onSavedTourIdChange(null);

      const title = planDay
        ? `${planDay} — Tournée du ${new Date().toLocaleDateString("fr-FR")}`
        : `Tournée du ${new Date().toLocaleDateString("fr-FR")}`;

      const { data: tour, error: tourError } = await supabase
        .from("tours")
        .insert({
          user_id: session.user.id,
          title,
          plan_day: planDay || null,
          departure_time: departureTime || null,
          source_text: sourceText || null,
          status: "in_progress",
        })
        .select("id")
        .single();

      if (tourError || !tour) {
        setMessage("La tournée n'a pas pu être enregistrée : " + (tourError?.message ?? "erreur inconnue"));
        setBusy(false);
        return;
      }

      const stopRows = steps.map((step, position) => ({
        tour_id: tour.id,
        user_id: session.user.id,
        position,
        kind: step.kind,
        place: step.place,
        detail: step.detail ?? null,
      }));

      const { error: stopsError } = await supabase.from("tour_stops").insert(stopRows);
      if (stopsError) {
        await supabase.from("tours").delete().eq("id", tour.id);
        setMessage("Les étapes n'ont pas pu être enregistrées : " + stopsError.message);
        setBusy(false);
        return;
      }

      onSavedTourIdChange(tour.id);
      await recordActivity(session.user.id, "tour_created", session.access_token, {
        tour_id: tour.id,
        title,
        stops_count: steps.length,
      });
      setMessage("Tournée enregistrée. Elle restera disponible dans ton historique.");
      await loadHistory();
      setBusy(false);
    })();
  }, [supabase, session, routeSaveToken, steps, planDay, departureTime, sourceText]);

  async function signInWithGoogle() {
    if (!supabase) return;
    setBusy(true);
    setMessage("");
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: {
        redirectTo: window.location.origin,
        queryParams: { prompt: "select_account" },
      },
    });
    if (error) {
      setMessage("Connexion Google indisponible : " + error.message);
      setBusy(false);
    }
  }

  async function signOut() {
    if (!supabase) return;
    setBusy(true);
    const { error } = await supabase.auth.signOut();
    setBusy(false);
    setMessage(error ? "Déconnexion impossible : " + error.message : "Déconnexion effectuée.");
  }

  if (!supabase) {
    return (
      <section className="account-panel" aria-label="Compte et historique">
        <div className="account-heading">
          <div><span className="account-kicker">COMPTE ET HISTORIQUE</span><h2>Connexion et sauvegarde</h2></div>
        </div>
        <p>La connexion sera disponible après la configuration des variables Supabase sur l’hébergement.</p>
      </section>
    );
  }

  return (
    <section className="account-panel" aria-label="Compte et historique">
      <div className="account-heading">
        <div><span className="account-kicker">COMPTE ET HISTORIQUE</span><h2>Retrouver mes tournées</h2></div>
        <span className={session ? "account-status account-connected" : "account-status"}>{session ? "Connecté" : "Non connecté"}</span>
      </div>

      {session ? (
        <div className="account-user-row">
          <div className="account-user">
            <strong>{session.user.user_metadata?.full_name || "Utilisateur connecté"}</strong>
            <span>{session.user.email}</span>
          </div>
          <button type="button" className="account-secondary" onClick={signOut} disabled={busy}>Se déconnecter</button>
        </div>
      ) : (
        <div className="account-login-row">
          <p>Connecte-toi avec Google pour conserver tes trajets et les retrouver plus tard.</p>
          <button type="button" className="account-google" onClick={signInWithGoogle} disabled={busy}>
            {busy ? "Connexion…" : "Continuer avec Google"}
          </button>
        </div>
      )}

      {message && <p className="account-message" role="status">{message}</p>}

      {session && (
        <div className="history-section">
          <div className="history-heading">
            <strong>Mes dernières tournées</strong>
            <button type="button" className="account-secondary" onClick={loadHistory} disabled={historyLoading}>
              {historyLoading ? "Actualisation…" : "Actualiser"}
            </button>
          </div>
          <div className="login-history">
            <div className="history-heading">
              <strong>Connexions et ouvertures récentes</strong>
              <button type="button" className="account-secondary" onClick={() => loadLoginHistory()} disabled={loginHistoryLoading}>
                {loginHistoryLoading ? "Actualisation…" : "Actualiser"}
              </button>
            </div>
            <p className="login-history-note">Historique visible des connexions et ouvertures de Trajet avec ce compte : seules les dates et l’adresse du compte sont affichées, sans suivi caché.</p>
            {loginHistory.length === 0 ? (
              <p>Aucune connexion enregistrée pour le moment.</p>
            ) : (
              <ul className="login-history-list">
                {loginHistory.map((event) => (
                  <li key={event.id}>
                    <strong>{new Date(event.created_at).toLocaleString("fr-FR")}</strong>
                    <small>{event.metadata?.email || session.user.email || "Compte connecté"}</small>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {historyLoading && history.length === 0 ? <p>Chargement de l'historique…</p> : null}
          {!historyLoading && history.length === 0 ? <p>Aucune tournée enregistrée pour le moment. La prochaine tournée calculée sera sauvegardée automatiquement.</p> : null}
          <div className="history-list">
            {history.map((tour) => (
              <details className="history-item" key={tour.id}>
                <summary>
                  <span><strong>{tour.title}</strong><small>{new Date(tour.created_at).toLocaleString("fr-FR")}</small></span>
                  <span className="history-count">{tour.tour_stops?.length ?? 0} étapes</span>
                </summary>
                <ol>
                  {[...(tour.tour_stops ?? [])].sort((a, b) => a.position - b.position).map((stop) => (
                    <li key={stop.position}>
                      <span><strong>{stop.kind}</strong> — {stop.place}</span>
                      {stop.completed_at ? <time>{new Date(stop.completed_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</time> : <small>Non confirmée</small>}
                    </li>
                  ))}
                </ol>
              </details>
            ))}
          </div>
        </div>
      )}

      <p className="account-footnote">Chaque compte ne voit que ses propres tournées. L'historique est conservé dans la base et n'est pas effacé à la fermeture de la page.</p>
    </section>
  );
}
