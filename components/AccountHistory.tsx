"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import type { FormEvent } from "react";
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
  source_text: string | null;
  status: string;
  created_at: string;
  tour_stops: {
    position: number;
    kind: string;
    place: string;
    detail: string | null;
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
  onReplayTour,
  navigationActive,
  view,
  visible,
}: {
  steps: TourStep[];
  planDay: string;
  departureTime: string;
  sourceText: string;
  routeSaveToken: number;
  onSavedTourIdChange: (id: string | null) => void;
  onReplayTour: (tour: {
    title: string;
    planDay: string | null;
    departureTime: string | null;
    sourceText: string | null;
    steps: TourStep[];
  }) => void;
  navigationActive: boolean;
  view: "connections" | "tours";
  visible: boolean;
}) {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [history, setHistory] = useState<HistoryTour[]>([]);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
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
      .select("id,title,plan_day,departure_time,source_text,status,created_at,tour_stops(position,kind,place,detail,completed_at)")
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

  async function submitEmailAuth(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!supabase) return;
    if (authMode === "signup" && password !== confirmPassword) { setMessage("Les deux mots de passe ne correspondent pas."); return; }
    if (password.length < 8) { setMessage("Choisis un mot de passe d'au moins 8 caractères."); return; }
    setBusy(true); setMessage("");
    try {
      if (authMode === "signup") {
        const { data, error } = await supabase.auth.signUp({ email: email.trim(), password, options: { emailRedirectTo: window.location.origin } });
        if (error) throw error;
        if (!data.session) { setMessage("Compte créé. Connecte-toi avec ton adresse e-mail et ton mot de passe."); setAuthMode("login"); setPassword(""); setConfirmPassword(""); }
        else setMessage("Compte créé et connexion effectuée.");
      } else {
        const { error } = await supabase.auth.signInWithPassword({ email: email.trim(), password });
        if (error) throw error;
        setMessage("Connexion effectuée."); setPassword("");
      }
    } catch (error) { setMessage(error instanceof Error ? error.message : "Connexion impossible."); }
    finally { setBusy(false); }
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
      <section className="account-panel" aria-label="Compte et historique" hidden={!visible}>
        <div className="account-heading">
          <div><span className="account-kicker">COMPTE</span><h2>{view === "connections" ? "Connexions" : "Mes tournées"}</h2></div>
        </div>
        <p>La connexion sera disponible après la configuration des variables Supabase sur l’hébergement.</p>
      </section>
    );
  }

  return (
    <section className="account-panel" aria-label="Compte et historique" hidden={!visible}>
      <div className="account-heading">
        <div><span className="account-kicker">ESPACE PERSONNEL</span><h2>{view === "connections" ? "Connexions" : "Mes tournées"}</h2></div>
        <span className={session ? "account-status account-connected" : "account-status"}>{session ? "Connecté" : "Non connecté"}</span>
      </div>

      {view === "connections" && (session ? (
        <div className="account-user-row">
          <div className="account-user">
            <strong>{session.user.user_metadata?.full_name || "Utilisateur connecté"}</strong>
            <span>{session.user.email}</span>
          </div>
          <button type="button" className="account-secondary" onClick={signOut} disabled={busy}>Se déconnecter</button>
        </div>
      ) : (
        <form className="account-auth-form" onSubmit={submitEmailAuth}>
          <p>Utilise ton adresse e-mail comme identifiant et choisis ton propre mot de passe.</p>
          <div className="account-auth-tabs">
            <button type="button" className={authMode === "login" ? "active" : ""} onClick={() => { setAuthMode("login"); setMessage(""); }}>Se connecter</button>
            <button type="button" className={authMode === "signup" ? "active" : ""} onClick={() => { setAuthMode("signup"); setMessage(""); }}>Créer un compte</button>
          </div>
          <label>Adresse e-mail<input type="email" autoComplete="email" value={email} onChange={(event) => setEmail(event.target.value)} placeholder="nom@exemple.fr" required /></label>
          <label>Mot de passe<input type="password" autoComplete={authMode === "login" ? "current-password" : "new-password"} value={password} onChange={(event) => setPassword(event.target.value)} minLength={8} required /></label>
          {authMode === "signup" && <label>Confirmer le mot de passe<input type="password" autoComplete="new-password" value={confirmPassword} onChange={(event) => setConfirmPassword(event.target.value)} minLength={8} required /></label>}
          <button type="submit" className="account-google" disabled={busy}>{busy ? "Patiente…" : authMode === "login" ? "Se connecter" : "Créer mon compte"}</button>
          {authMode === "signup" && <small>L’adresse e-mail sert d’identifiant. Aucun lien de validation n’est demandé.</small>}
        </form>
      ))}

      {message && <p className="account-message" role="status">{message}</p>}

      {view === "connections" && session && (
        <div className="login-history">
          <div className="history-heading">
            <strong>Connexions récentes</strong>
            <button type="button" className="account-secondary" onClick={() => loadLoginHistory()} disabled={loginHistoryLoading}>
              {loginHistoryLoading ? "Actualisation…" : "Actualiser"}
            </button>
          </div>
          <p className="login-history-note">Historique des connexions à ce compte.</p>
          {loginHistory.length === 0 ? <p>Aucune connexion enregistrée pour le moment.</p> : (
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
      )}

      {view === "tours" && (
        <div className="history-section">
          {!session ? <p>Connecte-toi pour retrouver les tournées enregistrées avec ton compte.</p> : <>
            <div className="history-heading">
              <strong>Mes tournées enregistrées</strong>
              <button type="button" className="account-secondary" onClick={loadHistory} disabled={historyLoading}>
                {historyLoading ? "Actualisation…" : "Actualiser"}
              </button>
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
                        <span><strong>{stop.kind}</strong> — {stop.place}{stop.detail ? " — " + stop.detail : ""}</span>
                        {stop.completed_at ? <time>{new Date(stop.completed_at).toLocaleTimeString("fr-FR", { hour: "2-digit", minute: "2-digit" })}</time> : <small>Non confirmée</small>}
                      </li>
                    ))}
                  </ol>
                  {navigationActive && <p className="history-replay-warning">Arrête d’abord le suivi GPS avant de recharger une tournée.</p>}
                  <button
                    type="button"
                    className="account-secondary history-replay-button"
                    disabled={busy || navigationActive || (tour.tour_stops?.length ?? 0) === 0}
                    onClick={() => onReplayTour({
                      title: tour.title,
                      planDay: tour.plan_day,
                      departureTime: tour.departure_time,
                      sourceText: tour.source_text,
                      steps: [...(tour.tour_stops ?? [])]
                        .sort((a, b) => a.position - b.position)
                        .map((stop, index) => ({
                          id: "replay-" + tour.id + "-" + index,
                          kind: stop.kind as TourStep["kind"],
                          place: stop.place,
                          ...(stop.detail ? { detail: stop.detail } : {}),
                        })),
                    })}
                  >
                    Recharger pour refaire cette tournée
                  </button>
                </details>
              ))}
            </div>
          </>}
        </div>
      )}

      {view === "tours" && <p className="account-footnote">Chaque compte ne voit que ses propres tournées. L'historique est conservé dans la base.</p>}
    </section>
  );
}
