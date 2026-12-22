"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import type { Session } from "@supabase/supabase-js";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import PointEditorMap from "@/components/PointEditorMap";

type PointKind = "Dépôt" | "Chargement" | "Livraison";
type MapPoint = {
  id: string;
  name: string;
  kind: PointKind;
  latitude: number;
  longitude: number;
  radius_m: number;
  updated_at?: string;
};

const DEFAULT_POINT = { latitude: 50.2, longitude: 3.8, radius_m: 100 };

export default function PointEditorPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [session, setSession] = useState<Session | null>(null);
  const [points, setPoints] = useState<MapPoint[]>([]);
  const [recentPoints, setRecentPoints] = useState<Omit<MapPoint, "id">[]>([]);
  const [selectedId, setSelectedId] = useState("");
  const [draft, setDraft] = useState<Omit<MapPoint, "id">>({ name: "", kind: "Chargement", ...DEFAULT_POINT });
  const [isNew, setIsNew] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");

  const isAdmin = session?.user.app_metadata?.role === "admin";
  const selected = points.find((point) => point.id === selectedId) ?? null;

  const loadPoints = useCallback(async () => {
    if (!supabase) { setLoading(false); return; }
    setLoading(true);
    const { data, error } = await supabase.from("map_points")
      .select("id,name,kind,latitude,longitude,radius_m,updated_at")
      .order("kind").order("name");
    if (error) setMessage("Impossible de charger les points : " + error.message);
    else {
      const rows = (data ?? []) as MapPoint[];
      setPoints(rows);
      if (rows.length) {
        setSelectedId((current) => rows.some((point) => point.id === current) ? current : rows[0].id);
        setIsNew(false);
      } else {
        setSelectedId("");
        setIsNew(true);
      }
    }
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    if (!supabase) { setLoading(false); return; }
    void supabase.auth.getSession().then(({ data }) => setSession(data.session));
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, next) => setSession(next));
    return () => subscription.unsubscribe();
  }, [supabase]);

  useEffect(() => {
    try {
      const raw = window.sessionStorage.getItem("trajet-last-route-points");
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setRecentPoints(parsed.filter((point) =>
          point && typeof point.name === "string" && ["Dépôt", "Chargement", "Livraison"].includes(point.kind) &&
          Number.isFinite(point.latitude) && Number.isFinite(point.longitude)
        ));
      }
    } catch { setRecentPoints([]); }
  }, []);

  useEffect(() => { void loadPoints(); }, [loadPoints]);

  useEffect(() => {
    if (selected && !isNew) {
      setDraft({
        name: selected.name, kind: selected.kind,
        latitude: selected.latitude, longitude: selected.longitude, radius_m: selected.radius_m,
      });
    }
  }, [selectedId, selected?.updated_at, isNew]);

  function choosePoint(point: MapPoint) {
    setSelectedId(point.id);
    setIsNew(false);
    setMessage("");
  }

  function chooseRecentPoint(point: Omit<MapPoint, "id">) {
    const saved = points.find((item) => item.kind === point.kind && item.name === point.name);
    if (saved) { choosePoint(saved); return; }
    setSelectedId("");
    setIsNew(true);
    setDraft({ name: point.name, kind: point.kind, latitude: point.latitude, longitude: point.longitude, radius_m: point.radius_m });
    setMessage("Point récupéré depuis le dernier itinéraire. Corrige-le puis enregistre-le.");
  }

  function newPoint() {
    setSelectedId("");
    setIsNew(true);
    setDraft({ name: "", kind: "Chargement", ...DEFAULT_POINT });
    setMessage("Nouveau point : donne-lui un nom, place le repère sur la carte puis enregistre.");
  }

  function updateDraft<K extends keyof typeof draft>(key: K, value: (typeof draft)[K]) {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function savePoint() {
    if (!supabase || !isAdmin) return;
    if (!draft.name.trim()) { setMessage("Indique le nom exact du lieu tel qu'il apparaît dans la tournée."); return; }
    if (!Number.isFinite(draft.latitude) || !Number.isFinite(draft.longitude) || draft.latitude < -90 || draft.latitude > 90 || draft.longitude < -180 || draft.longitude > 180) {
      setMessage("Les coordonnées GPS ne sont pas valides."); return;
    }
    if (!Number.isInteger(draft.radius_m) || draft.radius_m < 10 || draft.radius_m > 20000) {
      setMessage("Le rayon doit être compris entre 10 et 20 000 mètres."); return;
    }
    setSaving(true); setMessage("");
    const payload = {
      name: draft.name.trim(), kind: draft.kind,
      latitude: Number(draft.latitude), longitude: Number(draft.longitude), radius_m: Number(draft.radius_m),
      updated_at: new Date().toISOString(),
    };
    const query = isNew
      ? supabase.from("map_points").upsert(payload, { onConflict: "kind,name" }).select().single()
      : supabase.from("map_points").update(payload).eq("id", selectedId).select().single();
    const { data, error } = await query;
    if (error) setMessage("Enregistrement refusé : " + error.message);
    else {
      const point = data as MapPoint;
      setPoints((current) => [...current.filter((item) => item.id !== point.id && !(item.kind === point.kind && item.name === point.name)), point].sort((a,b) => a.kind.localeCompare(b.kind, "fr") || a.name.localeCompare(b.name, "fr")));
      setSelectedId(point.id); setIsNew(false);
      setMessage("Point enregistré. Les prochains itinéraires utiliseront ces coordonnées et ce rayon.");
    }
    setSaving(false);
  }

  async function deletePoint() {
    if (!supabase || !isAdmin || !selected) return;
    if (!window.confirm("Supprimer définitivement ce point enregistré ?")) return;
    const { error } = await supabase.from("map_points").delete().eq("id", selected.id);
    if (error) setMessage("Suppression impossible : " + error.message);
    else {
      setPoints((current) => current.filter((point) => point.id !== selected.id));
      setSelectedId(""); setIsNew(true);
      setDraft({ name: "", kind: "Chargement", ...DEFAULT_POINT });
      setMessage("Point supprimé. Le géocodage standard sera utilisé à nouveau.");
    }
  }

  async function signIn() {
    if (!supabase) return;
    const { error } = await supabase.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.href, queryParams: { prompt: "select_account" } },
    });
    if (error) setMessage("Connexion Google impossible : " + error.message);
  }

  return (
    <main className="point-editor-shell">
      <header className="point-editor-header">
        <Link href="/" className="point-editor-back">← Retour à Trajet</Link>
        <span className="point-editor-badge">MODE ADMINISTRATEUR</span>
      </header>
      <section className="point-editor-intro">
        <p>OUTIL DE CORRECTION GPS</p>
        <h1>Édition des points</h1>
        <span>Corrige les entrées de chargement, le dépôt et les repères des lieux. Les modifications sont sauvegardées dans la base et réutilisées lors des prochains calculs.</span>
      </section>
      {!supabase ? (
        <section className="point-editor-panel">La connexion à la base Supabase n'est pas configurée sur cet hébergement.</section>
      ) : !session ? (
        <section className="point-editor-panel">
          <h2>Connexion requise</h2>
          <p>Connecte-toi avec le compte Google autorisé à modifier les points.</p>
          <button className="point-editor-primary" onClick={signIn}>Continuer avec Google</button>
        </section>
      ) : !isAdmin ? (
        <section className="point-editor-panel">
          <h2>Accès en lecture seule</h2>
          <p>Le compte <strong>{session.user.email}</strong> est connecté, mais il n'a pas le rôle administrateur pour modifier les coordonnées.</p>
          <p>Pour autoriser ce compte, son champ <code>app_metadata.role</code> doit être réglé sur <code>admin</code> dans Supabase Auth. Cette autorisation n'est pas modifiable depuis le navigateur.</p>
          <button className="point-editor-secondary" onClick={() => supabase.auth.signOut()}>Se déconnecter</button>
        </section>
      ) : (
        <div className="point-editor-layout">
          <aside className="point-editor-panel point-editor-list">
            <div className="point-editor-list-heading"><h2>Points enregistrés</h2><button className="point-editor-secondary" onClick={newPoint}>+ Nouveau</button></div>
            {recentPoints.length > 0 && <div className="point-editor-recent"><strong>Dernière tournée calculée</strong>{recentPoints.map((point, index) => (
              <button key={point.kind + point.name + index} className="point-editor-item" onClick={() => chooseRecentPoint(point)}>
                <span><strong>{point.name}</strong><small>{point.kind} · point calculé</small></span><span>＋</span>
              </button>
            ))}</div>}
            {loading ? <p>Chargement…</p> : points.length === 0 ? <p>Aucun point personnalisé enregistré.</p> : points.map((point) => (
              <button key={point.id} className={point.id === selectedId ? "point-editor-item active" : "point-editor-item"} onClick={() => choosePoint(point)}>
                <span><strong>{point.name}</strong><small>{point.kind} · {point.radius_m} m</small></span><span>›</span>
              </button>
            ))}
          </aside>
          <section className="point-editor-panel point-editor-form">
            <div className="point-editor-form-heading"><h2>{isNew ? "Créer un point" : "Modifier le point"}</h2><button className="point-editor-secondary" onClick={loadPoints}>Actualiser</button></div>
            <label>Nom exact du lieu<input value={draft.name} onChange={(event) => updateDraft("name", event.target.value)} placeholder="Ex. Carrière de Limont-Fontaine" /></label>
            <label>Type<select value={draft.kind} onChange={(event) => updateDraft("kind", event.target.value as PointKind)}><option value="Dépôt">Dépôt</option><option value="Chargement">Chargement</option><option value="Livraison">Livraison</option></select></label>
            <div className="point-editor-coordinates">
              <label>Latitude<input type="number" step="0.000001" value={draft.latitude} onChange={(event) => updateDraft("latitude", Number(event.target.value))} /></label>
              <label>Longitude<input type="number" step="0.000001" value={draft.longitude} onChange={(event) => updateDraft("longitude", Number(event.target.value))} /></label>
            </div>
            <label>Rayon de validation : <strong>{draft.radius_m} m</strong><input type="range" min="10" max="2000" step="10" value={draft.radius_m} onChange={(event) => updateDraft("radius_m", Number(event.target.value))} /><input type="number" min="10" max="20000" step="1" value={draft.radius_m} onChange={(event) => updateDraft("radius_m", Number(event.target.value))} /></label>
            <p className="point-editor-hint">Clique sur la carte pour déplacer le repère, ou fais glisser le marqueur bleu. Le cercle montre le rayon de validation. Pour les livraisons, le contour réel de la commune reste la référence de validation automatique.</p>
            <PointEditorMap latitude={draft.latitude} longitude={draft.longitude} radius={draft.radius_m} onPositionChange={(lat, lon) => setDraft((current) => ({ ...current, latitude: Number(lat.toFixed(7)), longitude: Number(lon.toFixed(7)) }))} />
            <div className="point-editor-actions"><button className="point-editor-primary" onClick={savePoint} disabled={saving}>{saving ? "Enregistrement…" : "Enregistrer le point"}</button>{!isNew && <button className="point-editor-danger" onClick={deletePoint}>Supprimer</button>}</div>
            {message && <p className="point-editor-message" role="status">{message}</p>}
          </section>
        </div>
      )}
      <p className="point-editor-footnote">Les points enregistrés sont partagés avec les tournées du site. Une correction de coordonnées ne modifie pas les contours administratifs des communes.</p>
    </main>
  );
}
