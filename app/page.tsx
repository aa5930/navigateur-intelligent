"use client";

import { ChangeEvent, useCallback, useEffect, useMemo, useState } from "react";
import Tesseract from "tesseract.js";
import RouteMap from "@/components/RouteMap";
import NavigationMode from "@/components/NavigationMode";
import AccountHistory from "@/components/AccountHistory";
import PushNotifications from "@/components/PushNotifications";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type Stop = { id: string; name: string };
type TourStep = { id: string; kind: "Chargement" | "Livraison" | "Retour au dépôt" | "Étape"; place: string; detail?: string };
type ParsedPlan = { day: string; departure: string; origin: string; missions: string[]; steps: TourStep[]; notes: string[] };
type TrafficData = { area: string; status: string; label: string; counts: Record<string, number>; total: number; publicationTime: string | null; source: string };
type RoutePreview = {
  depot: { name: string; coordinate: [number, number]; geofenceRadiusMeters?: number };
  stops: { kind: string; place: string; coordinate: [number, number]; geofenceRadiusMeters?: number; geofenceGeoJSON?: { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] } | null }[];
  geometry: [number, number][];
  distanceKm: number;
  durationMinutes: number;
  source: string;
  note: string;
  speedLimits?: { road: string; value: string }[];
  speedLimitNote?: string;
};

type TrafficIncident = {
  id: string;
  category: string;
  severity: string;
  road: string;
  from: string;
  to: string;
  delayMinutes: number | null;
  lengthMeters: number;
  description: string;
  lastReportTime: string | null;
};

const DEPOT_ADDRESS = "87 Rue du Vieux Mesnil, 59330 Boussières-sur-Sambre, France";

const SAVED_TOUR_SESSION_KEY = "trajet-saved-tour-session-v1";
type SavedTourSession = {
  savedAt: number;
  routePreview: RoutePreview;
  tourSteps: TourStep[];
  stops: Stop[];
  plan: ParsedPlan | null;
  rawText: string;
};

function readSavedTourSession(): SavedTourSession | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(SAVED_TOUR_SESSION_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw) as SavedTourSession;
    if (!saved || !Number.isFinite(saved.savedAt) || Date.now() - saved.savedAt > 24 * 60 * 60 * 1000) {
      window.localStorage.removeItem(SAVED_TOUR_SESSION_KEY);
      return null;
    }
    const preview = saved.routePreview;
    if (!preview || !Array.isArray(preview.geometry) || preview.geometry.length < 2 ||
        !Number.isFinite(preview.distanceKm) || preview.distanceKm <= 0 || preview.distanceKm > 3000 ||
        !preview.depot || !Array.isArray(preview.stops) || !Array.isArray(saved.tourSteps) ||
        !Array.isArray(saved.stops)) {
      window.localStorage.removeItem(SAVED_TOUR_SESSION_KEY);
      return null;
    }
    return saved;
  } catch {
    window.localStorage.removeItem(SAVED_TOUR_SESSION_KEY);
    return null;
  }
}


/**
 * Réduit uniquement la géométrie transmise à l'analyse trafic.
 * L'aperçu et la navigation conservent le tracé OSRM complet.
 * La simplification de Douglas-Peucker limite l'écart au tracé réel.
 */
function simplifyTrafficGeometry(
  points: [number, number][],
  maxPoints = 18000,
): [number, number][] {
  if (points.length <= maxPoints) return points;

  const simplify = (toleranceMeters: number): [number, number][] => {
    const keep = new Uint8Array(points.length);
    keep[0] = 1;
    keep[points.length - 1] = 1;
    const stack: [number, number][] = [[0, points.length - 1]];

    while (stack.length) {
      const [startIndex, endIndex] = stack.pop()!;
      const start = points[startIndex];
      const end = points[endIndex];
      const latitude = ((start[1] + end[1]) / 2) * Math.PI / 180;
      const scaleX = 111320 * Math.cos(latitude);
      const scaleY = 110540;
      const ax = start[0] * scaleX;
      const ay = start[1] * scaleY;
      const bx = end[0] * scaleX;
      const by = end[1] * scaleY;
      const dx = bx - ax;
      const dy = by - ay;
      const lengthSquared = dx * dx + dy * dy;
      let farthestDistance = toleranceMeters;
      let farthestIndex = -1;

      for (let index = startIndex + 1; index < endIndex; index++) {
        const point = points[index];
        const px = point[0] * scaleX;
        const py = point[1] * scaleY;
        const t = lengthSquared
          ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared))
          : 0;
        const distance = Math.hypot(px - ax - t * dx, py - ay - t * dy);
        if (distance > farthestDistance) {
          farthestDistance = distance;
          farthestIndex = index;
        }
      }

      if (farthestIndex !== -1) {
        keep[farthestIndex] = 1;
        stack.push([startIndex, farthestIndex], [farthestIndex, endIndex]);
      }
    }

    return points.filter((_, index) => keep[index] === 1);
  };

  // Tolérance progressive, toujours limitée à 20 m pour rester fidèle aux routes.
  for (const tolerance of [5, 10, 15, 20]) {
    const reduced = simplify(tolerance);
    if (reduced.length <= maxPoints) return reduced;
  }

  // Secours pour les tracés exceptionnellement denses : échantillonnage régulier,
  // en conservant impérativement le premier et le dernier point.
  return Array.from({ length: maxPoints }, (_, index) => {
    const sourceIndex = Math.round(index * (points.length - 1) / (maxPoints - 1));
    return points[sourceIndex];
  });
}

function normalizePlace(value: string): string {
  const clean = value.replace(/[().,;]+$/g, "").trim();
  if (/^(st[\s-]*amand|saint[\s-]*amand)$/i.test(clean)) return "BHS Saint-Amand — secteur du Moulin Blanc, 59230 Saint-Amand-les-Eaux";
  if (/^(feignies|feny|feni|feigni)$/i.test(clean)) return "Feignies";
  if (/^(limont[\s-]*fontaine|cbs|carri[eè]re de limont[\s-]*fontaine)$/i.test(clean)) return "Carrière de Limont-Fontaine";
  if (/^(dompierre|carrière de dompierre)$/i.test(clean)) return "Carrière de Dompierre";
  return clean;
}

