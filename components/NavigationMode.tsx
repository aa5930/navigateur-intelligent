"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import RouteMap from "@/components/RouteMap";
import { getSupabaseBrowserClient } from "@/lib/supabase/client";

type TourStep = { id: string; kind: string; place: string };
type Position = { latitude: number; longitude: number };
type TrafficIncident = {
  id?: string;
  category?: string;
  severity?: string;
  road?: string;
  from?: string;
  to?: string;
  delayMinutes?: number | null;
  description?: string;
  coordinates?: [number, number][];
};
type GeofenceGeoJSON = { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] };

const NAVIGATION_PROGRESS_KEY = "trajet-navigation-progress-v1";

function navigationSignature(steps: TourStep[]) {
  return JSON.stringify(steps.map((step) => [step.id, step.kind, step.place]));
}

function readNavigationProgress(steps: TourStep[]) {
  if (typeof window === "undefined" || steps.length === 0) return null;
  try {
    const raw = window.localStorage.getItem(NAVIGATION_PROGRESS_KEY);
    if (!raw) return null;
    const saved = JSON.parse(raw);
    if (!saved || !Number.isFinite(saved.savedAt) || Date.now() - saved.savedAt > 24 * 60 * 60 * 1000 ||
        saved.signature !== navigationSignature(steps) ||
        typeof saved.active !== "boolean" ||
        !Number.isInteger(saved.stepIndex) || saved.stepIndex < 0 || saved.stepIndex > steps.length ||
        !saved.completedAt || typeof saved.completedAt !== "object") {
      return null;
    }
    return {
      active: saved.active,
      stepIndex: saved.stepIndex as number,
      completedAt: saved.completedAt as Record<string, string>,
      dayFinished: saved.dayFinished === true,
    };
  } catch {
    return null;
  }
}


const DELIVERY_ZONE_RADIUS_METERS = 50;
const LOADING_ZONE_RADIUS_METERS = 100;
const DEPOT_ZONE_RADIUS_METERS = 500;
const MAX_GPS_ACCURACY_METERS = 25;
const TRAFFIC_POLL_INTERVAL_MS = 60 * 1000;
const TRAFFIC_PASSED_CLEARANCE_METERS = 60;
const TRAFFIC_PROGRESS_BACKTRACK_METERS = 100;
const TRAFFIC_REROUTE_JAM_COUNT = 3;
const TRAFFIC_REROUTE_DELAY_MINUTES = 15;

function getPreferredTrafficVoice(voices: SpeechSynthesisVoice[]) {
  const frenchVoices = voices.filter((voice) => voice.lang.toLowerCase().startsWith("fr"));
  const isAmelieCanadian = (voice: SpeechSynthesisVoice) => {
    const normalizedName = voice.name.toLowerCase().replace(/é/g, "e");
    return normalizedName.includes("amelie") && voice.lang.toLowerCase().startsWith("fr-ca");
  };
  return frenchVoices.find(isAmelieCanadian)
    ?? frenchVoices.find((voice) => voice.lang.toLowerCase().startsWith("fr-ca"))
    ?? frenchVoices.find((voice) => voice.lang.toLowerCase().startsWith("fr-fr"))
    ?? frenchVoices[0];
}

function normalizePlace(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function pointInRing(longitude: number, latitude: number, ring: number[][]) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    const intersects = ((yi > latitude) !== (yj > latitude)) &&
      (longitude < ((xj - xi) * (latitude - yi)) / ((yj - yi) || Number.EPSILON) + xi);
    if (intersects) inside = !inside;
  }
  return inside;
}

function pointInGeofence(longitude: number, latitude: number, geometry: GeofenceGeoJSON) {
  const inPolygon = (rings: number[][][]) => {
    if (!rings.length || !pointInRing(longitude, latitude, rings[0])) return false;
    return !rings.slice(1).some((hole) => pointInRing(longitude, latitude, hole));
  };
  return geometry.type === "Polygon"
    ? inPolygon(geometry.coordinates)
    : geometry.coordinates.some(inPolygon);
}

function distanceMeters(a: Position, b: Position) {
  const rad = (value: number) => (value * Math.PI) / 180;
  const dLat = rad(b.latitude - a.latitude);
  const dLon = rad(b.longitude - a.longitude);
  const lat1 = rad(a.latitude);
  const lat2 = rad(b.latitude);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 6371000 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
}

type RouteCoordinate = [number, number];
type RouteProjection = { distanceMeters: number; alongMeters: number };

function buildRouteCumulativeMeters(route: RouteCoordinate[]) {
  const cumulative = [0];
  for (let index = 1; index < route.length; index++) {
    const previous: Position = { latitude: route[index - 1][1], longitude: route[index - 1][0] };
    const current: Position = { latitude: route[index][1], longitude: route[index][0] };
    cumulative.push(cumulative[index - 1] + distanceMeters(previous, current));
  }
  return cumulative;
}

function projectPointToRoute(
  point: RouteCoordinate,
  route: RouteCoordinate[],
  cumulativeMeters: number[],
  minimumAlongMeters = 0,
): RouteProjection | null {
  let nearest: RouteProjection | null = null;
  for (let index = 0; index < route.length - 1; index++) {
    const segmentStartMeters = cumulativeMeters[index] ?? 0;
    const segmentEndMeters = cumulativeMeters[index + 1] ?? segmentStartMeters;
    if (segmentEndMeters < minimumAlongMeters) continue;

    const a = route[index];
    const b = route[index + 1];
    const latitude = (point[1] + a[1] + b[1]) / 3;
    const scaleX = 111320 * Math.cos(latitude * Math.PI / 180);
    const scaleY = 110540;
    const px = point[0] * scaleX;
    const py = point[1] * scaleY;
    const ax = a[0] * scaleX;
    const ay = a[1] * scaleY;
    const bx = b[0] * scaleX;
    const by = b[1] * scaleY;
    const dx = bx - ax;
    const dy = by - ay;
    const lengthSquared = dx * dx + dy * dy;
    const t = lengthSquared
      ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / lengthSquared))
      : 0;
    const alongMeters = segmentStartMeters + (segmentEndMeters - segmentStartMeters) * t;
    if (alongMeters < minimumAlongMeters) continue;

    const distance = Math.hypot(px - ax - t * dx, py - ay - t * dy);
    if (!nearest || distance < nearest.distanceMeters) {
      nearest = { distanceMeters: distance, alongMeters };
    }
  }
  return nearest;
}

function getIncidentRouteRange(
  coordinates: [number, number][],
  route: RouteCoordinate[],
  cumulativeMeters: number[],
  minimumAlongMeters: number,
) {
  if (!coordinates.length) return null;
  const sampleCount = Math.min(coordinates.length, 32);
  const projectedAlong: number[] = [];
  for (let sample = 0; sample < sampleCount; sample++) {
    const coordinateIndex = sampleCount === 1
      ? 0
      : Math.round(sample * (coordinates.length - 1) / (sampleCount - 1));
    const projection = projectPointToRoute(
      coordinates[coordinateIndex],
      route,
      cumulativeMeters,
      minimumAlongMeters,
    );
    if (projection && projection.distanceMeters <= 40) {
      projectedAlong.push(projection.alongMeters);
    }
  }
  if (!projectedAlong.length) return null;
  return {
    startMeters: Math.min(...projectedAlong),
    endMeters: Math.max(...projectedAlong),
  };
}

function getTrafficIncidentKey(incident: TrafficIncident) {
  return String(incident.id || [
    incident.category || "unknown",
    incident.road || "",
    incident.from || "",
    incident.to || "",
  ].join("|"));
}

