"use client";

import { ChangeEvent, useMemo, useState } from "react";
import Tesseract from "tesseract.js";

type Stop = { id: string; name: string };
type TourStep = { id: string; kind: "Chargement" | "Livraison"; place: string };
type ParsedPlan = { day: string; departure: string; origin: string; missions: string[]; steps: TourStep[] };

function normalizePlace(value: string): string {
  const clean = value.replace(/[().,;]+$/g, "").trim();
  if (/^(st[\s-]*amand|saint[\s-]*amand)$/i.test(clean)) return "Saint-Amand";
  if (/^(limont[\s-]*fontaine|cbs)$/i.test(clean)) return "Limont-Fontaine";
  return clean;
}

function parsePlan(text: string): { destinations: string[]; plan: ParsedPlan } {
  const lines = text.split(/\n|\r/).map((line) => line.trim()).filter(Boolean);
  const dayMatch = text.match(/\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i);
  const timeMatch = text.match(/\b(?:départ\s*)?(\d{1,2})\s*[hH](\d{2})?\b/i);
  const missions = lines.map((line) => line.replace(/^[-•·\s]+/, "").trim()).filter((line) => /BHS|CBS|livraison|préchargement|prechargement|->|→/i.test(line));
  const steps: TourStep[] = [];
  const destinations: string[] = [];
  const addStep = (kind: TourStep["kind"], place: string) => {
    steps.push({ id: String(steps.length) + "-" + kind + "-" + place, kind, place });
  };
  const hasCbs = /\bCBS\b/i.test(text);
  if (hasCbs) addStep("Chargement", "Limont-Fontaine");
  for (const rawLine of lines) {
    const line = rawLine.replace(/^[-•·\s]+/, "").trim();
    const arrowMission = line.match(/\b(?:CBS|Limont[\s-]*Fontaine)\b\s*(?:->|→)\s*\bBHS\b\s+(.+)$/i);
    if (arrowMission) {
      const city = normalizePlace(arrowMission[1]);
      addStep("Chargement", "Limont-Fontaine");
      addStep("Livraison", city);
      destinations.push(city);
      continue;
    }
    const firstDelivery = line.match(/\b(?:livraison\s+)?BHS\s+(.+)$/i);
    if (firstDelivery) {
      const city = normalizePlace(firstDelivery[1]);
      addStep("Livraison", city);
      destinations.push(city);
    }
  }
  const uniqueCandidates = lines.flatMap((line) => line.match(/\b[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:[ -][A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+){0,2}\b/g) ?? []);
  const fallback = [...new Set(uniqueCandidates.map(normalizePlace).filter((name) => name.length > 2 && !/^(Lundi|Mardi|Mercredi|Jeudi|Vendredi|Samedi|Dimanche)$/i.test(name)))];
  const plan: ParsedPlan = {
    day: dayMatch ? dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1).toLowerCase() : "",
    departure: timeMatch ? timeMatch[1] + "h" + (timeMatch[2] || "") : "",
    origin: hasCbs ? "Limont-Fontaine" : "",
    missions,
    steps,
  };
  return { destinations: destinations.length ? destinations : fallback, plan };
}

