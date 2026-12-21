"use client";

import { useEffect, useRef, useState } from "react";
import RouteMap from "@/components/RouteMap";

type TourStep = { id: string; kind: string; place: string };
type Position = { latitude: number; longitude: number };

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

export default function NavigationMode({
  steps,
  onPositionChange,
  routeGeometry,
  routeMarkers,
}: {
  steps: TourStep[];
  onPositionChange: (position: Position | null) => void;
  routeGeometry: [number, number][];
  routeMarkers: { name: string; kind: string; coordinate: [number, number] }[];
}) {
  const [active, setActive] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const [speedKmh, setSpeedKmh] = useState<number | null>(null);
  const [movementStatus, setMovementStatus] = useState("À l’arrêt ou en attente du GPS");
  const [stepIndex, setStepIndex] = useState(0);
  const [completedAt, setCompletedAt] = useState<Record<string, string>>({});
  const [error, setError] = useState("");
  const [locationStatus, setLocationStatus] = useState("GPS non démarré");
  const previousFix = useRef<{ position: Position; timestamp: number } | null>(null);
  const movingFixes = useRef(0);
  const arrivalCheck = useRef<{ stepId: string; startedAt: number; anchor: Position; lastAt: number } | null>(null);
  const [arrivalMessage, setArrivalMessage] = useState("");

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
        onPositionChange(next);

        const gpsSpeed = result.coords.speed;
        let measuredSpeed = typeof gpsSpeed === "number" && Number.isFinite(gpsSpeed)
          ? gpsSpeed * 3.6
          : null;

        if (measuredSpeed === null && previousFix.current) {
          const elapsed = (result.timestamp - previousFix.current.timestamp) / 1000;
          if (elapsed > 0.5 && elapsed < 30) {
            measuredSpeed = (distanceMeters(previousFix.current.position, next) / elapsed) * 3.6;
          }
        }
        const previousPosition = previousFix.current?.position ?? null;
        const previousTimestamp = previousFix.current?.timestamp ?? null;
        previousFix.current = { position: next, timestamp: result.timestamp };

        const step = steps[stepIndex];
        const normalizePlace = (value: string) => value.normalize("NFD").replace(/[\\u0300-\\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
        const matchingMarker = step ? routeMarkers.find((marker) => normalizePlace(marker.name) === normalizePlace(step.place)) : undefined;
        const accuracy = result.coords.accuracy;
        const insideStop = Boolean(matchingMarker && accuracy <= 30 && distanceMeters(next, { latitude: matchingMarker.coordinate[1], longitude: matchingMarker.coordinate[0] }) <= 100);
        const elapsedSinceFix = previousTimestamp === null ? Infinity : result.timestamp - previousTimestamp;
        const stableSpeed = measuredSpeed !== null ? measuredSpeed <= 3.5 : Boolean(previousPosition && elapsedSinceFix > 0 && elapsedSinceFix <= 90000 && distanceMeters(previousPosition, next) <= 12);
        if (step && insideStop && stableSpeed) {
          const currentArrival = arrivalCheck.current;
          if (!currentArrival || currentArrival.stepId !== step.id || result.timestamp - currentArrival.lastAt > 90000 || distanceMeters(currentArrival.anchor, next) > 35) {
            arrivalCheck.current = { stepId: step.id, startedAt: result.timestamp, anchor: next, lastAt: result.timestamp };
            setArrivalMessage("Lieu détecté. Vérification du stationnement pendant 5 minutes…");
          } else {
            currentArrival.lastAt = result.timestamp;
            if (result.timestamp - currentArrival.startedAt >= 5 * 60 * 1000) {
              setCompletedAt((current) => ({ ...current, [step.id]: new Date(result.timestamp).toISOString() }));
              setStepIndex((index) => Math.min(index + 1, steps.length));
              setArrivalMessage("Étape validée automatiquement après 5 minutes sur place.");
              arrivalCheck.current = null;
            }
          }
        } else {
          arrivalCheck.current = null;
          if (step && insideStop) setArrivalMessage("Lieu détecté, mais le stationnement n’est pas encore confirmé.");
          else setArrivalMessage("");
        }

        if (measuredSpeed !== null && result.coords.accuracy <= 50) {
          const safeSpeed = Math.max(0, Math.min(250, measuredSpeed));
          setSpeedKmh(safeSpeed);
          if (safeSpeed >= 8) movingFixes.current += 1;
          else movingFixes.current = 0;
          setMovementStatus(movingFixes.current >= 2 ? "En déplacement" : safeSpeed >= 3 ? "Mouvement détecté" : "À l’arrêt");
        } else {
          setSpeedKmh(null);
          movingFixes.current = 0;
          setMovementStatus("Déplacement non déterminé — signal GPS imprécis");
        }

        setLocationStatus("Position GPS actualisée");
        setError("");
      },
      (geoError) => {
        const message =
          geoError.code === 1
            ? "Autorise la localisation pour utiliser le suivi GPS."
            : geoError.code === 2
              ? "Position GPS indisponible. Vérifie le signal et les réglages de localisation."
              : "La recherche GPS a expiré. Réessaie dans un endroit dégagé.";
        setError(message);
        setLocationStatus("GPS indisponible");
      },
      { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 },
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [active, onPositionChange, routeMarkers, stepIndex, steps]);

  const currentStep = steps[stepIndex];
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
    if (!step) return;
    setCompletedAt((current) => ({ ...current, [step.id]: new Date().toISOString() }));
    setStepIndex((index) => Math.min(index + 1, steps.length));
  }

  function restartTour() {
    setStepIndex(0);
    setCompletedAt({});
  }

  function stopTracking() {
    setActive(false);
    setExpanded(false);
    setLocationStatus("Suivi GPS arrêté");
    setMovementStatus("Suivi arrêté");
    setSpeedKmh(null);
    previousFix.current = null;
    movingFixes.current = 0;
    arrivalCheck.current = null;
    setArrivalMessage("");
    onPositionChange(null);
  }

  return (
    <section className={expanded ? "navigation-card navigation-fullscreen" : "navigation-card"} aria-label="Mode navigation et suivi de tournée">
      <div className="navigation-heading">
        <div>
          <span className="navigation-kicker">MODE GPS + TOURNÉE</span>
          <h3>Suivre ma tournée</h3>
        </div>
        <div className="navigation-heading-actions"><span className={active ? "gps-state gps-on" : "gps-state"}>{active ? "GPS actif" : "En pause"}</span>{expanded && <button type="button" className="navigation-collapse" onClick={() => setExpanded(false)}>Réduire ↓</button>}</div>
      </div>

      {!active ? (
        <button type="button" className="primary-button navigation-start" onClick={() => { setActive(true); setExpanded(true); }} disabled={steps.length === 0}>
          <span>Démarrer le suivi GPS</span><span className="button-arrow">⌖</span>
        </button>
      ) : (
        <button type="button" className="navigation-stop" onClick={stopTracking}>Arrêter le suivi GPS</button>
      )}

      {expanded && <div className="navigation-fullscreen-map"><RouteMap geometry={routeGeometry} markers={routeMarkers} currentPosition={position} /></div>}\n\n      <div className="gps-dashboard" aria-live="polite">
        <div className="gps-speed">
          <span>VITESSE GPS</span>
          <strong>{speedKmh === null ? "—" : Math.round(speedKmh)}</strong>
          <small>km/h</small>
        </div>
        <div className="gps-motion">
          <span>ÉTAT DU DÉPLACEMENT</span>
          <strong>{movementStatus}</strong>
          <small>{locationStatus}</small>
        </div>
      </div>
      {position && (
        <p className="gps-coordinates">
          Position : {position.latitude.toFixed(5)}, {position.longitude.toFixed(5)}
        </p>
      )}
      {error && <p className="route-error">{error}</p>}
      {arrivalMessage && <p className="navigation-hint" aria-live="polite">{arrivalMessage}</p>}

      {currentStep ? (
        <div className="next-step-card">
          <div className="next-step-top">
            <span>PROCHAINE ÉTAPE</span>
            <span>{stepIndex + 1} / {steps.length}</span>
          </div>
          <strong>{currentStep.kind} — {currentStep.place}</strong>
          <div className="navigation-progress"><span style={{ width: ((stepIndex / steps.length) * 100) + "%" }} /></div>
          <div className="navigation-actions">
            {mapsUrl ? (
              <a className="navigation-maps-link" href={mapsUrl} target="_blank" rel="noreferrer">
                Ouvrir le guidage Google Maps ↗
              </a>
            ) : (
              <span className="navigation-hint">Démarre le GPS pour lancer le guidage vers cette étape.</span>
            )}
            <button
              type="button"
              className="complete-step"
              aria-label={`Valider l’étape ${stepIndex + 1} : ${currentStep.kind} ${currentStep.place}`}
              onClick={completeCurrentStep}
            >
              Valider cette étape et passer à la suivante
            </button>
          </div>
        </div>
      ) : (
        <div className="tour-finished">
          <strong>Tournée terminée !</strong>
          <p>Toutes les étapes ont été validées.</p>
          <button type="button" onClick={restartTour}>Recommencer la tournée</button>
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
        La validation automatique nécessite une position GPS précise, un lieu correspondant exactement à l’étape et 5 minutes de stabilité dans un rayon de 100 m. Elle peut échouer si le GPS est imprécis ; vérifie les étapes depuis un endroit sûr. Le suivi fonctionne uniquement lorsque cette page reste ouverte. La vitesse GPS et le statut de déplacement du téléphone sont indicatifs.
      </p>
    </section>
  );
}