export default function NavigationMode({
  steps,
  onPositionChange,
  routeGeometry,
  routeMarkers,
  onStepCompleted,
  onActiveChange,
}: {
  steps: TourStep[];
  onPositionChange: (position: Position | null) => void;
  routeGeometry: [number, number][];
  routeMarkers: { name: string; kind: string; coordinate: [number, number]; geofenceRadiusMeters?: number; geofenceGeoJSON?: GeofenceGeoJSON }[];
  onStepCompleted?: (stepIndex: number, step: TourStep, completedAt: string) => void;
  onActiveChange?: (active: boolean) => void;
}) {
  const restoredProgress = useMemo(() => readNavigationProgress(steps), [steps]);
  const [active, setActive] = useState(() => restoredProgress?.active ?? false);
  const [expanded, setExpanded] = useState(() => restoredProgress?.active ?? false);
  const [position, setPosition] = useState<Position | null>(null);
  const [speedKmh, setSpeedKmh] = useState<number | null>(null);
  const [timerSpeedKmh, setTimerSpeedKmh] = useState<number | null>(null);
  const [movementStatus, setMovementStatus] = useState("À l’arrêt ou en attente du GPS");
  const [stepIndex, setStepIndex] = useState(() => restoredProgress?.stepIndex ?? 0);
  const [completedAt, setCompletedAt] = useState<Record<string, string>>(() => restoredProgress?.completedAt ?? {});
  const [error, setError] = useState("");
  const [locationStatus, setLocationStatus] = useState("GPS non démarré");
  const [trafficMonitorStatus, setTrafficMonitorStatus] = useState("Surveillance du trafic inactive");
  const [trafficNextCheckAt, setTrafficNextCheckAt] = useState<number | null>(null);
  const [trafficClock, setTrafficClock] = useState(() => Date.now());
  const [trafficAnalysisInProgress, setTrafficAnalysisInProgress] = useState(false);
  const [voiceAnnouncementsEnabled, setVoiceAnnouncementsEnabled] = useState(true);
  const voiceAnnouncementsEnabledRef = useRef(true);
  const frenchVoicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const latestTrafficIncidentsRef = useRef<TrafficIncident[]>([]);
  const latestPositionRef = useRef<Position | null>(null);
  const trafficBaselineRef = useRef(false);
  const trafficHadIncidentsRef = useRef(false);
  const trafficKnownRef = useRef<Map<string, string>>(new Map());
  const trafficRerouteAdviceActiveRef = useRef(false);
  const trafficPollBusyRef = useRef(false);
  const trafficProgressMetersRef = useRef<number | null>(null);
  const trafficKnownRouteEndsRef = useRef<Map<string, number>>(new Map());
  const speedSamples = useRef<number[]>([]);
  const movingFixes = useRef(0);
  const stoppedFixes = useRef(0);
  const previousSpeedFix = useRef<(Position & { accuracy: number; timestamp: number }) | null>(null);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [gpsFixAt, setGpsFixAt] = useState<number | null>(null);
  const gpsFixAtRef = useRef<number | null>(null);
  const [insideDeliveryZone, setInsideDeliveryZone] = useState(false);
  const [dayFinished, setDayFinished] = useState(() => restoredProgress?.dayFinished ?? false);
  const dayCompletionStarted = useRef(false);
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [timerSource, setTimerSource] = useState<"gps" | null>(null);
  const [timerReady, setTimerReady] = useState(false);
  const timerStepId = useRef<string | null>(null);

  useEffect(() => {
    try {
      if (!steps.length) {
        window.localStorage.removeItem(NAVIGATION_PROGRESS_KEY);
        return;
      }
      window.localStorage.setItem(NAVIGATION_PROGRESS_KEY, JSON.stringify({
        savedAt: Date.now(),
        signature: navigationSignature(steps),
        active,
        stepIndex,
        completedAt,
        dayFinished,
      }));
    } catch {
      // La navigation continue même si le stockage local est indisponible.
    }
  }, [steps, active, stepIndex, completedAt, dayFinished]);

  useEffect(() => {
    onActiveChange?.(active);
  }, [active, onActiveChange]);

  useEffect(() => {
    if (trafficNextCheckAt === null) return;
    const countdownInterval = window.setInterval(() => setTrafficClock(Date.now()), 1000);
    return () => window.clearInterval(countdownInterval);
  }, [trafficNextCheckAt]);

  const trafficSecondsRemaining = trafficNextCheckAt === null
    ? null
    : Math.max(0, Math.ceil((trafficNextCheckAt - trafficClock) / 1000));
  const formattedTrafficCountdown = trafficSecondsRemaining === null
    ? "—"
    : String(Math.floor(trafficSecondsRemaining / 60)).padStart(2, "0") + ":" +
      String(trafficSecondsRemaining % 60).padStart(2, "0");

  useEffect(() => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    const synthesis = window.speechSynthesis;
    const refreshVoices = () => {
      frenchVoicesRef.current = synthesis.getVoices().filter((voice) =>
        voice.lang.toLowerCase().startsWith("fr"),
      );
    };
    refreshVoices();
    synthesis.addEventListener("voiceschanged", refreshVoices);
    return () => synthesis.removeEventListener("voiceschanged", refreshVoices);
  }, []);

  const speakTrafficText = (text: string, force = false) => {
    if (!force && !voiceAnnouncementsEnabledRef.current) return;
    if (typeof window === "undefined" || !("speechSynthesis" in window) || typeof SpeechSynthesisUtterance === "undefined") {
      setTrafficMonitorStatus("Surveillance active · lecture vocale non prise en charge par ce navigateur.");
      return;
    }
    const synthesis = window.speechSynthesis;
    synthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = "fr-CA";
    utterance.rate = 0.93;
    utterance.pitch = 1;
    utterance.volume = 1;
    const availableVoices = frenchVoicesRef.current.length
      ? frenchVoicesRef.current
      : synthesis.getVoices();
    const preferredVoice = getPreferredTrafficVoice(availableVoices);
    if (preferredVoice) utterance.voice = preferredVoice;
    utterance.onerror = () => {
      setTrafficMonitorStatus("Surveillance active · la lecture vocale a rencontré un problème.");
    };
    synthesis.speak(utterance);
  };

  const speakTrafficIncidents = (
    incidents: TrafficIncident[],
    repeatAll = false,
    countChange?: { previous: number; current: number },
    recommendAlternative = false,
  ) => {
    if (!incidents.length) return;
    const labels: Record<string, string> = {
      jam: "Bouchon",
      accident: "Accident",
      roadWorks: "Travaux",
      roadClosed: "Route fermée",
      laneClosed: "Voie fermée",
      brokenDownVehicle: "Véhicule en panne",
      dangerousConditions: "Danger",
      flooding: "Inondation",
      fog: "Brouillard",
      ice: "Verglas",
      rain: "Pluie",
      wind: "Vent",
    };
    const details = incidents.map((incident, index) => {
      const kind = labels[String(incident.category || "")] || "Perturbation";
      const place = [incident.road, incident.from, incident.to].filter(Boolean).join(", ") || incident.description || "localisation non précisée";
      const delay = incident.delayMinutes !== null && incident.delayMinutes !== undefined
        ? " Retard estimé : " + incident.delayMinutes + " minute" + (incident.delayMinutes === 1 ? "." : "s.")
        : "";
      return (index + 1) + ". " + kind + " sur " + place + "." + delay;
    });
    const introduction = repeatAll
      ? "Récapitulatif complet du trafic."
      : countChange
        ? "Attention. Le nombre de perturbations augmente : " + countChange.current + " maintenant, contre " + countChange.previous + " au contrôle précédent."
        : "Mise à jour du trafic.";
    const rerouteAdvice = recommendAlternative
      ? " Il y a beaucoup de bouchons sur votre parcours. Un itinéraire alternatif est à envisager. Demandez à votre passager de le vérifier ou arrêtez-vous en sécurité avant de modifier la navigation."
      : "";
    speakTrafficText(introduction + " " + incidents.length + " perturbation" + (incidents.length === 1 ? " détectée. " : "s détectées. ") + details.join(" ") + rerouteAdvice);
  };

  const toggleVoiceAnnouncements = () => {
    const enabled = !voiceAnnouncementsEnabledRef.current;
    voiceAnnouncementsEnabledRef.current = enabled;
    setVoiceAnnouncementsEnabled(enabled);
    if (!enabled) {
      if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
      setTrafficMonitorStatus("Surveillance active · annonces vocales désactivées.");
      return;
    }
    speakTrafficText("Les annonces vocales sont activées. Les bouchons et les perturbations seront annoncés pendant le suivi GPS.");
  };

  useEffect(() => {
    if (!active) return;
    if (!("geolocation" in navigator)) {
      setError("La géolocalisation n’est pas disponible sur ce navigateur.");
      setActive(false);
      return;
    }

    setError("");
    setLocationStatus("Recherche de la position GPS…");
    const watchId = navigator.geolocation.watchPosition(
      (result) => {
        const next = {
          latitude: result.coords.latitude,
          longitude: result.coords.longitude,
        };
        setPosition(next);
        const fixTime = Date.now();
        gpsFixAtRef.current = fixTime;
        setGpsFixAt(fixTime);
        latestPositionRef.current = next;
        onPositionChange(next);

        // Audit vitesse : privilégie la vitesse Doppler du GPS. Si le navigateur ne
        // la fournit pas, estime la vitesse entre deux positions fiables et rapprochées.
        const accuracy = result.coords.accuracy;
        setGpsAccuracy(Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null);
        const timestamp = Number.isFinite(result.timestamp) ? result.timestamp : Date.now();
        const gpsSpeed = result.coords.speed;
        const directSpeed = typeof gpsSpeed === "number" && Number.isFinite(gpsSpeed) && gpsSpeed >= 0
          ? gpsSpeed * 3.6
          : null;
        let measuredSpeed = directSpeed !== null && directSpeed <= 180 ? directSpeed : null;
        const previousFix = previousSpeedFix.current;
        if (
          measuredSpeed === null &&
          Number.isFinite(accuracy) && accuracy <= 25 &&
          previousFix && timestamp > previousFix.timestamp
        ) {
          const elapsedSeconds = (timestamp - previousFix.timestamp) / 1000;
          const travelledMeters = distanceMeters(previousFix, next);
          const noiseThreshold = Math.max(8, (accuracy + previousFix.accuracy) * 0.65);
          if (elapsedSeconds >= 1.5 && elapsedSeconds <= 12) {
            if (travelledMeters >= noiseThreshold) {
              const calculated = (travelledMeters / elapsedSeconds) * 3.6;
              if (calculated <= 160) measuredSpeed = calculated;
            } else if (travelledMeters < noiseThreshold) {
              // Un déplacement inférieur au bruit attendu du GPS est traité comme nul.
              measuredSpeed = 0;
            }
          }
        }
        if (Number.isFinite(accuracy) && accuracy <= 25) {
          previousSpeedFix.current = { ...next, accuracy, timestamp };
        } else {
          previousSpeedFix.current = null;
        }

        if (measuredSpeed !== null && Number.isFinite(accuracy) && accuracy <= 25) {
          // Seuil du chronomètre basé sur le dernier relevé GPS fiable, sans attendre
          // la stabilisation de l'indicateur de vitesse affiché.
          setTimerSpeedKmh(measuredSpeed);
          const sample = Math.max(0, Math.min(250, measuredSpeed));
          speedSamples.current = [...speedSamples.current, sample].slice(-5);
          const sortedSamples = [...speedSamples.current].sort((a, b) => a - b);
          const filteredSpeed = sortedSamples[Math.floor(sortedSamples.length / 2)];
          // La vitesse affichée est confirmée sur plusieurs relevés pour éviter les oscillations.
          if (filteredSpeed >= 5) {
            movingFixes.current += 1;
            stoppedFixes.current = 0;
          } else if (filteredSpeed <= 2.5) {
            stoppedFixes.current += 1;
            movingFixes.current = 0;
          } else {
            movingFixes.current = 0;
            stoppedFixes.current = 0;
          }

          // Hystérésis d'affichage : ne pas faire osciller l'écran entre 0 et 6 km/h
          // sur un relevé isolé. On ne change la valeur qu'après confirmation.
          if (movingFixes.current >= 2) {
            setSpeedKmh(filteredSpeed);
            setMovementStatus("En déplacement");
          } else if (stoppedFixes.current >= 3) {
            setSpeedKmh(0);
            setMovementStatus("À l’arrêt");
          } else {
            setMovementStatus("Mesure GPS en cours de stabilisation");
          }
          setLocationStatus("GPS actualisé · précision ±" + Math.round(accuracy) + " m");
        } else {
          speedSamples.current = [];
          movingFixes.current = 0;
          stoppedFixes.current = 0;
          previousSpeedFix.current = null;
          setSpeedKmh(null);
          setTimerSpeedKmh(null);
          setMovementStatus("Vitesse indisponible — signal GPS imprécis");
          setLocationStatus("Position reçue, mais précision insuffisante pour afficher la vitesse");
        }
        setError("");
      },
      (geoError) => {
        setPosition(null);
        gpsFixAtRef.current = null;
        setGpsFixAt(null);
        onPositionChange(null);
        setInsideDeliveryZone(false);
        const message =
          geoError.code === 1
            ? "Autorise la localisation pour utiliser le suivi GPS."
            : geoError.code === 2
              ? "Position GPS indisponible. Vérifie le signal et les réglages de localisation."
              : "La recherche GPS a expiré. Réessaie dans un endroit dégagé.";
        setError(message);
        setLocationStatus("GPS indisponible");
        speedSamples.current = [];
        movingFixes.current = 0;
        stoppedFixes.current = 0;
        previousSpeedFix.current = null;
        setSpeedKmh(null);
        setTimerSpeedKmh(null);
        setGpsAccuracy(null);
        setMovementStatus("Position GPS indisponible");
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
    );

    const refreshGpsAfterResume = () => {
      if (document.visibilityState !== "visible") {
        // Les positions antérieures à la mise en veille ne doivent jamais alimenter
        // le chronomètre ni la progression trafic après le retour.
        latestPositionRef.current = null;
        gpsFixAtRef.current = null;
        setGpsFixAt(null);
        setTimerSpeedKmh(null);
        setInsideDeliveryZone(false);
        setMovementStatus("En attente de la reprise GPS");
        return;
      }
      navigator.geolocation.getCurrentPosition((result) => {
        const next = { latitude: result.coords.latitude, longitude: result.coords.longitude };
        const fixTime = Date.now();
        latestPositionRef.current = next;
        gpsFixAtRef.current = fixTime;
        setPosition(next);
        setGpsFixAt(fixTime);
        setGpsAccuracy(Number.isFinite(result.coords.accuracy) ? result.coords.accuracy : null);
        onPositionChange(next);
        setLocationStatus("GPS actualisé après reprise de l’application");
      }, () => {
        setLocationStatus("Reprise GPS en attente d’un nouveau signal…");
      }, { enableHighAccuracy: true, maximumAge: 0, timeout: 15000 });
    };
    document.addEventListener("visibilitychange", refreshGpsAfterResume);

    return () => {
      document.removeEventListener("visibilitychange", refreshGpsAfterResume);
      navigator.geolocation.clearWatch(watchId);
    };
  }, [active, onPositionChange]);


  // Surveillance automatique TomTom pendant toute la session GPS active.
  // Le serveur analyse le tracé complet ; le navigateur ne conserve que les incidents
  // situés après la progression GPS actuelle, afin d'ignorer ceux déjà dépassés.
  useEffect(() => {
    if (!active || routeGeometry.length < 2) {
      setTrafficMonitorStatus(active ? "Tracé indisponible : surveillance trafic non démarrée" : "Surveillance du trafic inactive");
      setTrafficNextCheckAt(null);
      setTrafficAnalysisInProgress(false);
      return;
    }
    let disposed = false;
    let scheduledCheckTimeout: number | undefined;
    const routeCumulativeMeters = buildRouteCumulativeMeters(routeGeometry);
    trafficProgressMetersRef.current = null;
    trafficKnownRouteEndsRef.current.clear();

    const sendTrafficPush = async (title: string, message: string) => {
      const supabase = getSupabaseBrowserClient();
      const { data: { session } } = await supabase?.auth.getSession() ?? { data: { session: null } };
      if (!session) {
        setTrafficMonitorStatus("Surveillance active, mais notifications indisponibles : reconnecte-toi au compte.");
        return;
      }
      const response = await fetch("/api/push/send", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
        body: JSON.stringify({ eventType: "traffic_alert", title, body: message.slice(0, 220) }),
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || "Envoi de notification impossible.");
      if (result.failed > 0) {
        setTrafficMonitorStatus("Surveillance active · échec de livraison des notifications (HTTP " + (result.statusCode ?? "inconnu") + ").");
      } else if (result.sent > 0) {
        setTrafficMonitorStatus("Surveillance active · dernière analyse notifiée sur " + result.sent + " appareil(s).");
      } else {
        setTrafficMonitorStatus("Surveillance active, mais aucun appareil n’est inscrit aux notifications.");
      }
    };

    const waitForTrafficVoiceToFinish = async () => {
      if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
      const synthesis = window.speechSynthesis;
      // Le prochain compte à rebours ne démarre qu'après la fin de la lecture vocale.
      // Le plafond évite de bloquer la surveillance si le navigateur ne termine pas
      // correctement une utterance.
      const deadline = Date.now() + 180000;
      while ((synthesis.speaking || synthesis.pending) && Date.now() < deadline) {
        await new Promise((resolve) => window.setTimeout(resolve, 250));
      }
    };

    const pollTraffic = async () => {
      if (disposed || trafficPollBusyRef.current) return;
      const currentPosition = latestPositionRef.current;
      if (!currentPosition) {
        setTrafficMonitorStatus("Surveillance active · attente de la première position GPS.");
        return;
      }
      trafficPollBusyRef.current = true;
      setTrafficNextCheckAt(null);
      let analysisCompleted = false;
      setTrafficAnalysisInProgress(true);
      setTrafficMonitorStatus("Surveillance active · analyse du trafic sur le parcours restant…");
      try {
        const previousProgressMeters = trafficProgressMetersRef.current;
        const minimumProgressMeters = previousProgressMeters === null
          ? 0
          : Math.max(0, previousProgressMeters - TRAFFIC_PROGRESS_BACKTRACK_METERS);
        const currentProjection = projectPointToRoute(
          [currentPosition.longitude, currentPosition.latitude],
          routeGeometry,
          routeCumulativeMeters,
          minimumProgressMeters,
        );
        if (!currentProjection || currentProjection.distanceMeters > 3000) {
          setTrafficMonitorStatus("Surveillance en pause · position GPS trop éloignée du tracé prévu.");
          return;
        }
        const currentProgressMeters = previousProgressMeters === null
          ? currentProjection.alongMeters
          : Math.max(previousProgressMeters, currentProjection.alongMeters);
        trafficProgressMetersRef.current = currentProgressMeters;
        const supabase = getSupabaseBrowserClient();
        const { data: { session } } = await supabase?.auth.getSession() ?? { data: { session: null } };
        if (!session?.user) throw new Error("Session expirée : reconnecte-toi pour poursuivre la surveillance du trafic.");
        const response = await fetch("/api/trafic/itinerary", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + session.access_token },
          cache: "no-store",
          // Une requête bloquée ne doit jamais laisser le mode conduite en
          // état « analyse » sans fin. Le serveur dispose d'un délai plus court.
          signal: AbortSignal.timeout(75000),
          body: JSON.stringify({ geometry: routeGeometry }),
        });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "Analyse TomTom indisponible.");
        if (disposed) return;
        // La réponse TomTom est reçue et valide : l'analyse est terminée.
        // Le compte à rebours ne pourra démarrer qu'après le traitement et la voix.
        analysisCompleted = true;
        const allIncidents = (Array.isArray(data.incidents) ? data.incidents : []) as TrafficIncident[];
        const nextIncidentRouteEnds = new Map<string, number>();
        const previousIncidentRouteEnds = new Map(trafficKnownRouteEndsRef.current);
        const incidents = allIncidents.filter((incident) => {
          const incidentKey = getTrafficIncidentKey(incident);
          if (!Array.isArray(incident.coordinates) || incident.coordinates.length === 0) {
            // Si TomTom ne fournit pas de géométrie, on conserve l'incident par prudence.
            nextIncidentRouteEnds.set(incidentKey, Number.POSITIVE_INFINITY);
            return true;
          }
          const routeRange = getIncidentRouteRange(
            incident.coordinates,
            routeGeometry,
            routeCumulativeMeters,
            Math.max(0, currentProgressMeters - TRAFFIC_PASSED_CLEARANCE_METERS),
          );
          // Aucun point de l'incident n'est situé sur la portion encore à parcourir :
          // il est derrière le véhicule, ou ne correspond plus à la route restante.
          if (!routeRange) return false;
          nextIncidentRouteEnds.set(incidentKey, routeRange.endMeters);
          return routeRange.endMeters >= currentProgressMeters - TRAFFIC_PASSED_CLEARANCE_METERS;
        });
        const allReportedIncidentsAlreadyPassed = allIncidents.length > 0 && incidents.length === 0;
        const aPreviouslyTrackedIncidentWasPassed = [...previousIncidentRouteEnds.values()].some(
          (endMeters) => Number.isFinite(endMeters) &&
            endMeters < currentProgressMeters - TRAFFIC_PASSED_CLEARANCE_METERS,
        );
        trafficKnownRouteEndsRef.current = nextIncidentRouteEnds;
        latestTrafficIncidentsRef.current = incidents;
        const jamIncidents = incidents.filter((incident) => incident.category === "jam");
        const longestJamDelay = jamIncidents.reduce((longest, incident) => {
          const delay = incident.delayMinutes;
          return typeof delay === "number" && Number.isFinite(delay)
            ? Math.max(longest, delay)
            : longest;
        }, 0);
        // Seuil d'alerte : au moins 3 bouchons, ou un bouchon avec 15 minutes de retard estimé.
        const trafficTooHeavy = jamIncidents.length >= TRAFFIC_REROUTE_JAM_COUNT ||
          longestJamDelay >= TRAFFIC_REROUTE_DELAY_MINUTES;
        const announceRerouteAdvice = trafficTooHeavy && !trafficRerouteAdviceActiveRef.current;
        trafficRerouteAdviceActiveRef.current = trafficTooHeavy;
        const firstCheck = !trafficBaselineRef.current;
        const previousIncidentCount = firstCheck ? 0 : trafficKnownRef.current.size;
        const incidentCountIncreased = !firstCheck && incidents.length > previousIncidentCount;
        const nextKnown = new Map<string, string>();
        const changed = incidents.filter((incident: any) => {
          const id = getTrafficIncidentKey(incident);
          const fingerprint = JSON.stringify({
            category: incident.category,
            severity: incident.severity,
            delay: incident.delayMinutes ?? null,
            length: Math.round((Number(incident.lengthMeters) || 0) / 500),
          });
          nextKnown.set(id, fingerprint);
          const previous = trafficKnownRef.current.get(id);
          if (!previous) return true;
          try {
            const before = JSON.parse(previous);
            const after = JSON.parse(fingerprint);
            return before.category !== after.category ||
              before.severity !== after.severity ||
              (before.delay !== null && after.delay !== null && Math.abs(before.delay - after.delay) >= 5) ||
              before.length !== after.length;
          } catch {
            return previous !== fingerprint;
          }
        });
        const hadIncidents = trafficHadIncidentsRef.current;
        trafficKnownRef.current = nextKnown;
        trafficBaselineRef.current = true;
        trafficHadIncidentsRef.current = incidents.length > 0;

        if (firstCheck) {
          // Le premier contrôle reste silencieux si aucun incident n'est détecté,
          // mais son résultat doit toujours remplacer le statut « analyse en cours ».
          if (incidents.length > 0) {
            setTrafficMonitorStatus("Surveillance active · " + incidents.length + " perturbation(s) détectée(s) · annonce en cours.");
            speakTrafficIncidents(incidents, true, undefined, announceRerouteAdvice);
            const first = incidents[0];
            const description = [first.road, first.from, first.to].filter(Boolean).join(" · ") || first.description || "Incident sur le parcours";
            const delay = first.delayMinutes !== null && first.delayMinutes !== undefined ? " · retard estimé : " + first.delayMinutes + " min" : "";
            await sendTrafficPush("Perturbation sur ton trajet", description + delay + " · " + (first.severity || "niveau non précisé"));
          } else {
            setTrafficMonitorStatus("Surveillance active · première analyse terminée : aucune perturbation détectée.");
          }
        } else if (incidents.length === 0 && hadIncidents) {
          if (allReportedIncidentsAlreadyPassed || aPreviouslyTrackedIncidentWasPassed) {
            // Le conducteur a dépassé le dernier incident : ne pas annoncer une fausse
            // "voie dégagée", ni envoyer une notification devenue inutile.
            setTrafficMonitorStatus("Surveillance active · les perturbations sont derrière vous ; aucune nouvelle alerte.");
          } else {
            speakTrafficText("Information trafic. Les perturbations précédemment signalées ne sont plus détectées sur le parcours restant. La voie semble dégagée.");
            await sendTrafficPush("Trafic — voie dégagée", "Les perturbations précédemment signalées ne sont plus détectées sur le parcours restant.");
          }
        } else if (incidents.length > 0 && (changed.length > 0 || incidentCountIncreased)) {
          // Les incidents inchangés restent silencieux. En cas de hausse, l'annonce
          // indique clairement que le nombre de perturbations a augmenté.
          if (changed.length > 0) {
            speakTrafficIncidents(
              firstCheck ? incidents : changed,
              firstCheck,
              incidentCountIncreased
                ? { previous: previousIncidentCount, current: incidents.length }
                : undefined,
              announceRerouteAdvice,
            );
          } else if (announceRerouteAdvice) {
            speakTrafficText("Il y a beaucoup de bouchons sur votre parcours. Un itinéraire alternatif est à envisager. Demandez à votre passager de le vérifier ou arrêtez-vous en sécurité avant de modifier la navigation.");
          } else if (incidentCountIncreased) {
            speakTrafficText("Le nombre de perturbations augmente : " + incidents.length + " maintenant, contre " + previousIncidentCount + " au dernier contrôle.");
          }
          const first = changed[0] || incidents[0];
          const description = [first.road, first.from, first.to].filter(Boolean).join(" · ") || first.description || "Incident sur le parcours";
          const delay = first.delayMinutes !== null && first.delayMinutes !== undefined ? " · retard estimé : " + first.delayMinutes + " min" : "";
          const extra = changed.length > 1 ? " · +" + (changed.length - 1) + " autre(s) changement(s)" : "";
          const increase = incidentCountIncreased
            ? "Nombre de perturbations en hausse : " + incidents.length + " contre " + previousIncidentCount + " au contrôle précédent. "
            : "";
          await sendTrafficPush(
            incidentCountIncreased ? "Plus de bouchons sur ton trajet" : "Perturbation sur ton trajet",
            increase + description + delay + " · " + (first.severity || "niveau non précisé") + extra,
          );
        } else {
          if (announceRerouteAdvice) {
            speakTrafficText("Il y a beaucoup de bouchons sur votre parcours. Un itinéraire alternatif est à envisager. Demandez à votre passager de le vérifier ou arrêtez-vous en sécurité avant de modifier la navigation.");
          }
          // Aucun changement : silence complet. Le statut visuel continue d'être actualisé.
          setTrafficMonitorStatus("Surveillance active · " + incidents.length + " perturbation(s) suivie(s) · contrôle actualisé.");
        }
      } catch (error) {
        const message = error instanceof Error && error.name === "TimeoutError"
          ? "Le serveur n’a pas terminé l’analyse dans le délai de 75 secondes."
          : error instanceof Error
            ? error.message
            : "trafic indisponible";
        setTrafficMonitorStatus("Surveillance active · erreur d’analyse : " + message);
      } finally {
        // L'analyse peut être terminée avant l'annonce vocale. On attend aussi
        // la fin de la synthèse avant de lancer les 5 minutes de repos.
        await waitForTrafficVoiceToFinish();
        trafficPollBusyRef.current = false;
        setTrafficAnalysisInProgress(false);
      }
      return analysisCompleted;
    };

    // Le compte à rebours n'est jamais utilisé pour attendre le premier contrôle.
    // Il ne démarre qu'après une réponse TomTom valide et la fin des annonces vocales.
    const scheduleNextCheck = (delayMs: number) => {
      if (disposed) return;
      const nextCheckAt = Date.now() + delayMs;
      setTrafficClock(Date.now());
      setTrafficNextCheckAt(nextCheckAt);
      scheduledCheckTimeout = window.setTimeout(() => {
        setTrafficNextCheckAt(null);
        void runTrafficCheck();
      }, delayMs);
    };

    // En cas d'échec ou d'absence de GPS, on réessaie sans lancer le compte à rebours.
    const runTrafficCheck = async () => {
      if (disposed) return;
      if (!latestPositionRef.current) {
        setTrafficMonitorStatus("Surveillance active · attente de la première position GPS.");
        scheduledCheckTimeout = window.setTimeout(runTrafficCheck, 5000);
        return;
      }
      const completed = await pollTraffic();
      if (disposed) return;
      if (completed) {
        scheduleNextCheck(TRAFFIC_POLL_INTERVAL_MS);
      } else {
        setTrafficNextCheckAt(null);
        scheduledCheckTimeout = window.setTimeout(runTrafficCheck, 15000);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState !== "visible" || disposed) {
        if (document.visibilityState === "hidden" && scheduledCheckTimeout !== undefined) {
          window.clearTimeout(scheduledCheckTimeout);
          scheduledCheckTimeout = undefined;
          setTrafficNextCheckAt(null);
          setTrafficMonitorStatus("Surveillance en pause · application en arrière-plan. Reprise au retour dans Trajet.");
        }
        return;
      }
      if (scheduledCheckTimeout !== undefined) window.clearTimeout(scheduledCheckTimeout);
      scheduledCheckTimeout = undefined;
      setTrafficNextCheckAt(null);
      setTrafficMonitorStatus("Surveillance active · reprise du contrôle après retour dans l’application…");
      void runTrafficCheck();
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);

    // Premier contrôle après 10 secondes, sans chronomètre affiché.
    setTrafficNextCheckAt(null);
    scheduledCheckTimeout = window.setTimeout(runTrafficCheck, 10000);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (scheduledCheckTimeout !== undefined) window.clearTimeout(scheduledCheckTimeout);
      trafficPollBusyRef.current = false;
    };
  }, [active, routeGeometry]);

  const currentStep = steps[stepIndex];
  const displayStepIndex = stepIndex;
  const displayStep = currentStep;
  const wantedCurrentPlace = currentStep ? normalizePlace(currentStep.place) : "";
  const currentDeliveryMarker = currentStep ? routeMarkers.find((marker) => {
    const markerPlace = normalizePlace(marker.name);
    return Boolean(markerPlace && wantedCurrentPlace && markerPlace === wantedCurrentPlace);
  }) : undefined;
  const isDepotStep = currentStep?.kind === "Retour au dépôt";
  const isDeliveryStep = currentStep?.kind === "Livraison";
  const isTimedStop = currentStep?.kind === "Chargement" || isDeliveryStep || isDepotStep;
  const timerDurationMinutes = isDeliveryStep ? 1 : currentStep?.kind === "Chargement" ? 5 : isDepotStep ? 2 : 0;
  const timerDurationLabel = timerDurationMinutes + " minute" + (timerDurationMinutes > 1 ? "s" : "");
  // Livraison et chargement : le compteur tourne jusqu'à 10 km/h inclus.
  // Au-dessus de 10 km/h, il est remis à zéro. Le dépôt exige toujours un arrêt confirmé.
  const timerSpeedAllowed = isDepotStep
    ? movementStatus === "À l’arrêt"
    : (isDeliveryStep || currentStep?.kind === "Chargement") && timerSpeedKmh !== null && timerSpeedKmh <= 10;
  // Les étapes ordinaires peuvent être validées par un passager pendant le déplacement.
  // Le retour au dépôt reste soumis à un arrêt confirmé dans la zone du dépôt.
  const canValidateCurrentStep = active &&
    (isDepotStep ? movementStatus === "À l’arrêt" && insideDeliveryZone : true);
  const currentZoneRadius = isDepotStep
    ? (currentDeliveryMarker?.geofenceRadiusMeters ?? DEPOT_ZONE_RADIUS_METERS)
    : currentStep?.kind === "Chargement"
      ? (currentDeliveryMarker?.geofenceRadiusMeters ?? LOADING_ZONE_RADIUS_METERS)
      : (currentDeliveryMarker?.geofenceRadiusMeters ?? DELIVERY_ZONE_RADIUS_METERS);
  const deliveryZone = currentDeliveryMarker && (!isDeliveryStep || currentDeliveryMarker.geofenceGeoJSON)
    ? { center: currentDeliveryMarker.coordinate, radiusMeters: currentZoneRadius, geoJSON: isDepotStep || currentStep?.kind === "Chargement" ? undefined : currentDeliveryMarker.geofenceGeoJSON }
    : null;
  useEffect(() => {
    if (!position || !currentDeliveryMarker || gpsAccuracy === null || gpsAccuracy > MAX_GPS_ACCURACY_METERS) {
      setInsideDeliveryZone(false);
      return;
    }
    if (isDeliveryStep) {
      if (!currentDeliveryMarker.geofenceGeoJSON) {
        setInsideDeliveryZone(false);
        return;
      }
      setInsideDeliveryZone(pointInGeofence(
        position.longitude,
        position.latitude,
        currentDeliveryMarker.geofenceGeoJSON,
      ));
      return;
    }
    if (!isDepotStep && currentStep?.kind !== "Chargement" && currentDeliveryMarker.geofenceGeoJSON) {
      setInsideDeliveryZone(pointInGeofence(
        position.longitude,
        position.latitude,
        currentDeliveryMarker.geofenceGeoJSON,
      ));
      return;
    }
    const distance = distanceMeters(position, {
      latitude: currentDeliveryMarker.coordinate[1],
      longitude: currentDeliveryMarker.coordinate[0],
    });
    setInsideDeliveryZone(distance <= currentZoneRadius);
  }, [position, currentDeliveryMarker, currentStep?.kind, isDepotStep, isDeliveryStep, gpsAccuracy, currentZoneRadius]);

  // Chronomètre passif : chargement dans un rayon GPS de 100 m autour de l’adresse précise,
  // livraison dans son contour cartographique. À la fin, l'étape avance automatiquement.
  // Tout mouvement, perte de précision ou sortie de zone remet le compteur à zéro.
  useEffect(() => {
    const stepId = currentStep?.id ?? null;
    if (timerStepId.current !== stepId) {
      timerStepId.current = stepId;
      if (timerSource === "gps" || timerSeconds > 0 || timerReady) {
        setTimerSource(null);
        setTimerSeconds(0);
        setTimerReady(false);
        return;
      }
    }
    const timedStop = isTimedStop;
    const gpsIsFresh = gpsFixAt !== null && Date.now() - gpsFixAt <= 20000;
    const canContinue = active && gpsIsFresh && insideDeliveryZone && timerSpeedAllowed && timedStop;
    if (!canContinue) {
      if (timerSource === "gps") {
        setTimerSource(null);
        setTimerSeconds(0);
        setTimerReady(false);
      }
      return;
    }
    if (timerSource !== "gps" && !timerReady) {
      setTimerSource("gps");
      setTimerSeconds(timerDurationMinutes * 60);
      setTimerReady(false);
    }
  }, [active, insideDeliveryZone, movementStatus, timerSpeedKmh, timerSpeedAllowed, gpsFixAt, timerSource, timerReady, timerSeconds, currentStep?.id, currentStep?.kind, timerDurationMinutes]);

  useEffect(() => {
    if (!timerReady || timerSource !== "gps" || !active || gpsFixAt === null || Date.now() - gpsFixAt > 20000 || !insideDeliveryZone || !timerSpeedAllowed || !isTimedStop) return;
    // Validation automatique après le délai, à condition que la vitesse et la zone soient toujours conformes.
    completeCurrentStep();
  }, [timerReady, timerSource, active, gpsFixAt, insideDeliveryZone, timerSpeedAllowed, isTimedStop, currentStep?.id]);

  useEffect(() => {
    if (!timerSource || timerSeconds <= 0) return;
    const timeout = window.setTimeout(() => {
      const latestFixAt = gpsFixAtRef.current;
      if (latestFixAt === null || Date.now() - latestFixAt > 20000 || !active || !insideDeliveryZone || !timerSpeedAllowed) {
        setTimerSource(null);
        setTimerSeconds(0);
        setTimerReady(false);
        return;
      }
      setTimerSeconds((seconds) => {
        if (seconds <= 1) {
          setTimerReady(true);
          return 0;
        }
        return seconds - 1;
      });
    }, 1000);
    return () => window.clearTimeout(timeout);
  }, [timerSource, timerSeconds, active, insideDeliveryZone, timerSpeedAllowed]);

  const mapsUrl =
    currentStep && position
      ? "https://www.google.com/maps/dir/?api=1&origin=" +
        encodeURIComponent(position.latitude + "," + position.longitude) +
        "&destination=" +
        encodeURIComponent(currentStep.place) +
        "&travelmode=driving"
      : "";

  function completeCurrentStep() {
    const step = steps[stepIndex];
    if (!step || !active || dayCompletionStarted.current) return;
    const isDepotReturn = step.kind === "Retour au dépôt";
    // Le retour au dépôt ne peut être confirmé que véhicule arrêté et dans la zone.
    if (isDepotReturn && (movementStatus !== "À l’arrêt" || !insideDeliveryZone)) return;
    const isFinalDepotReturn = stepIndex === steps.length - 1 &&
      isDepotReturn && insideDeliveryZone;
    const completedTime = new Date().toISOString();
    if (isFinalDepotReturn) dayCompletionStarted.current = true;
    setCompletedAt((current) => ({ ...current, [step.id]: completedTime }));
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    onStepCompleted?.(stepIndex, step, completedTime);
    setStepIndex((index) => Math.min(index + 1, steps.length));

    // La fin de journée est déclenchée dès que le GPS confirme le retour au dépôt
    // et que la dernière étape est validée, sans demander un clic supplémentaire.
    if (isFinalDepotReturn) {
      setActive(false);
      setExpanded(false);
      setSpeedKmh(null);
      setPosition(null);
      gpsFixAtRef.current = null;
      setGpsFixAt(null);
      speedSamples.current = [];
      movingFixes.current = 0;
      stoppedFixes.current = 0;
      previousSpeedFix.current = null;
      setGpsAccuracy(null);
      setInsideDeliveryZone(false);
      setLocationStatus("Journée terminée");
      setMovementStatus("À l’arrêt — journée terminée");
      setDayFinished(true);
      onPositionChange(null);
    }
  }

  useEffect(() => {
    if (
      active &&
      !dayFinished &&
      !dayCompletionStarted.current &&
      stepIndex === steps.length - 1 &&
      currentStep?.kind === "Retour au dépôt" &&
      insideDeliveryZone &&
      movementStatus === "À l’arrêt" &&
      timerReady &&
      gpsFixAt !== null &&
      Date.now() - gpsFixAt <= 20000
    ) {
      completeCurrentStep();
    }
  }, [active, dayFinished, stepIndex, steps.length, currentStep?.kind, insideDeliveryZone, movementStatus, timerReady, gpsFixAt]);

  function restartTour() {
    setInsideDeliveryZone(false);
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    setStepIndex(0);
    setCompletedAt({});
    previousSpeedFix.current = null;
    setGpsAccuracy(null);
    setDayFinished(false);
    dayCompletionStarted.current = false;
  }

  function finishDay() {
    if (steps.length === 0 || stepIndex < steps.length || !active || movementStatus !== "À l’arrêt") return;
    setActive(false);
    setExpanded(false);
    setSpeedKmh(null);
    setPosition(null);
    gpsFixAtRef.current = null;
    setGpsFixAt(null);
    speedSamples.current = [];
    movingFixes.current = 0;
    stoppedFixes.current = 0;
    previousSpeedFix.current = null;
    setGpsAccuracy(null);
    setInsideDeliveryZone(false);
    setLocationStatus("Journée terminée");
    setMovementStatus("À l’arrêt — journée terminée");
    setDayFinished(true);
    onPositionChange(null);
  }

  function stopTracking() {
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    latestPositionRef.current = null;
    setActive(false);
    setPosition(null);
    gpsFixAtRef.current = null;
    setGpsFixAt(null);
    setExpanded(false);
    setLocationStatus("Suivi GPS arrêté");
    setMovementStatus("Suivi arrêté");
    setSpeedKmh(null);
    speedSamples.current = [];
    movingFixes.current = 0;
    stoppedFixes.current = 0;
    previousSpeedFix.current = null;
    setGpsAccuracy(null);
    setInsideDeliveryZone(false);
    onPositionChange(null);
  }

  return (
    <section className={expanded ? "navigation-card navigation-fullscreen" : "navigation-card"} aria-label="Mode navigation et suivi de tournée">
      <div className="navigation-heading">
        <div>
          <span className="navigation-kicker">MODE GPS + TOURNÉE</span>
          <h3>Suivre ma tournée</h3>
        </div>
        <div className="navigation-heading-actions"><span className={active ? "gps-state gps-on" : "gps-state"}>{active ? "GPS actif" : "En pause"}</span>{active && <span className={trafficMonitorStatus.includes("analyse du trafic") || trafficMonitorStatus.includes("attente de la première position") ? "gps-state traffic-monitor-state traffic-monitor-pending" : trafficMonitorStatus.startsWith("Surveillance active") ? "gps-state traffic-monitor-state gps-on" : "gps-state traffic-monitor-state"} role="status" aria-live="polite" title={trafficMonitorStatus}>{trafficMonitorStatus.includes("analyse du trafic") ? "Trafic : analyse…" : trafficMonitorStatus.includes("attente de la première position") ? "Trafic : attente GPS" : trafficMonitorStatus.startsWith("Surveillance active") ? "Trafic : surveillance active" : trafficMonitorStatus.startsWith("Surveillance en pause") ? "Trafic : en pause" : trafficMonitorStatus.includes("erreur") || trafficMonitorStatus.includes("indisponible") ? "Trafic : erreur" : "Trafic : démarrage…"}</span>}{expanded && <button type="button" className="navigation-collapse" onClick={() => setExpanded(false)}>Réduire ↓</button>}</div>
      </div>

      <div className="navigation-actions" aria-label="Annonces vocales du trafic">
        <button type="button" className="account-secondary" onClick={toggleVoiceAnnouncements}>
          {voiceAnnouncementsEnabled ? "Couper les annonces vocales" : "Activer les annonces vocales"}
        </button>
        {active && <button
          type="button"
          className="account-secondary"
          onClick={() => speakTrafficIncidents(latestTrafficIncidentsRef.current, true)}
          disabled={!voiceAnnouncementsEnabled}
        >
          Réécouter tous les bouchons
        </button>}
      </div>


      {!active ? (
        <button type="button" className="primary-button navigation-start" onClick={() => { trafficBaselineRef.current = false; trafficHadIncidentsRef.current = false; trafficKnownRef.current.clear(); trafficKnownRouteEndsRef.current.clear(); trafficProgressMetersRef.current = null; trafficRerouteAdviceActiveRef.current = false; latestTrafficIncidentsRef.current = []; setTrafficMonitorStatus("Démarrage de la surveillance du trafic…"); speakTrafficText("Le suivi du trafic est activé. Les bouchons et les perturbations seront annoncés pendant votre trajet."); setActive(true); setExpanded(true); }} disabled={steps.length === 0}>
          <span>Démarrer le suivi GPS</span><span className="button-arrow">⌖</span>
        </button>
      ) : (
        <button type="button" className="navigation-stop" onClick={stopTracking}>Arrêter le suivi GPS</button>
      )}

      {expanded && <div className="navigation-fullscreen-map"><RouteMap geometry={routeGeometry} markers={routeMarkers} currentPosition={position} deliveryZone={deliveryZone} followCurrentPosition={false} trafficEnabled /></div>}
      {active && (
        <div className="traffic-cycle-card" role="status" aria-live="polite">
          <div className="traffic-cycle-copy">
            <strong>Surveillance automatique des bouchons</strong>
            <span>{trafficAnalysisInProgress ? "Analyse du parcours en cours…" : trafficNextCheckAt === null ? "En attente du résultat de l'analyse" : "Prochaine analyse dans"}</span>
          </div>
          <strong className={trafficAnalysisInProgress ? "traffic-cycle-time is-running" : "traffic-cycle-time"}>
            {trafficAnalysisInProgress ? "EN COURS" : trafficNextCheckAt === null ? "EN ATTENTE" : formattedTrafficCountdown}
          </strong>
        </div>
      )}
      {active && <p className="navigation-hint" role="status" aria-live="polite">{trafficMonitorStatus}</p>}

      {currentStep && (
        <div className="gps-timer-panel">
          <div className="gps-timer-heading">
            <strong>Chronomètre indicatif — étape actuelle</strong>
          </div>
          <div className="timer-countdown" aria-live="polite">
            <span>{timerSource === "gps" ? (timerReady ? "Délai écoulé (" + timerDurationLabel + ") — passage automatique à l’étape suivante" : "Compte à rebours en cours — " + (isDepotStep ? "arrêt complet confirmé" : "vitesse ≤ 10 km/h")) : insideDeliveryZone ? (isDepotStep ? "À proximité — attente de l’arrêt complet" : "À proximité — attente d’une vitesse ≤ 10 km/h") : "En attente de proximité du repère"}</span>
            <strong>{String(Math.floor(timerSeconds / 60)).padStart(2, "0")}:{String(timerSeconds % 60).padStart(2, "0")}</strong>
          </div>
          <small>{isDepotStep ? "Le compteur démarre après confirmation d’un arrêt complet dans la zone du dépôt." : "Dans la zone, le compteur démarre à 10 km/h maximum. Au-dessus de 10 km/h, il revient immédiatement à zéro et attend que le camion ralentisse ou s’arrête."} Un signal GPS imprécis ou une sortie de zone annule également le compteur.</small>
          {timerReady && <p className="timer-ready-message">Le délai de {timerDurationLabel} est écoulé : passage automatique à l’étape suivante.</p>}
          <small>Après {timerDurationLabel} {isDepotStep ? "d’arrêt complet" : "à 10 km/h maximum dans la zone"}, l’étape passe automatiquement à la suivante.</small>
        </div>
      )}
      <div className="gps-dashboard" aria-live="polite">
        <div className="gps-speed">
          <span>VITESSE GPS</span>
          <strong>{speedKmh === null ? "—" : Math.round(speedKmh)}</strong>
          <small>km/h</small>
        </div>
        <div className="gps-motion">
          <span>ÉTAT DU DÉPLACEMENT</span>
          <strong>{movementStatus}</strong>
          <small>{gpsAccuracy === null ? locationStatus : "Précision GPS : ±" + Math.round(gpsAccuracy) + " m"}</small>
        </div>
      </div>
      {position && (
        <p className="gps-coordinates">
          Position : {position.latitude.toFixed(5)}, {position.longitude.toFixed(5)}
        </p>
      )}
      {error && <p className="route-error">{error}</p>}
      {currentStep && (
        <div className={insideDeliveryZone ? "delivery-zone-status delivery-zone-active" : "delivery-zone-status"}>
          <strong>{insideDeliveryZone ? (isDepotStep ? "À proximité du dépôt" : "À proximité du repère de livraison") : (isDepotStep ? "Repère du dépôt non atteint" : "En approche de l’étape")}</strong>
          <span>{isDeliveryStep && !currentDeliveryMarker?.geofenceGeoJSON ? "Contour communal indisponible — validation automatique désactivée." : deliveryZone ? (isDepotStep ? "Repère indicatif dans un rayon de " + currentZoneRadius + " m" : currentDeliveryMarker?.geofenceGeoJSON ? "Contour géographique OpenStreetMap : " + currentStep.place : "Zone de chargement autour de " + currentStep.place + " · rayon : " + currentZoneRadius + " m") : "Repère cartographique indisponible."}</span>
          <small>Pour une livraison, seule la présence dans le contour réel de la commune déclenche le chronomètre. Si le contour manque, la validation automatique est bloquée. Pour un chargement, le rayon du repère reste utilisé. La validation manuelle reste disponible. Ne jamais manipuler l’écran en conduisant.</small>
        </div>
      )}
      {displayStep ? (
        <div className="next-step-card">
          <div className="next-step-top">
            <span>"PROCHAINE ÉTAPE"</span>
            <span>{displayStepIndex + 1} / {steps.length}</span>
          </div>
          <strong>{displayStep.kind} — {displayStep.place}</strong>
          <div className="navigation-progress"><span style={{ width: ((displayStepIndex / Math.max(1, steps.length)) * 100) + "%" }} /></div>
          <div className="navigation-actions">
            {mapsUrl ? (
              <a className="navigation-maps-link" href={mapsUrl} target="_blank" rel="noreferrer">
                Ouvrir le guidage Google Maps ↗
              </a>
            ) : (
              <span className="navigation-hint">Démarre le GPS pour lancer le guidage vers cette étape.</span>
            )}
            {isTimedStop && <p className="navigation-hint">Le passage automatique est prévu après {timerDurationLabel} {isDepotStep ? "d’arrêt complet" : "à 10 km/h maximum dans la zone"}. À l’arrêt, le conducteur peut valider lui-même. En déplacement, seul un passager doit utiliser le bouton.</p>}
            {movementStatus !== "À l’arrêt" && !isDepotStep && <p className="navigation-hint">⚠️ Véhicule en mouvement : ne manipule pas l’écran en conduisant. La validation manuelle est réservée au passager.</p>}
            <button type="button" className="complete-step" aria-label="Valider l’étape en cours" onClick={completeCurrentStep} disabled={!canValidateCurrentStep}>
              {isDepotStep && movementStatus !== "À l’arrêt" ? "Retour au dépôt : attendre l’arrêt du véhicule" : isDepotStep && !insideDeliveryZone ? "Validation disponible à proximité du dépôt" : movementStatus !== "À l’arrêt" ? "Valider l’étape (passager uniquement)" : "Valider manuellement et passer à la suivante"}
            </button>
          </div>
        </div>
      ) : steps.length > 0 ? (
        <div className="tour-finished">
          <strong>Bravo, toutes les étapes sont validées !</strong>
          <p>Une fois revenu au dépôt et stationné en sécurité, confirme la fin de journée pour afficher les félicitations.</p>
          <button type="button" onClick={finishDay} disabled={dayFinished || !active || movementStatus !== "À l’arrêt"}>
            Je suis au dépôt et stationné — terminer ma journée
          </button>
        </div>
      ) : (
        <div className="tour-finished">
          <strong>Aucune étape à afficher</strong>
          <p>Ajoute une tournée pour commencer le suivi.</p>
        </div>
      )}

      {dayFinished && (
        <div className="day-celebration" role="dialog" aria-modal="true" aria-labelledby="day-celebration-title">
          <div className="day-confetti" aria-hidden="true">
            {Array.from({ length: 36 }, (_, index) => (
              <span
                key={index}
                className="day-confetti-piece"
                style={{
                  left: `${(index * 37) % 100}%`,
                  animationDelay: `${(index % 12) * 0.12}s`,
                  transform: `rotate(${(index * 29) % 360}deg)`,
                }}
              />
            ))}
          </div>
          <div className="day-celebration-content">
            <span className="day-celebration-emoji" aria-hidden="true">🏁 🎉 🏆</span>
            <p className="day-celebration-kicker">MISSION ACCOMPLIE</p>
            <h3 id="day-celebration-title">Journée terminée !</h3>
            <p>Bravo pour cette tournée. Toutes les étapes ont été réalisées et le camion est de retour au dépôt.</p>
            <strong className="day-thanks">Merci pour cette journée de travail !</strong>
            <button type="button" onClick={restartTour}>Préparer une nouvelle tournée</button>
          </div>
        </div>
      )}

      {Object.keys(completedAt).length > 0 && (
        <div className="completed-steps">
          <h4>Étapes réalisées</h4>
          <ol>
            {steps.map((step, index) => completedAt[step.id] ? (
              <li key={step.id}>
                <span><strong>{step.kind} — {step.place}</strong><small>Étape {index + 1}</small></span>
                <time dateTime={completedAt[step.id]}>{new Intl.DateTimeFormat("fr-FR", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "2-digit" }).format(new Date(completedAt[step.id]))}</time>
              </li>
            ) : null)}
          </ol>
        </div>
      )}

      <p className="navigation-disclaimer">
        La proximité et le chronomètre sont des indications GPS approximatives. Pour une livraison, le compte à rebours dure 1 minute ; pour un chargement, 5 minutes. Dans leur zone respective, ces deux compteurs démarrent lorsque la vitesse GPS est de 10 km/h maximum et sont remis à zéro dès qu’elle dépasse 10 km/h. Le retour au dépôt conserve le rayon GPS défini et exige un arrêt complet pendant 2 minutes. Une perte de précision GPS supérieure à 25 m ou une sortie de zone remet également le compteur à zéro. Le suivi fonctionne uniquement lorsque cette page reste ouverte. La vitesse GPS et le statut de déplacement sont indicatifs.
      </p>
    </section>
  );
}