export default function Home() {
  const [stops, setStops] = useState<Stop[]>([]);
  const [rawText, setRawText] = useState("");
  const [manualCity, setManualCity] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState("");
  const [fileName, setFileName] = useState("");
  const [start, setStart] = useState("");
  const [plan, setPlan] = useState<ParsedPlan | null>(null);
  const [tourSteps, setTourSteps] = useState<TourStep[]>([]);

  const mapsUrl = useMemo(() => {
    const orderedPlaces = tourSteps.length ? tourSteps.map((step) => step.place) : stops.map((stop) => stop.name);
    if (orderedPlaces.length < 2) return "";
    const origin = encodeURIComponent(start.trim() || (tourSteps.length ? "Limont-Fontaine" : orderedPlaces[0]));
    const destination = encodeURIComponent(orderedPlaces[orderedPlaces.length - 1]);
    const waypoints = orderedPlaces.slice(start.trim() ? 0 : 1, -1).map((place) => encodeURIComponent(place)).join("%7C");
    return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${destination}&travelmode=driving${waypoints ? `&waypoints=${waypoints}` : ""}`;
  }, [stops, start, tourSteps]);

  async function handleImage(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setBusy(true);
    setProgress(0);
    setMessage("");
    setFileName(file.name);
    try {
      const result = await Tesseract.recognize(file, "fra+eng", {
        logger: (info) => {
          if (info.status === "recognizing text") setProgress(Math.round(info.progress * 100));
        },
      });
      const text = result.data.text;
      setRawText(text);
      const parsed = parsePlan(text);
      const found = parsed.destinations;
      setPlan(parsed.plan);
      setTourSteps(parsed.plan.steps);
      if (found.length) {
        setStops(found.map((name, index) => ({ id: `${Date.now()}-${index}`, name })));
        setMessage(`${found.length} destination(s) repérée(s), dans l’ordre du document. Vérifie les noms avant de lancer le trajet.`);
      } else {
        setMessage("Je n’ai pas identifié de nom de ville avec certitude. Tu peux les ajouter manuellement.");
      }
    } catch {
      setMessage("La lecture de la photo a échoué. Essaie une image plus nette ou ajoute les villes manuellement.");
    } finally {
      setBusy(false);
    }
  }

  function addCity() {
    const value = manualCity.trim();
    if (!value) return;
    setStops((current) => [...current, { id: `${Date.now()}-${Math.random()}`, name: value }]);
    setManualCity("");
  }

  function updateCity(id: string, name: string) {
    setStops((current) => current.map((stop) => stop.id === id ? { ...stop, name } : stop));
  }

  function moveCity(index: number, direction: -1 | 1) {
    setStops((current) => {
      const next = [...current];
      const target = index + direction;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
  }

  function removeCity(id: string) {
    setStops((current) => current.filter((stop) => stop.id !== id));
  }

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Trajet accueil"><span className="brand-mark">T</span><span>trajet<span className="brand-dot">.</span></span></a>
        <span className="top-pill"><span className="pulse" /> BÊTA</span>
      </header>

      <section className="hero">
        <div className="eyebrow"><span className="eyebrow-line" /> VOTRE ROUTE, PLUS SIMPLE</div>
        <h1>Une photo.<br /><span>Un itinéraire.</span></h1>
        <p className="hero-copy">Photographie ton document, récupère les villes et organise ton parcours en quelques instants.</p>
        <div className="hero-art" aria-hidden="true">
          <div className="route-line route-one" /><div className="route-line route-two" />
          <span className="map-pin pin-a">A</span><span className="map-pin pin-b">B</span><span className="map-pin pin-c">C</span>
          <div className="map-label label-a">DÉPART</div><div className="map-label label-b">ÉTAPE</div><div className="map-label label-c">ARRIVÉE</div>
          <div className="map-orb orb-one" /><div className="map-orb orb-two" />
        </div>
      </section>

      <section className="panel">
        <div className="section-heading"><div><span className="step">01</span><h2>Importer ton document</h2></div><span className="section-note">OCR automatique</span></div>
        <label className="upload-zone">
          <input type="file" accept="image/*" onChange={handleImage} disabled={busy} />
          <span className="upload-icon">↑</span>
          <strong>{busy ? "Lecture du document…" : "Prendre une photo ou choisir une image"}</strong>
          <span className="muted">{fileName || "JPG, PNG ou autre image — le texte sera analysé sur ton appareil"}</span>
          {busy && <span className="progress"><span style={{ width: `${progress}%` }} /></span>}
        </label>
        {message && <p className="notice">{message}</p>}
        {rawText && <details className="ocr-details"><summary>Voir le texte reconnu</summary><pre>{rawText}</pre></details>}
      </section>

      <section className="panel">
        <div className="section-heading"><div><span className="step">02</span><h2>Vérifier les villes</h2></div><span className="count">{stops.length} étape{stops.length > 1 ? "s" : ""}</span></div>
        <p className="section-description">L’ordre est modifiable. Corrige les noms si la photo a été mal lue.</p>
        {plan && (plan.day || plan.departure || plan.origin || plan.missions.length > 0) && <div className="notice"><strong>Résumé de la tournée</strong><p>{[plan.day && `Jour : ${plan.day}`, plan.departure && `Départ : ${plan.departure}`, plan.origin && `Site de chargement : ${plan.origin}`].filter(Boolean).join(" · ")}</p>{plan.steps.length > 0 ? <ol>{plan.steps.map((step) => <li key={step.id}><strong>{step.kind} :</strong> {step.place}</li>)}</ol> : plan.missions.length > 0 && <ul>{plan.missions.map((mission, index) => <li key={`${index}-${mission}`}>{mission}</li>)}</ul>}</div>}
        {stops.length === 0 ? <div className="empty-state"><span className="empty-icon">⌖</span><span>Les villes détectées apparaîtront ici.</span></div> : <ol className="stop-list">
          {stops.map((stop, index) => <li className="stop-row" key={stop.id}>
            <span className="stop-number">{index + 1}</span>
            <input aria-label={`Ville ${index + 1}`} value={stop.name} onChange={(e) => updateCity(stop.id, e.target.value)} />
            <div className="stop-actions">
              <button type="button" aria-label="Monter" onClick={() => moveCity(index, -1)} disabled={index === 0}>↑</button>
              <button type="button" aria-label="Descendre" onClick={() => moveCity(index, 1)} disabled={index === stops.length - 1}>↓</button>
              <button type="button" aria-label="Supprimer" className="remove" onClick={() => removeCity(stop.id)}>×</button>
            </div>
          </li>)}
        </ol>}
        <div className="add-city"><input value={manualCity} onChange={(e) => setManualCity(e.target.value)} onKeyDown={(e) => e.key === "Enter" && addCity()} placeholder="Ajouter une ville…" /><button type="button" onClick={addCity}>Ajouter</button></div>
        <label className="start-field"><span>Point de départ (facultatif)</span><input value={start} onChange={(e) => setStart(e.target.value)} placeholder="Ex. : mon domicile ou une adresse" /></label>
      </section>

      <section className="panel route-panel">
        <div className="section-heading"><div><span className="step">03</span><h2>Ton itinéraire</h2></div><span className="live-tag">PRÊT À CALCULER</span></div>
        <p className="section-description">Ouvre le parcours dans Google Maps avec les étapes dans l’ordre choisi.</p>
        <a className={stops.length >= 2 ? "primary-button" : "primary-button disabled"} href={mapsUrl || undefined} target="_blank" rel="noreferrer" aria-disabled={stops.length < 2} onClick={(e) => { if (stops.length < 2) e.preventDefault(); }}>
          <span>Ouvrir mon itinéraire</span><span className="button-arrow">↗</span>
        </a>
        <div className="traffic-card"><span className="traffic-icon">⌁</span><div><strong>Surveillance du trafic</strong><p>Le suivi automatique et les alertes de bouchons seront activés après connexion à un fournisseur de trafic en temps réel.</p></div><span className="coming">À VENIR</span></div>
      </section>

      <footer><span>trajet<span className="brand-dot">.</span></span><span>Conçu pour préparer la route sereinement.</span></footer>
      <p className="safety-note">Prépare ton trajet avant de partir. Ne manipule pas ton téléphone en conduisant ; utilise les instructions vocales de ton application de navigation.</p>
    </main>
  );
}