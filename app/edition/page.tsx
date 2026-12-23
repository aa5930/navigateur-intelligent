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
  const [activationCode,setActivationCode] = useState("");
  const [bootstrapCode,setBootstrapCode] = useState("");
  const [generatingKey,setGeneratingKey] = useState(false);
  const [keyGenerated,setKeyGenerated] = useState(false);
  const [deviceName,setDeviceName] = useState("iPhone administrateur");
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

  const loadPoints = useCallback(async () => {
    if(!supabase || !loggedIn) return;
    setLoading(true);
    const sessionResult = await supabase.auth.getSession();
    const accessToken = sessionResult.data.session?.access_token;
    if (!accessToken) { setLoggedIn(false); setMessage("Session Trajet expirée. Reconnecte-toi."); setLoading(false); return; }
    const response = await fetch("/api/admin-device/points", { headers: { Authorization: "Bearer " + accessToken }, cache: "no-store" });
    const result = await response.json();
    if(!response.ok) setMessage("Chargement impossible : "+(result.error ?? "accès refusé"));
    else {
      const rows=(result.points??[]) as MapPoint[];
      setPoints(rows);
      if(rows.length) {
        setSelectedId(current=>rows.some(point=>point.id===current)?current:rows[0].id);
        setIsNew(false);
      } else { setSelectedId(""); setIsNew(true); }
    }
    setLoading(false);
  },[supabase,loggedIn]);

  useEffect(()=>{
    try {
      const raw=window.sessionStorage.getItem("trajet-last-route-points");
      if(raw) {
        const parsed=JSON.parse(raw);
        if(Array.isArray(parsed)) setRecentPoints(parsed.filter(point=>point && typeof point.name==="string" && ["Dépôt","Chargement","Livraison"].includes(point.kind) && Number.isFinite(point.latitude) && Number.isFinite(point.longitude)));
      }
    } catch { setRecentPoints([]); }
  },[]);
  useEffect(()=>{
    let cancelled=false;
    async function checkRegisteredDevice(){
      if(!supabase) return;
      const {data}=await supabase.auth.getSession();
      const accessToken=data.session?.access_token;
      if(!accessToken) return;
      const response=await fetch("/api/admin-device/session",{headers:{Authorization:"Bearer "+accessToken},cache:"no-store"});
      const result=await response.json();
      if(!cancelled && result.authorized===true) setLoggedIn(true);
    }
    void checkRegisteredDevice();
    return ()=>{cancelled=true;};
  },[supabase]);
  useEffect(()=>{ if(loggedIn) void loadPoints(); },[loggedIn,loadPoints]);
  useEffect(()=>{
    if(selected && !isNew) setDraft({name:selected.name,kind:selected.kind,latitude:selected.latitude,longitude:selected.longitude,radius_m:selected.radius_m});
  },[selectedId,selected?.updated_at,isNew]);

  async function generateActivationKey() {
    if (!supabase) return;
    const currentCode = bootstrapCode.trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(currentCode)) {
      setMessage("Saisis d'abord la clé initiale à usage unique fournie précédemment.");
      return;
    }
    const { data } = await supabase.auth.getSession();
    const accessToken = data.session?.access_token;
    if (!accessToken) {
      setMessage("Connecte-toi d'abord à Trajet avec ton compte habituel.");
      return;
    }
    setGeneratingKey(true);
    setMessage("Génération de ta nouvelle clé sécurisée…");
    try {
      const response = await fetch("/api/admin-device/generate-key", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + accessToken },
        body: JSON.stringify({ currentCode }),
        cache: "no-store",
      });
      const result = await response.json();
      if (!response.ok || typeof result.activationCode !== "string") {
        setMessage(result.error ?? "Impossible de générer la clé.");
      } else {
        setActivationCode(result.activationCode);
        setKeyGenerated(true);
        setBootstrapCode("");
        setMessage("Clé générée. Copie-la et conserve-la jusqu'à l'enregistrement de cet iPhone.");
      }
    } catch {
      setMessage("Erreur réseau pendant la génération. Réessaie.");
    } finally {
      setGeneratingKey(false);
    }
  }

  async function copyActivationKey() {
    try {
      await navigator.clipboard.writeText(activationCode);
      setMessage("Clé copiée. Garde-la privée et utilise-la pour enregistrer cet iPhone.");
    } catch {
      setMessage("La copie automatique est indisponible. Sélectionne la clé affichée puis copie-la.");
    }
  }

  async function signIn(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if(!supabase) return;
    const {data}=await supabase.auth.getSession();
    const accessToken=data.session?.access_token;
    if(!accessToken) { setMessage("Connecte-toi d'abord à Trajet avec ton compte habituel."); return; }
    setMessage("Vérification de la clé d'activation…");
    const response=await fetch("/api/admin-device/enroll",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+accessToken},body:JSON.stringify({activationCode:activationCode.trim().toLowerCase(),deviceName})});
    const result=await response.json();
    if(!response.ok) { setLoggedIn(false); setMessage(result.error??"Activation refusée."); return; }
    setActivationCode(""); setLoggedIn(true); setMessage("Cet appareil est maintenant autorisé comme administrateur.");
  }
  function signOut() {
    setLoggedIn(false); setPoints([]); setSelectedId(""); setMessage("Mode édition masqué. Cet appareil reste enregistré comme administrateur.");
  }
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
    const {data:sessionData}=await supabase.auth.getSession();
    const accessToken=sessionData.session?.access_token;
    if(!accessToken) { setMessage("Session Trajet expirée."); setSaving(false); return; }
    const response=await fetch("/api/admin-device/points",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+accessToken},body:JSON.stringify({id:isNew?null:selectedId,name:draft.name.trim(),kind:draft.kind,latitude:Number(draft.latitude),longitude:Number(draft.longitude),radius_m:Number(draft.radius_m)})});
    const result=await response.json();
    if(!response.ok) setMessage("Enregistrement refusé : "+(result.error??"accès refusé"));
    else {
      const point=result.point as MapPoint;
      setPoints(current=>[...current.filter(item=>item.id!==point.id && !(item.kind===point.kind&&item.name===point.name)),point].sort((a,b)=>a.kind.localeCompare(b.kind,"fr")||a.name.localeCompare(b.name,"fr")));
      setSelectedId(point.id); setIsNew(false); setMessage("Point enregistré. Les prochains itinéraires utiliseront ces coordonnées et ce rayon.");
    }
    setSaving(false);
  }
  async function deletePoint() {
    if(!supabase||!selected||!window.confirm("Supprimer définitivement ce point enregistré ?")) return;
    const {data:sessionData}=await supabase.auth.getSession();
    const accessToken=sessionData.session?.access_token;
    if(!accessToken) { setMessage("Session Trajet expirée."); return; }
    const response=await fetch("/api/admin-device/points",{method:"DELETE",headers:{"Content-Type":"application/json",Authorization:"Bearer "+accessToken},body:JSON.stringify({id:selected.id})});
    const result=await response.json();
    if(!response.ok) setMessage("Suppression impossible : "+(result.error??"point introuvable"));
    else { setPoints(current=>current.filter(point=>point.id!==selected.id)); setSelectedId(""); setIsNew(true); setDraft({name:"",kind:"Chargement",...DEFAULT_POINT}); setMessage("Point supprimé. Le géocodage standard sera utilisé à nouveau."); }
  }

  return <main className="point-editor-shell">
    <header className="point-editor-header"><Link href="/" className="point-editor-back">← Retour à Trajet</Link><span className="point-editor-badge">MODE ADMINISTRATEUR</span></header>
    <section className="point-editor-intro"><p>OUTIL DE CORRECTION GPS</p><h1>Édition des points</h1><span>Corrige les entrées de chargement, le dépôt et les repères des lieux. Les modifications sont sauvegardées et réutilisées lors des prochains calculs.</span></section>
    {!supabase ? <section className="point-editor-panel">La connexion à la base Supabase n'est pas configurée.</section> : !loggedIn ? <div className="point-editor-panel point-editor-login">
      <h2>Générer une clé d'activation</h2>
      <p>Connecte-toi d'abord à Trajet. Pour protéger la toute première génération, saisis la clé initiale à usage unique qui t'a été communiquée précédemment. Elle sera remplacée par une nouvelle clé créée aléatoirement par le serveur.</p>
      <label>Clé initiale<input type="password" autoComplete="off" value={bootstrapCode} onChange={event=>setBootstrapCode(event.target.value)} placeholder="Clé initiale à usage unique" /></label>
      <button className="point-editor-primary" type="button" onClick={generateActivationKey} disabled={generatingKey || !bootstrapCode.trim()}>{generatingKey ? "Génération…" : "Générer une nouvelle clé"}</button>
      {keyGenerated && <><label>Ta nouvelle clé d'activation<input type="text" readOnly value={activationCode} autoComplete="off" /></label><button className="point-editor-secondary" type="button" onClick={copyActivationKey}>Copier la clé</button></>}
      <form onSubmit={signIn}>
        <h2>Enregistrer cet appareil administrateur</h2>
        <p>La clé générée ne peut être utilisée qu'une seule fois. Elle associera ce navigateur à l'accès administrateur.</p>
        <label>Nom de l'appareil<input value={deviceName} onChange={event=>setDeviceName(event.target.value)} placeholder="iPhone administrateur" required /></label>
        {!keyGenerated && <label>Clé d'activation unique<input type="password" autoComplete="off" value={activationCode} onChange={event=>setActivationCode(event.target.value)} placeholder="Saisis une clé d'activation" required /></label>}
        <button className="point-editor-primary" type="submit" disabled={!activationCode.trim()}>Enregistrer cet appareil</button>
      </form>
      {message&&<p className="point-editor-message" role="status">{message}</p>}
    </div> : <><div className="point-editor-session"><span>Appareil autorisé : <strong>{deviceName}</strong></span><button className="point-editor-secondary" onClick={signOut}>Masquer l’édition</button></div>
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