function loadingSiteFromLine(line: string): string | null {
  const sites: [RegExp, string][] = [
    // Sites complémentaires et variantes OCR : un nom court doit pointer vers un site précis.
    [/\b(?:Oscar Savreux|Le Crotoy|Crotoy)\b/i, "Oscar Savreux — Le Crotoy (80550)"],
    [/\b(?:Carri[eè]re|Sabli[eè]re)\s+(?:de\s+)?Saison\b|\bWailly[ -]Beaucamp\b/i, "Carrière Saison — Wailly-Beaucamp (62170)"],
    [/\bCarri[eè]res?\s+Blanc\b|\bLeulinghen[ -]Bernes\b/i, "Carrières Blanc — Leulinghen-Bernes (62250)"],
    [/\bCarri[eè]re\s+du\s+Griset\b|\bGriset\b/i, "Carrière du Griset — Ferques (62250)"],
    [/\bStinkal\b/i, "Stinkal — Ferques (62250)"],
    [/\bOpale\s+Carri[eè]res\b|\bBeuvry\b/i, "Opale Carrières — Beuvry (62660)"],
    [/\bHF\s+Valorisation\b|\bHelfaut\b/i, "HF Valorisation — Helfaut (62570)"],
    [/\bMRBM\b|Mat[eé]riaux Routiers du Bassin Minier|\bCourcelles[ -]l[eè]s[ -]Lens\b/i, "MRBM — Courcelles-lès-Lens (62950)"],
    [/\bDC\s+Resources\b|\bHarnes\b/i, "DC Resources — Harnes (62440)"],
    [/\bSAMIN\b.*\bMoru\b|\bMoru\b|\bPontpoint\b/i, "SAMIN — Usine de Moru, Pontpoint (60700)"],
    [/\bSIBELCO\b.*\b(?:L[eé]vignen|Cr[eé]py)\b|\bL[eé]vignen\b/i, "Sibelco — secteur Lévignen (Oise)"],
    [/\bFulchiron\b|\bSaint[ -]R[eé]my[ -]Blanzy\b/i, "Fulchiron Industrielle — Saint-Rémy-Blanzy (02220)"],
    [/\bEQIOM\b.*\bMaizy\b|\bMaizy\b/i, "EQIOM — Plateforme de Maizy (02160)"],
    [/\bCarri[eè]re\s+du\s+Soissonnais\b|\bBernoy[ -]le[ -]Ch[aâ]teau\b/i, "Carrière du Soissonnais — Bernoy-le-Château (02200)"],
    [/\bLes\s+Enrob[eé]s\s+de\s+la\s+Somme\b|\bAmiens\b/i, "Les Enrobés de la Somme — Amiens (80000)"],
    [/\bCarri[eè]re\s+Pluchart\b/i, "Carrière Pluchart — Wallers (59135)"],
    [/\bSTB\s+Mat[eé]riaux\b.*\b(?:Lille|Loos)\b|\bLille\s+Port\s+Fluvial\b/i, "STB Matériaux — Lille Port Fluvial (59000)"],
    [/\bBdN\s+Mat[eé]riaux\b|\bPort\s+Fluvial\s+(?:de\s+)?Lille\b/i, "BdN Matériaux — Lille Port Fluvial (59000)"],
    [/\bBaudelet\s+Mat[eé]riaux\b|\bHaubourdin\b/i, "Baudelet Matériaux — Haubourdin (59320)"],
    [/\bRECYNOR\b|\bEmmerin\b/i, "RECYNOR — Emmerin (59320)"],
    [/\bRecyclage\s+de\s+Mat[eé]riaux\s+du\s+Nord\b|\bFretin\b/i, "Recyclage de Matériaux du Nord — Fretin (59273)"],
    [/\bFlandres\s+Enrob[eé]s\b/i, "Flandres Enrobés — Loos (59120)"],
    [/\bSLME\b|\bSantes\b/i, "SLME — Santes (59211)"],
    [/\bCarri[eè]re\s+de\s+Templeuve\b|\bTempleuve[ -]en[ -]P[eé]v[eè]le\b/i, "BdN Matériaux — Carrière de Templeuve-en-Pévèle (59242)"],
    [/\bSabli[eè]res?\s+des\s+Hauts[ -]de[ -]France\b|\bBois\s+de\s+Flines\b/i, "Sablières des Hauts-de-France — Flines-lez-Raches (59148)"],
    [/\bDhainaut\s+Carri[eè]res\b/i, "Dhainaut Carrières — Flines-lez-Raches (59148)"],
    [/\bCarri[eè]re\s+des\s+Rietz\b|\bBriqueterie\s+de\s+Molinghem\b/i, "Carrière des Rietz — secteur Molinghem (Pas-de-Calais)"],
    [/\bCarri[eè]re\s+du\s+Hourdel\b|\bHourdel\b/i, "Carrière du Hourdel — Cayeux-sur-Mer (80410)"],
    [/\bNexstone\b.*\bLihons\b|\bCarri[eè]re\s+de\s+Lihons\b|\bLihons\b/i, "Nexstone — Carrière de Lihons (80320)"],
    [/\bNexstone\b.*\bTillet\b|\bCarri[eè]re\s+du\s+Tillet\b|\bCires[ -]l[eè]s[ -]Mello\b/i, "Nexstone — Carrière du Tillet (60660)"],
    [/\bG\.E\.D\.O\.?\b|\bLongueil[ -]Sainte[ -]Marie\b/i, "G.E.D.O. — Longueil-Sainte-Marie (60126)"],
    [/\bSAMIN\b.*\bVillers\b|\bVillers[ -]Saint[ -]Frambourg\b|\bOgnon\b/i, "SAMIN — Villers-Saint-Frambourg-Ognon (60810)"],
    [/\bEQIOM\b.*\bPresles\b|\bPresles[ -]et[ -]Boves\b/i, "EQIOM — Presles-et-Boves (02370)"],
    [/\bEQIOM\b.*\bSoupir\b|\bSoupir\b/i, "EQIOM — Soupir (02160)"],
    [/\bSIBELCO\b.*\bMontgru\b|\bMontgru(?:[\s-]*Saint[\s-]*Hilaire)?\b/i, "Sibelco — Montgru-Saint-Hilaire (02210)"],
    [/\bSAMIN\b.*\bRozet\b|\bRozet[\s-]*Saint[\s-]*Albin\b/i, "SAMIN — Rozet-Saint-Albin (02210)"],
    [/\bCarri[eè]re\s+du\s+Boulonnais\b|\bFerques\b/i, "Carrière du Boulonnais — Ferques (62250)"],
    [/\bVall[eé]e\s+Heureuse\b|\bRinxent\b/i, "Carrière de la Vallée Heureuse — Rinxent (62720)"],
    [/\bSchistes?\s+Calibr[eé]s?\s+(?:de\s+)?l['’]Artois\b|\bSCA\b|\bLoos[ -]en[ -]Gohelle\b/i, "Schistes Calibrés de l’Artois — Loos-en-Gohelle (62750)"],
    [/\bSTB\s+Mat[eé]riaux\b.*\b(?:Evin|Évin)\b|\bEvin[ -]Malmaison\b/i, "STB Matériaux — Évin-Malmaison (62141)"],
    [/\bMVS\b|Mat[eé]riaux du Val de Scarpe|\bCorbehem\b/i, "MVS — Corbehem (62112)"],
    [/\bMat[eé]riaux Enrob[eé]s du Nord\b|\bAnnay\b/i, "Matériaux Enrobés du Nord — Annay (62880)"],
    [/\bLes Enrob[eé]s de Marquise\b|\bL\.E\.M\b|\bMarquise\b/i, "Les Enrobés de Marquise — Marquise (62250)"],
    [/\b(?:CBS|Carri[eè]res? du Bassin de la Sambre|Limont[\s-]*Fontaine)\b/i, "Carrière de Limont-Fontaine"],
    [/\bDompierre\b|carri[eè]re de dompierre/i, "Carrière de Dompierre"],
    [/\bBocahut\b.*\bHaut[ -]?Lieu\b|\bHaut[ -]?Lieu\b/i, "Bocahut — Haut-Lieu (59440)"],
    [/\bBocahut\b.*\bGlageon\b|\bGlageon\b/i, "Bocahut — Glageon (59132)"],
    [/\bSECAB\b|\bBellignies\b|\bBettrechies\b/i, "SECAB — Bellignies (59570)"],
    [/\bCarri[eè]res? d['’]Houdain\b|\bHoudain[ -]lez[ -]Bavay\b/i, "Carrières d’Houdain — Houdain-lez-Bavay (59570)"],
    [/\bCCM\b|Comptoir des Calcaires et Mat[eé]riaux|\bWallers[ -]en[ -]Fagne\b/i, "CCM — Wallers-en-Fagne (59132)"],
    [/\bDhainaut\b|\bFlines[ -]lez[ -]Raches\b|Sabli[eè]res des Hauts[ -]de[ -]France/i, "Sablières des Hauts-de-France — Flines-lez-Raches (59148)"],
    [/\bPluchart\b|\bWallers\b/i, "Carrière Pluchart — Wallers (59135)"],
    [/\bSTB\b.*\bCr[eè]vec[oœ]ur|\bCr[eè]vec[oœ]ur[ -]sur[ -]l['’]Escaut\b/i, "STB Matériaux — Crèvecœur-sur-l’Escaut (59258)"],
    [/\bCarri[eè]re du Boulonnais\b|\bFerques\b/i, "Carrière du Boulonnais — Ferques (62250)"],
    [/\bVall[eé]e Heureuse\b|\bRinxent\b/i, "Carrière de la Vallée Heureuse — Rinxent (62720)"],
    [/\bSchistes Calibr[eé]s? de l['’]Artois\b|\bSCA\b|\bLoos[ -]en[ -]Gohelle\b/i, "Schistes Calibrés de l’Artois — Loos-en-Gohelle (62750)"],
    [/\bSTB Mat[eé]riaux\b|\bEvin[ -]Malmaison\b/i, "STB Matériaux — Évin-Malmaison (62141)"],
    [/\bMat[eé]riaux Enrob[eé]s du Nord\b|\bAnnay\b/i, "Matériaux Enrobés du Nord — Annay (62880)"],
    [/\bL\.E\.M\b|\bEnrob[eé]s de Marquise\b|\bMarquise\b/i, "Les Enrobés de Marquise — Marquise (62250)"],
    [/\bHourdel\b|\bCayeux[ -]sur[ -]Mer\b/i, "Carrière du Hourdel — Cayeux-sur-Mer (80410)"],
    [/\bEurarco\b|\bCrotoy\b/i, "Eurarco — Le Crotoy (80550)"],
    [/\bLihons\b|\bCarri[eè]re de Lihons\b/i, "Carrière de Lihons — Lihons (80320)"],
    [/\bPicardie Enrob[eé]s\b|\bPuzeaux\b/i, "Picardie Enrobés — Puzeaux (80240)"],
    [/\bEQIOM\b.*\bPresles[ -]et[ -]Boves\b|\bPresles[ -]et[ -]Boves\b/i, "EQIOM — Presles-et-Boves (02370)"],
    [/\bEQIOM\b.*\bSoupir\b|\bSoupir\b/i, "EQIOM — Soupir (02160)"],
    [/\bSIBELCO\b.*\bMontgru|\bMontgru(?:[\s-]*Saint[\s-]*Hilaire)?\b/i, "Sibelco — Montgru-Saint-Hilaire (02210)"],
    [/\bSAMIN\b.*\bRozet|\bRozet[ -]Saint[ -]Albin\b/i, "SAMIN — Rozet-Saint-Albin (02210)"],
    [/\bAisne Enrob[eé]s\b|\bTergnier\b/i, "Aisne Enrobés — Tergnier (02700)"],
    [/\bCarri[eè]re du Soissonnais\b|\bBernoy[ -]le[ -]Ch[aâ]teau\b/i, "Carrière du Soissonnais — Bernoy-le-Château (02200)"],
    [/\bTillet\b|\bCires[ -]l[eè]s[ -]Mello\b/i, "Carrière du Tillet — Cires-lès-Mello (60660)"],
    [/\bG\.E\.D\.O\.?\b|\bLongueil[ -]Sainte[ -]Marie\b/i, "G.E.D.O. — Longueil-Sainte-Marie (60126)"],
    [/\bSAMIN\b.*\bVillers|\bVillers[ -]Saint[ -]Frambourg\b/i, "SAMIN — Villers-Saint-Frambourg-Ognon (60810)"],
    [/\bSTB Mat[eé]riaux\b.*\bLille\b|\bLille Port Fluvial\b/i, "STB Matériaux — Lille Port Fluvial (59000)"],
    [/\bBdN Mat[eé]riaux\b|\bPort Fluvial de Lille\b/i, "BdN Matériaux — Lille Port Fluvial (59000)"],
    [/\bBaudelet Mat[eé]riaux\b|\bHaubourdin\b/i, "Baudelet Matériaux — Haubourdin (59320)"],
    [/\bRECYNOR\b|\bEmmerin\b/i, "RECYNOR — Emmerin (59320)"],
    [/\bRecyclage de Mat[eé]riaux du Nord\b|\bFretin\b/i, "Recyclage de Matériaux du Nord — Fretin (59273)"],
    [/\bMVS\b|\bMat[eé]riaux du Val de Scarpe\b|\bCorbehem\b/i, "MVS — Corbehem (62112)"],
    [/\bFlandres Enrob[eé]s\b|\bLoos\b/i, "Flandres Enrobés — Loos (59120)"],
    [/\bSLME\b|\bSantes\b/i, "SLME — Santes (59211)"],
    [/\bAsphaltex Nord\b|\bDunkerque\b/i, "Asphaltex Nord — Dunkerque (59140)"],
    [/\bEQIOM\b.*\bDunkerque\b|\bDunkerque Port\b/i, "EQIOM — Port de Dunkerque (59140)"],
    [/\bDompierre\b|carri[eè]re de dompierre/i, "Carrière de Dompierre"],
  ];
  return sites.find(([pattern]) => pattern.test(line))?.[1] ?? null;
}

function parsePlan(text: string): { destinations: string[]; plan: ParsedPlan } {
  const lines = text.split(/\n|\r/).map((line) => line.trim()).filter(Boolean);
  const dayMatch = text.match(/\b(lundi|mardi|mercredi|jeudi|vendredi|samedi|dimanche)\b/i);
  const timeMatch = text.match(/\b(?:départ\s*)?(\d{1,2})\s*[hH](\d{2})?\b/i);
  const missions = lines.map((line) => line.replace(/^[-•·\s]+/, "").trim()).filter((line) => /BHS|CBS|Dompierre|Limont|livraison|préchargement|prechargement|->|→/i.test(line));
  const steps: TourStep[] = [];
  const destinations: string[] = [];
  const addStep = (kind: TourStep["kind"], place: string) => {
    steps.push({ id: String(steps.length) + "-" + kind + "-" + place, kind, place });
  };

  // « Préchargement » signifie que le camion quitte le dépôt déjà chargé.
  // Chaque ligne « carrière -> destination » crée une rotation distincte,
  // même si la même carrière et la même destination reviennent plusieurs fois.
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^[-•·\s]+/, "").trim();
    const arrowMission = line.match(/^(.+?)\s*(?:->|→)\s*(?:BHS\s+)?(.+)$/i);
    if (arrowMission) {
      const loadingSite = loadingSiteFromLine(arrowMission[1]);
      const city = normalizePlace(arrowMission[2]);
      if (loadingSite && city) {
        const quantityLine = lines[i + 1]?.replace(/^[-•·\s]+/, "").trim() ?? "";
        const detail = /^\d+\s*\/\s*\d+$/.test(quantityLine) ? quantityLine : undefined;
        addStep("Chargement", loadingSite);
        steps.push({ id: String(steps.length) + "-Livraison-" + city, kind: "Livraison", place: city, ...(detail ? { detail } : {}) });
        destinations.push(city);
        continue;
      }
    }
    const firstDelivery = line.match(/\b(?:livraison\s+)?BHS\s+(.+)$/i);
    if (firstDelivery) {
      const city = normalizePlace(firstDelivery[1]);
      addStep("Livraison", city);
      destinations.push(city);
    }
  }

  const uniqueCandidates = lines.flatMap((line) => line.match(/\b[A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+(?:[ -][A-ZÀ-ÖØ-Þ][a-zà-öø-ÿ'-]+){0,2}\b/g) ?? []);
  const fallback = [...new Set(uniqueCandidates.map(normalizePlace).filter((name) => name.length > 2 && !/^(Lundi|Mardi|Mercredi|Jeudi|Vendredi|Samedi|Dimanche|D[eé]part|Livraison|Chargement|Pr[eé]chargement|BHS|CBS|T[eé]l|T[eé]l[eé]phone|Pour)$/i.test(name)))];
  if (steps.length > 0) addStep("Retour au dépôt", DEPOT_ADDRESS);

  const plan: ParsedPlan = {
    day: dayMatch ? dayMatch[1].charAt(0).toUpperCase() + dayMatch[1].slice(1).toLowerCase() : "",
    departure: timeMatch ? timeMatch[1] + "h" + (timeMatch[2] || "") : "",
    origin: "",
    missions,
    steps,
    notes: lines.map((line) => line.replace(/^[-•·\s]+/, "").trim()).filter((line) => /^\+\s*(?:tel|t[eé]l[eé]phone)\b/i.test(line)),
  };
  return { destinations: destinations.length ? destinations : fallback, plan };
}

export default function Home() {
  const [authStatus, setAuthStatus] = useState<"checking" | "signed-in" | "signed-out">("checking");
  useEffect(() => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase) {
      setAuthStatus("signed-out");
      return;
    }
    let mounted = true;
    void supabase.auth.getSession().then(({ data }) => {
      if (mounted) setAuthStatus(data.session?.user ? "signed-in" : "signed-out");
    });
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      if (mounted) setAuthStatus(session?.user ? "signed-in" : "signed-out");
    });
    // La session reste active lorsque la PWA passe en arrière-plan.
    // Aucun signOut automatique sur pagehide ou visibilitychange.
    return () => {
      mounted = false;
      subscription.unsubscribe();
    };
  }, []);

  const restoredSession = useMemo(() => readSavedTourSession(), []);
  const [activeMenu, setActiveMenu] = useState<"dashboard" | "connections" | "tours" | "settings">("dashboard");
  const [menuOpen, setMenuOpen] = useState(false);
  const [stops, setStops] = useState<Stop[]>(() => restoredSession?.stops ?? []);
  const [rawText, setRawText] = useState(() => restoredSession?.rawText ?? "");
  const [manualText, setManualText] = useState("");
  const [manualCity, setManualCity] = useState("");
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [message, setMessage] = useState("");
  const [fileName, setFileName] = useState("");
  const [plan, setPlan] = useState<ParsedPlan | null>(() => restoredSession?.plan ?? null);
  const [tourSteps, setTourSteps] = useState<TourStep[]>(() => restoredSession?.tourSteps ?? []);
  const [traffic, setTraffic] = useState<TrafficData | null>(null);
  const [trafficError, setTrafficError] = useState("");
  const [trafficLoading, setTrafficLoading] = useState(false);
  const [routePreview, setRoutePreview] = useState<RoutePreview | null>(() => restoredSession?.routePreview ?? null);
  const [routeLoading, setRouteLoading] = useState(false);
  const [routeError, setRouteError] = useState("");
  const [trafficIncidents, setTrafficIncidents] = useState<TrafficIncident[]>([]);
  const [trafficIncidentStatus, setTrafficIncidentStatus] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [trafficIncidentMessage, setTrafficIncidentMessage] = useState("");
  const [routeSaveToken, setRouteSaveToken] = useState(0);
  const [savedTourId, setSavedTourId] = useState<string | null>(null);
  const [navigationActive, setNavigationActive] = useState(false);
  const [currentPosition, setCurrentPosition] = useState<{ latitude: number; longitude: number } | null>(null);
  const handleGpsPosition = useCallback((position: { latitude: number; longitude: number } | null) => setCurrentPosition(position), []);
  const handleNavigationActiveChange = useCallback((active: boolean) => setNavigationActive(active), []);
  const handleStepCompleted = useCallback(async (position: number, _step: { id: string; kind: string; place: string }, completedAt: string) => {
    const supabase = getSupabaseBrowserClient();
    if (!supabase || !savedTourId) return;
    await supabase
      .from("tour_stops")
      .update({ completed_at: completedAt })
      .eq("tour_id", savedTourId)
      .eq("position", position);

    const { data: stops } = await supabase
      .from("tour_stops")
      .select("position,completed_at")
      .eq("tour_id", savedTourId);
    if (stops?.length && stops.every((stop) => stop.completed_at)) {
      const { data: { session } } = await supabase.auth.getSession();
      await supabase.from("tours").update({ status: "completed" }).eq("id", savedTourId);
      if (session?.user) {
        await supabase.from("activity_events").insert({
          user_id: session.user.id,
          event_type: "tour_completed",
          metadata: { tour_id: savedTourId },
        });
        await fetch("/api/notify", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({ eventType: "tour_completed", title: "Tournée terminée" }),
        }).catch(() => undefined);
        await fetch("/api/push/send", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${session.access_token}`,
          },
          body: JSON.stringify({
            eventType: "tour_completed",
            title: "Tournée terminée",
            body: "Toutes les étapes de ta tournée ont été validées.",
          }),
        }).catch(() => undefined);
      }
    }
  }, [savedTourId]);

  async function refreshTraffic() {
    setTrafficLoading(true);
    try {
      const response = await fetch("/api/trafic", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Flux trafic indisponible");
      setTraffic(data as TrafficData);
      setTrafficError("");
    } catch (error) {
      setTrafficError(error instanceof Error ? error.message : "Impossible de charger le trafic.");
    } finally {
      setTrafficLoading(false);
    }
  }

  useEffect(() => {
    refreshTraffic();
    const interval = window.setInterval(refreshTraffic, 180000);
    return () => window.clearInterval(interval);
  }, []);

  const navigationSteps = useMemo<TourStep[]>(() => {
    const base: TourStep[] = tourSteps.length
      ? tourSteps
      : stops.map((stop, index): TourStep => ({ id: stop.id || String(index), kind: "Étape", place: stop.name }));
    if (!base.length || base[base.length - 1].kind === "Retour au dépôt") return base;
    return [...base, { id: "return-depot", kind: "Retour au dépôt", place: DEPOT_ADDRESS }];
  }, [tourSteps, stops]);

  useEffect(() => {
    try {
      if (!routePreview) {
        window.localStorage.removeItem(SAVED_TOUR_SESSION_KEY);
        return;
      }
      window.localStorage.setItem(SAVED_TOUR_SESSION_KEY, JSON.stringify({
        savedAt: Date.now(),
        routePreview,
        tourSteps,
        stops,
        plan,
        rawText,
      } satisfies SavedTourSession));
    } catch {
      // Si le stockage local est plein ou indisponible, la tournée reste utilisable
      // pendant que la page demeure ouverte.
    }
  }, [routePreview, tourSteps, stops, plan, rawText]);

  const routeMarkers = useMemo(() => routePreview ? [
    { name: DEPOT_ADDRESS, kind: "Dépôt", coordinate: routePreview.depot.coordinate, geofenceRadiusMeters: routePreview.depot.geofenceRadiusMeters },
    ...routePreview.stops.map((stop) => ({ name: stop.place, kind: stop.kind, coordinate: stop.coordinate, geofenceRadiusMeters: stop.geofenceRadiusMeters, geofenceGeoJSON: stop.geofenceGeoJSON ?? undefined })),
  ] : [], [routePreview]);

  const mapsUrl = useMemo(() => {
    const orderedPlaces = tourSteps.length ? tourSteps.map((step) => step.place) : stops.map((stop) => stop.name);
    if (orderedPlaces.length < 1) return "";
    if (orderedPlaces[orderedPlaces.length - 1] !== DEPOT_ADDRESS) orderedPlaces.push(DEPOT_ADDRESS);
    const origin = encodeURIComponent(DEPOT_ADDRESS);
    const destination = encodeURIComponent(orderedPlaces[orderedPlaces.length - 1]);
    const waypoints = orderedPlaces.slice(0, -1).map((place) => encodeURIComponent(place)).join("%7C");
    return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${destination}&travelmode=driving${waypoints ? `&waypoints=${waypoints}` : ""}`;
  }, [stops, tourSteps]);

  async function analyzeRouteTraffic(geometry: [number, number][]) {
    setTrafficIncidents([]);
    setTrafficIncidentStatus("loading");

    if (!Array.isArray(geometry) || geometry.length < 2 || geometry.some((point) =>
      !Array.isArray(point) || point.length < 2 ||
      !Number.isFinite(Number(point[0])) || !Number.isFinite(Number(point[1])) ||
      Math.abs(Number(point[0])) > 180 || Math.abs(Number(point[1])) > 90
    )) {
      setTrafficIncidentStatus("error");
      setTrafficIncidentMessage("Le calcul du trajet n’a pas fourni un tracé GPS exploitable. Recalcule l’aperçu du trajet avant de relancer le trafic.");
      return;
    }

    const trafficGeometry = simplifyTrafficGeometry(geometry);
    setTrafficIncidentMessage(
      trafficGeometry.length < geometry.length
        ? "Le tracé est automatiquement optimisé pour l’analyse. Le serveur contrôle les bouchons et les incidents sur ton itinéraire…"
        : "Le serveur contrôle actuellement les bouchons et les incidents sur ton itinéraire…"
    );
    const supabase = getSupabaseBrowserClient();
    const { data: { session } } = await supabase?.auth.getSession() ?? { data: { session: null } };
    if (!session?.user) {
      setTrafficIncidentStatus("error");
      setTrafficIncidentMessage("Session expirée. Reconnecte-toi puis relance l’analyse du trafic.");
      return;
    }

    let incidentData: { incidents?: TrafficIncident[]; error?: string } | null = null;
    let analysisError = "";
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        setTrafficIncidentMessage(
          attempt === 0
            ? "Le serveur contrôle actuellement les bouchons et les incidents sur ton itinéraire…"
            : "Nouvelle tentative automatique (" + (attempt + 1) + "/3) : le serveur relance le contrôle TomTom…"
        );
        const incidentResponse = await fetch("/api/trafic/itinerary", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
          cache: "no-store",
          body: JSON.stringify({ geometry: trafficGeometry }),
        });
        const parsed = await incidentResponse.json().catch(() => ({}));
        if (!incidentResponse.ok) {
          const message = parsed.error || "Analyse TomTom indisponible (HTTP " + incidentResponse.status + ").";
          if ([429, 500, 502, 503, 504].includes(incidentResponse.status) && attempt < 2) {
            analysisError = message;
            await new Promise((resolve) => window.setTimeout(resolve, 800 * (attempt + 1)));
            continue;
          }
          // Une erreur 4xx est définitive pour cette requête : ne pas la répéter trois fois.
          analysisError = message;
          break;
        }
        incidentData = parsed;
        analysisError = "";
        break;
      } catch (error) {
        analysisError = error instanceof Error ? error.message : "Analyse TomTom impossible.";
        if (attempt < 2) {
          await new Promise((resolve) => window.setTimeout(resolve, 800 * (attempt + 1)));
          continue;
        }
      }
    }

    if (!incidentData) {
      setTrafficIncidentStatus("error");
      setTrafficIncidentMessage("Le contrôle du trafic n’a pas abouti : " + (analysisError || "service TomTom momentanément indisponible.") + " Tu peux relancer l’analyse avec le bouton ci-dessous.");
      try {
        const pushResponse = await fetch("/api/push/send", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
          body: JSON.stringify({
            eventType: "traffic_alert",
            title: "Trafic non vérifié — relance possible",
            body: ("Le contrôle du trafic n’a pas abouti : " + (analysisError || "TomTom indisponible") + ". Ouvre Navigateur Intelligent et appuie sur « Relancer l’analyse » pour réessayer.").slice(0, 220),
          }),
        });
        const pushResult = await pushResponse.json().catch(() => ({}));
        if (!pushResponse.ok) {
          setTrafficIncidentMessage((current) => current + " La notification n’a pas pu être envoyée : " + (pushResult.error || "service push indisponible") + ".");
        } else if (pushResult.sent > 0) {
          setTrafficIncidentMessage((current) => current + " Notification de relance envoyée sur " + pushResult.sent + " appareil(s).");
        } else {
          setTrafficIncidentMessage((current) => current + " Aucun appareil n’est inscrit aux notifications : active-les dans Paramètres.");
        }
      } catch {
        setTrafficIncidentMessage((current) => current + " Le service de notification n’a pas répondu.");
      }
      return;
    }

    const incidents = (Array.isArray(incidentData.incidents) ? incidentData.incidents : []) as TrafficIncident[];
    setTrafficIncidents(incidents);
    setTrafficIncidentStatus("ready");
    setTrafficIncidentMessage(incidents.length
      ? incidents.length + " perturbation(s) confirmée(s) sur les routes de ton parcours."
      : "Contrôle terminé : aucune perturbation TomTom détectée sur les routes de ton parcours au moment de l’analyse.");

    const first = incidents.find((incident) =>
      incident.severity === "major" || incident.severity === "moderate" ||
      (incident.delayMinutes !== null && incident.delayMinutes >= 10)
    ) ?? incidents[0];
    const notificationBody = first
      ? [
          [first.road, first.from, first.to].filter(Boolean).join(" · ") || first.description,
          first.delayMinutes !== null ? "retard estimé : " + first.delayMinutes + " min" : null,
          first.lengthMeters > 0 ? "portion concernée : " + (first.lengthMeters >= 1000 ? (first.lengthMeters / 1000).toFixed(1).replace(".", ",") + " km" : Math.round(first.lengthMeters) + " m") : null,
          "niveau : " + (first.severity === "major" ? "important" : first.severity === "moderate" ? "modéré" : "signalé"),
          incidents.length > 1 ? "+" + (incidents.length - 1) + " autre(s) perturbation(s)" : null,
        ].filter(Boolean).join(" · ")
      : "Aucune perturbation TomTom détectée sur ton itinéraire au moment de l’analyse.";
    try {
      const pushResponse = await fetch("/api/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
        body: JSON.stringify({
          eventType: "traffic_alert",
          title: first ? "Perturbation sur ton trajet" : "Trajet — aucune perturbation",
          body: notificationBody.slice(0, 220),
        }),
      });
      const pushResult = await pushResponse.json().catch(() => ({}));
      if (!pushResponse.ok) {
        setTrafficIncidentMessage((current) => current + " · Notification non envoyée : " + (pushResult.error || "erreur du service push") + ".");
      } else if (pushResult.sent > 0) {
        setTrafficIncidentMessage((current) => current + " · Notification envoyée sur " + pushResult.sent + " appareil(s).");
      } else if (pushResult.failed > 0) {
        setTrafficIncidentMessage((current) => current + " · Échec de livraison push (" + pushResult.failed + " appareil(s), code " + (pushResult.statusCode ?? "inconnu") + "). Réactive les notifications dans Paramètres.");
      } else {
        setTrafficIncidentMessage((current) => current + " · Aucun appareil inscrit n’a reçu la notification. Vérifie les notifications dans Paramètres.");
      }
    } catch {
      setTrafficIncidentMessage((current) => current + " · Le service de notification n’a pas répondu.");
    }
  }

  async function calculateRoute(stepsOverride?: TourStep[]) {
    const stepsToCalculate = stepsOverride ?? tourSteps;
    const routeStops = stepsToCalculate.length
      ? stepsToCalculate.map((step) => ({ kind: step.kind, place: step.place }))
      : stops.map((stop) => ({ kind: "Étape", place: stop.name }));
    if (routeStops.length && routeStops[routeStops.length - 1].kind !== "Retour au dépôt") routeStops.push({ kind: "Retour au dépôt", place: DEPOT_ADDRESS });
    if (!routeStops.length) {
      setRouteError("Ajoute d’abord au moins une livraison ou un chargement.");
      setRoutePreview(null);
      return;
    }
    setRouteLoading(true);
    setRouteError("");
    try {
      const supabase = getSupabaseBrowserClient();
      if (!supabase) throw new Error("Le service de compte n’est pas configuré.");
      const { data: { session } } = await supabase.auth.getSession();
      if (!session?.user) throw new Error("Connecte-toi pour calculer un itinéraire.");
      let mapPoints: { name: string; kind: string; latitude: number; longitude: number; radius_m: number }[] = [];
      const { data: savedPoints } = await supabase
        .from("map_points")
        .select("name,kind,latitude,longitude,radius_m");
      mapPoints = (savedPoints ?? []) as typeof mapPoints;
      const response = await fetch("/api/itineraire", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
        body: JSON.stringify({ stops: routeStops, mapPoints }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Calcul du trajet impossible.");
      setRoutePreview(data as RoutePreview);
      await analyzeRouteTraffic((data as RoutePreview).geometry);
      try {
        const preview = data as RoutePreview;
        const editablePoints = [
          { name: preview.depot.name, kind: "Dépôt", latitude: preview.depot.coordinate[1], longitude: preview.depot.coordinate[0], radius_m: preview.depot.geofenceRadiusMeters ?? 500 },
          ...preview.stops.filter((stop) => ["Chargement", "Livraison"].includes(stop.kind)).map((stop) => ({
            name: stop.place, kind: stop.kind, latitude: stop.coordinate[1], longitude: stop.coordinate[0], radius_m: stop.geofenceRadiusMeters ?? (stop.kind === "Chargement" ? 100 : 50),
          })),
        ];
        window.sessionStorage.setItem("trajet-last-route-points", JSON.stringify(editablePoints));
      } catch { /* L'aperçu reste utilisable même si le stockage local est indisponible. */ }
      setRouteSaveToken((current) => current + 1);
    } catch (error) {
      setRoutePreview(null);
      setRouteError(error instanceof Error ? error.message : "Impossible de calculer le trajet.");
    } finally {
      setRouteLoading(false);
    }
  }

  function handleReplayTour(tour: {
    title: string;
    planDay: string | null;
    departureTime: string | null;
    sourceText: string | null;
    steps: TourStep[];
  }) {
    if (navigationActive) {
      setMessage("Arrête le suivi GPS avant de recharger une tournée.");
      return;
    }
    const replaySteps = tour.steps.map((step, index) => ({
      ...step,
      id: "replay-" + Date.now() + "-" + index,
    }));
    if (replaySteps.length === 0) {
      setMessage("Cette tournée ne contient aucune étape enregistrée.");
      return;
    }

    setTourSteps(replaySteps);
    setStops(replaySteps
      .filter((step) => step.kind === "Livraison" || step.kind === "Chargement")
      .map((step, index) => ({ id: "replay-stop-" + index, name: step.place })));
    setPlan({
      day: tour.planDay ?? "",
      departure: tour.departureTime ?? "",
      origin: "",
      missions: [],
      steps: replaySteps,
      notes: [],
    });
    setRawText(tour.sourceText ?? "");
    setRoutePreview(null);
    setRouteError("");
    setTrafficIncidents([]);
    setTrafficIncidentStatus("idle");
    setTrafficIncidentMessage("");
    setActiveMenu("dashboard");
    setMenuOpen(false);
    setMessage("Tournée « " + tour.title + " » rechargée. Le nouvel itinéraire est en cours de calcul.");
    void calculateRoute(replaySteps);
  }

  function handleManualText() {
    const text = manualText.trim();
    if (!text) {
      setMessage("Colle d’abord le texte de ta tournée dans la zone prévue.");
      return;
    }
    const parsed = parsePlan(text);
    setRawText(text);
    setPlan(parsed.plan);
    setTourSteps(parsed.plan.steps);
    if (parsed.destinations.length) {
      setStops(parsed.destinations.map((name, index) => ({ id: `manual-${Date.now()}-${index}`, name })));
      setMessage(`${parsed.destinations.length} destination(s) repérée(s) dans ton texte. Vérifie les étapes avant de créer le trajet.`);
    } else {
      setStops([]);
      setTourSteps([]);
      setMessage("Je n’ai pas identifié de livraison dans ce texte. Vérifie qu’il contient les noms des destinations, par exemple « livraison BHS Saint-Amand ».");
    }
  }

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
    setTourSteps([]);
  }

  function updateCity(id: string, name: string) {
    setStops((current) => current.map((stop) => stop.id === id ? { ...stop, name } : stop));
    setTourSteps([]);
  }

  function moveCity(index: number, direction: -1 | 1) {
    setStops((current) => {
      const next = [...current];
      const target = index + direction;
      if (target < 0 || target >= next.length) return current;
      [next[index], next[target]] = [next[target], next[index]];
      return next;
    });
    setTourSteps([]);
  }

  function removeCity(id: string) {
    setStops((current) => current.filter((stop) => stop.id !== id));
    setTourSteps([]);
  }

  if (authStatus === "checking") {
    return <main className="shell"><section className="panel" aria-live="polite"><h1>Vérification de la connexion…</h1><p>Le site charge ton espace sécurisé.</p></section></main>;
  }

  if (authStatus !== "signed-in") {
    return (
      <main className="shell">
        <header className="topbar"><a className="brand" href="#" aria-label="Trajet accueil"><span className="brand-mark">T</span><span>trajet<span className="brand-dot">.</span></span></a><span className="top-pill">ESPACE SÉCURISÉ</span></header>
        <AccountHistory
          steps={navigationSteps}
          planDay={plan?.day ?? ""}
          departureTime={plan?.departure ?? ""}
          sourceText={rawText}
          routeSaveToken={routeSaveToken}
          onSavedTourIdChange={setSavedTourId}
          onReplayTour={handleReplayTour}
          navigationActive={navigationActive}
          view="connections"
          visible={true}
        />
        <p className="safety-note">Connecte-toi ou crée un compte pour accéder au tableau de bord, aux tournées et aux paramètres.</p>
      </main>
    );
  }

  return (
    <main className="shell">
      <header className="topbar">
        <a className="brand" href="#" aria-label="Trajet accueil"><span className="brand-mark">T</span><span>trajet<span className="brand-dot">.</span></span></a>
        <div className="home-top-actions">
          <div className="app-menu">
            <button type="button" className="app-menu-trigger" aria-expanded={menuOpen} onClick={() => setMenuOpen((open) => !open)}>Menu <span aria-hidden="true">⌄</span></button>
            {menuOpen && <nav className="app-menu-dropdown" aria-label="Menu principal">
              <button type="button" onClick={() => { setActiveMenu("dashboard"); setMenuOpen(false); }}>Tableau de bord</button>
              <button type="button" onClick={() => { setActiveMenu("connections"); setMenuOpen(false); }}>Connexions</button>
              <button type="button" onClick={() => { setActiveMenu("tours"); setMenuOpen(false); }}>Mes tournées</button>
              <button type="button" onClick={() => { setActiveMenu("settings"); setMenuOpen(false); }}>Paramètres</button>
            </nav>}
          </div>
          <a className="point-editor-shortcut" href="/edition">Modifier les points GPS ↗</a>
          <span className="top-pill"><span className="pulse" /> BÊTA</span>
        </div>
      </header>

      <AccountHistory
        steps={navigationSteps}
        planDay={plan?.day ?? ""}
        departureTime={plan?.departure ?? ""}
        sourceText={rawText}
        routeSaveToken={routeSaveToken}
        onSavedTourIdChange={setSavedTourId}
        onReplayTour={handleReplayTour}
        navigationActive={navigationActive}
        view={activeMenu === "tours" ? "tours" : "connections"}
        visible={activeMenu === "connections" || activeMenu === "tours"}
      />
      <section className="panel settings-panel" hidden={activeMenu !== "settings"}>
        <div className="section-heading"><div><h2>Paramètres</h2></div><span className="section-note">Préférences de l’application</span></div>
        <PushNotifications />
      </section>

      <div hidden={activeMenu !== "dashboard"}>
      <section className="hero">
        <div className="eyebrow"><span className="eyebrow-line" /> VOTRE ROUTE, PLUS SIMPLE</div>
        <h1>Une photo ou un texte.<br /><span>Un itinéraire.</span></h1>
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
        <div className="text-entry">
          <div className="section-heading"><div><h3>Ou saisir / coller le texte</h3></div><span className="section-note">Saisie manuelle</span></div>
          <textarea
            value={manualText}
            onChange={(event) => setManualText(event.target.value)}
            placeholder={`Pour lundi\nDépart 5h\n- livraison BHS Saint-Amand\n(Préchargement CBS)\n- CBS -> BHS Feignies\n- CBS -> BHS Saint-Amand`}
            rows={7}
            aria-label="Texte de la tournée"
          />
          <button type="button" className="primary-button" onClick={handleManualText}>Analyser le texte</button>
        </div>
        {message && <p className="notice">{message}</p>}
        {rawText && <details className="ocr-details"><summary>Voir le texte reconnu</summary><pre>{rawText}</pre></details>}
      </section>

      <section className="panel">
        <div className="section-heading"><div><span className="step">02</span><h2>Vérifier les villes</h2></div><span className="count">{stops.length} étape{stops.length > 1 ? "s" : ""}</span></div>
        <p className="section-description">Le départ est toujours fixé au dépôt. Les chargements et livraisons suivent ensuite l’ordre de la tournée.</p>
        <div className="notice"><strong>Départ fixe — dépôt</strong><p>{DEPOT_ADDRESS}</p></div>
        {plan && (plan.day || plan.departure || plan.origin || plan.missions.length > 0) && <div className="notice"><strong>Résumé de la tournée</strong><p>{[plan.day && `Jour : ${plan.day}`, plan.departure && `Heure : ${plan.departure}`].filter(Boolean).join(" · ")}</p>{plan.steps.length > 0 ? <ol>{plan.steps.map((step) => <li key={step.id}><strong>{step.kind} :</strong> {step.place}{step.detail ? ` — ${step.detail}` : ""}</li>)}</ol> : plan.missions.length > 0 && <ul>{plan.missions.map((mission, index) => <li key={`${index}-${mission}`}>{mission}</li>)}</ul>}{plan.notes.length > 0 && <p><strong>Notes :</strong> {plan.notes.join(" · ")}</p>}</div>}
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
      </section>

      <section className="panel route-panel">
        <div className="section-heading"><div><span className="step">03</span><h2>Ton itinéraire</h2></div><span className="live-tag">PRÊT À CALCULER</span></div>
        <p className="section-description">Le parcours commence toujours au dépôt, puis suit les chargements et livraisons dans l’ordre de la tournée.</p>
        <button type="button" className="primary-button route-calculate" onClick={() => void calculateRoute()} disabled={routeLoading || (tourSteps.length === 0 && stops.length === 0)}>
          <span>{routeLoading ? "Calcul du parcours…" : "Afficher l’aperçu de mon trajet"}</span><span className="button-arrow">⌖</span>
        </button>
        {routeError && <p className="route-error">{routeError}</p>}
        {routePreview && <>
          <div className="route-summary">
            <div><strong>{routePreview.distanceKm} km</strong><span>Distance estimée</span></div>
            <div><strong>{Math.floor(routePreview.durationMinutes / 60)} h {routePreview.durationMinutes % 60} min</strong><span>Durée estimée hors trafic</span></div>
          </div>
          <div className="speed-limit-card">
            <div className="speed-limit-heading">
              <span className="traffic-kicker">DONNÉES CARTOGRAPHIQUES · AVANT DÉPART</span>
              <strong>Limitations repérées sur le parcours</strong>
            </div>
            {routePreview.speedLimits?.length ? (
              <ul className="speed-limit-list">
                {routePreview.speedLimits.map((item, index) => (
                  <li key={item.road + "-" + item.value + "-" + index}>
                    <span className="speed-limit-sign" aria-label={"Limitation " + item.value}>{item.value.replace(/ km\/h/g, "")}</span>
                    <span>{item.road}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="speed-limit-empty">Aucune valeur exploitable trouvée.</p>}
            <p className="speed-limit-note">{routePreview.speedLimitNote || "Données cartographiques non disponibles."}</p>
            <p className="speed-limit-warning">Source : OpenStreetMap. Informations indicatives, non officielles et parfois incomplètes. Toujours vérifier les panneaux et la signalisation sur place.</p>
          </div>
          <RouteMap geometry={routePreview.geometry} markers={routeMarkers} currentPosition={currentPosition} trafficEnabled />
          <p className="map-legend"><span className="legend-dot depot-dot" /> Dépôt <span className="legend-dot load-dot" /> Chargement <span className="legend-dot delivery-dot" /> Livraison</p>
          <p className="map-note">{routePreview.note} Calcul basé sur OpenStreetMap / OSRM.</p>
          <section className="traffic-card traffic-live traffic-predeparture" aria-live="polite">
            <span className="traffic-icon" aria-hidden="true">⌁</span>
            <div className="traffic-content">
              <span className="traffic-kicker">ANALYSE DU TRACÉ · TOMTOM</span>
              <strong>Incidents sur ton parcours</strong>
              <p>{trafficIncidentMessage || (trafficIncidentStatus === "loading" ? "Analyse en cours…" : "L’analyse des incidents n’a pas encore été lancée.")}</p>
              {trafficIncidentStatus === "loading" && <p className="traffic-analysis-live" role="status">⏳ Le serveur contrôle les bouchons et les incidents sur le parcours. Le résultat s’affichera dès que TomTom aura répondu.</p>}
              {trafficIncidentStatus === "error" && <button type="button" className="account-secondary" onClick={() => void analyzeRouteTraffic(routePreview.geometry)}>Relancer l’analyse du trafic</button>}
              {trafficIncidents.length > 0 && <ul className="speed-limit-list">
                {trafficIncidents.map((incident) => {
                  const categories: Record<string, string> = {
                    jam: "Bouchon", accident: "Accident", roadWorks: "Travaux",
                    roadClosed: "Route fermée", laneClosed: "Voie fermée",
                    brokenDownVehicle: "Véhicule en panne", dangerousConditions: "Danger",
                    flooding: "Inondation", fog: "Brouillard", ice: "Verglas",
                    rain: "Pluie", wind: "Vent", unknown: "Incident",
                  };
                  const location = [incident.road, incident.from, incident.to].filter(Boolean).join(" · ");
                  return <li key={incident.id}>
                    <span className="traffic-dot traffic-congested" />
                    <span><strong>{categories[incident.category] || incident.description}</strong>
                    {location && <span> — {location}</span>}
                    {incident.delayMinutes !== null && <span> · retard estimé : {incident.delayMinutes} min</span>}
                    <small> · {incident.severity === "major" ? "important" : incident.severity === "moderate" ? "modéré" : "signalé"}</small></span>
                  </li>;
                })}
              </ul>}
              <small>Source : TomTom Traffic Incidents. Les données peuvent évoluer ; elles ne remplacent pas la signalisation routière. Ne consulte pas l’écran en conduisant.</small>
            </div>
          </section>
        </>}
        <NavigationMode
          steps={navigationSteps}
          onPositionChange={handleGpsPosition}
          routeGeometry={routePreview?.geometry ?? []}
          routeMarkers={routeMarkers}
          onStepCompleted={handleStepCompleted}
          onActiveChange={handleNavigationActiveChange}
        />
        <a className={mapsUrl ? "primary-button maps-button" : "primary-button disabled maps-button"} href={mapsUrl || undefined} target="_blank" rel="noreferrer" aria-disabled={!mapsUrl} onClick={(e) => { if (!mapsUrl) e.preventDefault(); }}>
          <span>Ouvrir la navigation dans Google Maps</span><span className="button-arrow">↗</span>
        </a>
        <div className="traffic-card traffic-live traffic-predeparture">
          <span className="traffic-icon" aria-hidden="true">⌁</span>
          <div className="traffic-content">
            <span className="traffic-kicker">CONSULTATION AVANT DÉPART</span>
            <strong>État du trafic — secteur de Lille</strong>
            {trafficLoading && !traffic && <p>Chargement des données gratuites de Bison Futé…</p>}
            {traffic && <>
              <p className="traffic-status"><span className={`traffic-dot traffic-${traffic.status}`} />Tendance générale : <strong>{traffic.label}</strong></p>
              <div className="traffic-breakdown">
                {Object.entries(traffic.counts).map(([label, count]) => <span key={label}>{label} <strong>{count}</strong></span>)}
              </div>
              <p>{traffic.total} mesures de circulation disponibles.</p>
              {traffic.publicationTime && <p>Dernière publication des données : {new Date(traffic.publicationTime).toLocaleString("fr-FR")}</p>}
              <p className="traffic-source">Actualisation automatique toutes les 3 minutes lorsque cette page est ouverte.</p>
            </>}
            {trafficError && <p className="traffic-error">{trafficError}. Les données de circulation sont momentanément indisponibles.</p>}
            <p className="traffic-limit">Attention : ces informations donnent une tendance globale sur le réseau suivi autour de Lille. Elles ne confirment pas l’état de chaque route de ta tournée et ne remplacent pas les informations de circulation de Google Maps.</p>
            <p className="traffic-source">Source : Bison Futé · données ouvertes gratuites.</p>
          </div>
          <button type="button" className="traffic-refresh" onClick={refreshTraffic} disabled={trafficLoading}>{trafficLoading ? "…" : "Actualiser"}</button>
        </div>
      </section>

      </div>
      <footer><span>trajet<span className="brand-dot">.</span></span><span>Conçu pour préparer la route sereinement.</span></footer>
      <p className="safety-note">Prépare ton trajet avant de partir. Ne manipule pas ton téléphone en conduisant ; utilise les instructions vocales de ton application de navigation.</p>
    </main>
  );
}
