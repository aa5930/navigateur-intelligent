"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { FormEvent } from "react";
import Link from "next/link";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";
import PointEditorMap from "@/components/PointEditorMap";

type PointKind = "Dépôt" | "Chargement" | "Livraison";
type MapPoint = { id:string; name:string; kind:PointKind; latitude:number; longitude:number; radius_m:number; updated_at?:string };
type Draft = Omit<MapPoint,"id">;
const DEFAULT_POINT = { latitude:50.2, longitude:3.8, radius_m:100 };

export default function PointEditorPage() {
  const supabase = useMemo(() => getSupabaseBrowserClient(), []);
  const [username,setUsername] = useState("");
  const [password,setPassword] = useState("");
  const [loggedIn,setLoggedIn] = useState(false);
  const [points,setPoints] = useState<MapPoint[]>([]);
  const [recentPoints,setRecentPoints] = useState<Draft[]>([]);
  const [selectedId,setSelectedId] = useState("");
  const [draft,setDraft] = useState<Draft>({name:"",kind:"Chargement",...DEFAULT_POINT});
  const [isNew,setIsNew] = useState(true);
  const [loading,setLoading] = useState(false);
  const [saving,setSaving] = useState(false);
  const [message,setMessage] = useState("");

  const selected = points.find(point=>point.id===selectedId) ?? null;
  const auditRows = points.map(point => {
    const routePoint = recentPoints.find(item => item.kind === point.kind && (point.kind === "Dépôt" || item.name.trim().toLocaleLowerCase("fr") === point.name.trim().toLocaleLowerCase("fr")));
    if (!routePoint) return { point, status: "unknown" as const, detail: "Pas encore présent dans le dernier aperçu de trajet." };
    const samePosition = Math.abs(routePoint.latitude - point.latitude) < 0.000001 && Math.abs(routePoint.longitude - point.longitude) < 0.000001;
    const sameRadius = Number(routePoint.radius_m) === Number(point.radius_m);
    return { point, status: samePosition && sameRadius ? "ok" as const : "mismatch" as const, detail: !samePosition && !sameRadius ? "Coordonnées et rayon différents de la dernière tournée." : !samePosition ? "Coordonnées différentes de la dernière tournée." : "Rayon différent de la dernière tournée." };
  });
  const authArgs = {p_username:username,p_password:password};

  const loadPoints = useCallback(async () => {
    if(!supabase || !loggedIn) return;
    setLoading(true);
    const {data,error} = await supabase.rpc("admin_list_map_points",authArgs);
    if(error) setMessage("Chargement impossible : "+error.message);
    else {
      const rows=(data??[]) as MapPoint[];
      setPoints(rows);
      if(rows.length) {
        setSelectedId(current=>rows.some(point=>point.id===current)?current:rows[0].id);
        setIsNew(false);
      } else { setSelectedId(""); setIsNew(true); }
    }
    setLoading(false);
  },[supabase,loggedIn,username,password]);

  useEffect(()=>{
    try {
      const raw=window.sessionStorage.getItem("trajet-last-route-points");
      if(raw) {
        const parsed=JSON.parse(raw);
        if(Array.isArray(parsed)) setRecentPoints(parsed.filter(point=>point && typeof point.name==="string" && ["Dépôt","Chargement","Livraison"].includes(point.kind) && Number.isFinite(point.latitude) && Number.isFinite(point.longitude)));
      }
    } catch { setRecentPoints([]); }
  },[]);
  useEffect(()=>{ if(loggedIn) void loadPoints(); },[loggedIn,loadPoints]);
  useEffect(()=>{
    if(selected && !isNew) setDraft({name:selected.name,kind:selected.kind,latitude:selected.latitude,longitude:selected.longitude,radius_m:selected.radius_m});
  },[selectedId,selected?.updated_at,isNew]);

  async function signIn(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!supabase) return;
    setMessage("Vérification des identifiants…");
    const {data,error}=await supabase.rpc("admin_login",{p_username:username,p_password:password});
    if(error || data!==true) { setLoggedIn(false); setMessage("Identifiant ou mot de passe incorrect."); return; }
    setLoggedIn(true); setMessage("Connexion réussie.");
  }
  async function signOut() { setLoggedIn(false); setPassword(""); setUsername(""); setPoints([]); setSelectedId(""); setMessage("Déconnecté."); }
  function choosePoint(point:MapPoint) { setSelectedId(point.id); setIsNew(false); setMessage(""); }
  function chooseRecentPoint(point:Draft) {
    const saved=points.find(item=>item.kind===point.kind && item.name===point.name);
    if(saved) { choosePoint(saved); return; }
    setSelectedId(""); setIsNew(true); setDraft(point);
    setMessage("Point récupéré depuis le dernier itinéraire. Corrige-le puis enregistre-le.");
  }
  function newPoint() { setSelectedId(""); setIsNew(true); setDraft({name:"",kind:"Chargement",...DEFAULT_POINT}); setMessage("Nouveau point : donne-lui un nom, place le repère sur la carte puis enregistre."); }
  function updateDraft<K extends keyof Draft>(key:K,value:Draft[K]) { setDraft(current=>({...current,[key]:value})); }

  async function savePoint() {
    if(!supabase || !loggedIn) return;
    if(!draft.name.trim()) { setMessage("Indique le nom exact du lieu tel qu'il apparaît dans la tournée."); return; }
    if(!Number.isFinite(draft.latitude)||!Number.isFinite(draft.longitude)||draft.latitude < -90||draft.latitude>90||draft.longitude < -180||draft.longitude>180) { setMessage("Coordonnées GPS invalides."); return; }
    if(!Number.isInteger(draft.radius_m)||draft.radius_m<10||draft.radius_m>20000) { setMessage("Le rayon doit être compris entre 10 et 20 000 mètres."); return; }
    setSaving(true); setMessage("");
    const {data,error}=await supabase.rpc("admin_upsert_map_point",{...authArgs,p_id:isNew?null:selectedId,p_name:draft.name.trim(),p_kind:draft.kind,p_latitude:Number(draft.latitude),p_longitude:Number(draft.longitude),p_radius_m:Number(draft.radius_m)});
    if(error) setMessage("Enregistrement refusé : "+error.message);
    else {
      const point=data as MapPoint;
      setPoints(current=>[...current.filter(item=>item.id!==point.id && !(item.kind===point.kind&&item.name===point.name)),point].sort((a,b)=>a.kind.localeCompare(b.kind,"fr")||a.name.localeCompare(b.name,"fr")));
      setSelectedId(point.id); setIsNew(false); setMessage("Point enregistré. Les prochains itinéraires utiliseront ces coordonnées et ce rayon.");
    }
    setSaving(false);
  }
  async function deletePoint() {
    if(!supabase||!selected||!window.confirm("Supprimer définitivement ce point enregistré ?")) return;
    const {data,error}=await supabase.rpc("admin_delete_map_point",{...authArgs,p_id:selected.id});
    if(error||data!==true) setMessage("Suppression impossible : "+(error?.message??"point introuvable"));
    else { setPoints(current=>current.filter(point=>point.id!==selected.id)); setSelectedId(""); setIsNew(true); setDraft({name:"",kind:"Chargement",...DEFAULT_POINT}); setMessage("Point supprimé. Le géocodage standard sera utilisé à nouveau."); }
  }

  return <main className="point-editor-shell">
    <header className="point-editor-header"><Link href="/" className="point-editor-back">← Retour à Trajet</Link><span className="point-editor-badge">MODE ADMINISTRATEUR</span></header>
    <section className="point-editor-intro"><p>OUTIL DE CORRECTION GPS</p><h1>Édition des points</h1><span>Corrige les entrées de chargement, le dépôt et les repères des lieux. Les modifications sont sauvegardées et réutilisées lors des prochains calculs.</span></section>
    {!supabase ? <section className="point-editor-panel">La connexion à la base Supabase n'est pas configurée.</section> : !loggedIn ? <form className="point-editor-panel point-editor-login" onSubmit={signIn}>
      <h2>Connexion administrateur</h2><p>Connecte-toi avec ton identifiant et ton mot de passe.</p>
      <label>Identifiant<input autoComplete="username" value={username} onChange={event=>setUsername(event.target.value)} placeholder="Identifiant" required /></label>
      <label>Mot de passe<input type="password" autoComplete="current-password" value={password} onChange={event=>setPassword(event.target.value)} placeholder="Mot de passe" required /></label>
      <button className="point-editor-primary" type="submit">Se connecter</button>{message&&<p className="point-editor-message" role="status">{message}</p>}
    </form> : <><div className="point-editor-session"><span>Connecté : <strong>{username}</strong></span><button className="point-editor-secondary" onClick={signOut}>Se déconnecter</button></div>
      <section className="maintenance-agent-panel" aria-label="Centre de maintenance IA">
        <div className="maintenance-agent-top">
          <div className="maintenance-agent-avatar" aria-hidden="true">✦</div>
          <div className="maintenance-agent-heading">
            <span className="maintenance-agent-eyebrow">SURVEILLANCE EXTERNE</span>
            <h2>Agent IA de maintenance</h2>
            <p>Un système indépendant qui surveille le fonctionnement du site sans intervenir dans les tournées.</p>
          </div>
          <span className="maintenance-agent-status"><i /> Contrôles programmés</span>
        </div>
        <div className="maintenance-agent-grid">
          <div className="maintenance-agent-stat"><strong>15 min</strong><span>Fréquence de surveillance</span></div>
          <div className="maintenance-agent-stat"><strong>Automatique</strong><span>Détection des anomalies</span></div>
          <div className="maintenance-agent-stat"><strong>GitHub</strong><span>Ouverture d'un incident en cas d'échec</span></div>
        </div>
        <div className="maintenance-agent-checks">
          <strong>Services contrôlés</strong>
          <span>Application · Géocodage TomTom · Calcul d'itinéraire test · Trafic TomTom · Supabase · Configuration des notifications</span>
        </div>
        <div className="maintenance-agent-footer">
          <span>Mode sécurisé : aucune modification automatique des fonctionnalités ou des données.</span>
          <a href="https://github.com/aa5930/navigateur-intelligent/actions/workflows/maintenance-agent.yml" target="_blank" rel="noreferrer">Voir les contrôles GitHub ↗</a>
        </div>
        <p className="maintenance-agent-note">État affiché : surveillance configurée. Les diagnostics intelligents et les réparations autonomes ne sont pas encore activés.</p>
      </section>
      <section className="point-editor-panel" aria-live="polite"><div className="point-editor-form-heading"><h2>Contrôle des points GPS</h2><button className="point-editor-secondary" onClick={loadPoints}>Relire la base</button></div><p>Comparaison entre les valeurs enregistrées et celles mémorisées lors du dernier aperçu de trajet sur cet appareil.</p>{auditRows.map(({point,status,detail})=><div key={point.id} className="point-editor-item"><span><strong>{point.name} · {point.kind}</strong><small>Base : {point.latitude}, {point.longitude} · rayon {point.radius_m} m</small><small>{detail}</small></span><strong>{status==="ok"?"Conforme":status==="mismatch"?"Écart":"À vérifier"}</strong></div>)}</section>
      <div className="point-editor-layout">
        <aside className="point-editor-panel point-editor-list"><div className="point-editor-list-heading"><h2>Points enregistrés</h2><button className="point-editor-secondary" onClick={newPoint}>+ Nouveau</button></div>
          {recentPoints.length>0&&<div className="point-editor-recent"><strong>Dernière tournée calculée</strong>{recentPoints.map((point,index)=><button key={point.kind+point.name+index} className="point-editor-item" onClick={()=>chooseRecentPoint(point)}><span><strong>{point.name}</strong><small>{point.kind} · point calculé</small></span><span>＋</span></button>)}</div>}
          {loading?<p>Chargement…</p>:points.length===0?<p>Aucun point personnalisé enregistré.</p>:points.map(point=><button key={point.id} className={point.id===selectedId?"point-editor-item active":"point-editor-item"} onClick={()=>choosePoint(point)}><span><strong>{point.name}</strong><small>{point.kind} · {point.radius_m} m</small></span><span>›</span></button>)}
        </aside>
        <section className="point-editor-panel point-editor-form"><div className="point-editor-form-heading"><h2>{isNew?"Créer un point":"Modifier le point"}</h2><button className="point-editor-secondary" onClick={loadPoints}>Actualiser</button></div>
          <label>Nom exact du lieu<input value={draft.name} onChange={event=>updateDraft("name",event.target.value)} placeholder="Ex. Carrière de Limont-Fontaine" /></label>
          <label>Type<select value={draft.kind} onChange={event=>updateDraft("kind",event.target.value as PointKind)}><option value="Dépôt">Dépôt</option><option value="Chargement">Chargement</option><option value="Livraison">Livraison</option></select></label>
          <div className="point-editor-coordinates"><label>Latitude<input type="number" step="0.000001" value={draft.latitude} onChange={event=>updateDraft("latitude",Number(event.target.value))}/></label><label>Longitude<input type="number" step="0.000001" value={draft.longitude} onChange={event=>updateDraft("longitude",Number(event.target.value))}/></label></div>
          <label>Rayon de validation : <strong>{draft.radius_m} m</strong><input type="range" min="10" max="2000" step="10" value={draft.radius_m} onChange={event=>updateDraft("radius_m",Number(event.target.value))}/><input type="number" min="10" max="20000" step="1" value={draft.radius_m} onChange={event=>updateDraft("radius_m",Number(event.target.value))}/></label>
          <p className="point-editor-hint">Clique sur la carte pour déplacer le repère, ou fais glisser le marqueur bleu. Le cercle montre le rayon de validation. Pour les livraisons, le contour réel de la commune reste la référence de validation automatique.</p>
          <PointEditorMap latitude={draft.latitude} longitude={draft.longitude} radius={draft.radius_m} onPositionChange={(lat,lon)=>setDraft(current=>({...current,latitude:Number(lat.toFixed(7)),longitude:Number(lon.toFixed(7))}))}/>
          <div className="point-editor-actions"><button className="point-editor-primary" onClick={savePoint} disabled={saving}>{saving?"Enregistrement…":"Enregistrer le point"}</button>{!isNew&&<button className="point-editor-danger" onClick={deletePoint}>Supprimer</button>}</div>{message&&<p className="point-editor-message" role="status">{message}</p>}
        </section>
      </div>
    </>}
    <p className="point-editor-footnote">Les points enregistrés sont partagés avec les tournées du site. Une correction de coordonnées ne modifie pas les contours administratifs des communes.</p>
  </main>;
}
