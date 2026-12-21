"use client";

import { useEffect, useRef, useState } from "react";
import RouteMap from "@/components/RouteMap";

type TourStep = { id: string; kind: string; place: string };
type Position = { latitude: number; longitude: number };

function normalizePlace(value: string) {
  return value.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]/g, "");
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
  const speedSamples = useRef<number[]>([]);
  const movingFixes = useRef(0);
  const stoppedFixes = useRef(0);
  const [distanceKm, setDistanceKm] = useState(0);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const distanceTotalMeters = useRef(0);
  const distanceAnchor = useRef<(Position & { accuracy: number; timestamp: number }) | null>(null);
  const [insideDeliveryZone, setInsideDeliveryZone] = useState(false);
  const [timerStartedAt, setTimerStartedAt] = useState<number | null>(null);
  const timerStartedAtRef = useRef<number | null>(null);
  const [timerNow, setTimerNow] = useState(Date.now());
  const [arrivalMessage, setArrivalMessage] = useState("");
  const [dayFinished, setDayFinished] = useState(false);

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

        // Le compteur de distance n'accepte que des relevés GPS récents et suffisamment précis.
        const accuracy = result.coords.accuracy;
        setGpsAccuracy(Number.isFinite(accuracy) && accuracy >= 0 ? accuracy : null);
        const gpsSpeed = result.coords.speed;
        const measuredSpeed = typeof gpsSpeed === "number" && Number.isFinite(gpsSpeed) && gpsSpeed >= 0
          ? gpsSpeed * 3.6
          : null;

        const step = steps[stepIndex];
        const wantedPlace = step ? normalizePlace(step.place) : "";
        const matchingMarker = step ? routeMarkers.find((marker) => {
          const markerPlace = normalizePlace(marker.name);
          return Boolean(markerPlace && wantedPlace && (markerPlace === wantedPlace || markerPlace.includes(wantedPlace) || wantedPlace.includes(markerPlace)));
        }) : undefined;
        const insideZone = Boolean(
          matchingMarker &&
          accuracy <= 100 &&
          distanceMeters(next, { latitude: matchingMarker.coordinate[1], longitude: matchingMarker.coordinate[0] }) <= (step?.kind === "Retour au dépôt" ? 500 : 10000)
        );
        setInsideDeliveryZone(insideZone);
        if (!insideZone && timerStartedAtRef.current !== null) {
          timerStartedAtRef.current = null;
          setTimerStartedAt(null);
          setArrivalMessage("Compte à rebours interrompu : le camion est sorti de la zone de livraison.");
        }
        if (timerStartedAtRef.current !== null && measuredSpeed !== null && measuredSpeed > 3.5) {
          timerStartedAtRef.current = null;
          setTimerStartedAt(null);
          setArrivalMessage("Compte à rebours interrompu : un déplacement a été détecté.");
        }

        if (measuredSpeed !== null && Number.isFinite(accuracy) && accuracy <= 25) {
          const sample = Math.max(0, Math.min(250, measuredSpeed));
          speedSamples.current = [...speedSamples.current, sample].slice(-5);
          const sortedSamples = [...speedSamples.current].sort((a, b) => a - b);
          const filteredSpeed = sortedSamples[Math.floor(sortedSamples.length / 2)];
          // La vitesse est confirmée sur plusieurs relevés avant d'autoriser le cumul kilométrique.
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

          const currentFix = {
            ...next,
            accuracy,
            timestamp: Number.isFinite(result.timestamp) ? result.timestamp : Date.now(),
          };
          if (accuracy > 20) {
            // La vitesse peut rester visible, mais un point trop imprécis ne sert pas au cumul.
            distanceAnchor.current = null;
          } else if (filteredSpeed < 5 || movingFixes.current < 3) {
            // À l'arrêt, en mouvement incertain ou pendant la confirmation : on recale
            // la référence pour que la dérive GPS ne s'ajoute jamais au kilométrage.
            distanceAnchor.current = currentFix;
          } else {
            const anchor = distanceAnchor.current;
            if (anchor) {
              const elapsedSeconds = (currentFix.timestamp - anchor.timestamp) / 1000;
              const travelledMeters = distanceMeters(anchor, currentFix);
              const minimumMovement = Math.min(12, Math.max(5, (accuracy + anchor.accuracy) * 0.25));
              const impliedSpeed = elapsedSeconds > 0 ? travelledMeters / elapsedSeconds : Infinity;
              if (
                elapsedSeconds >= 1 &&
                elapsedSeconds <= 30 &&
                travelledMeters >= minimumMovement &&
                impliedSpeed <= 45
              ) {
                distanceTotalMeters.current += travelledMeters;
                setDistanceKm(distanceTotalMeters.current / 1000);
                distanceAnchor.current = currentFix;
              } else if (elapsedSeconds <= 0 || elapsedSeconds > 30 || impliedSpeed > 45) {
                // Après une coupure ou un saut GPS, on repart d'une nouvelle référence
                // sans ajouter le déplacement douteux.
                distanceAnchor.current = currentFix;
              }
            } else {
              distanceAnchor.current = currentFix;
            }
          }

          const displaySpeed = filteredSpeed <= 2.5 ? 0 : filteredSpeed;
          setSpeedKmh(displaySpeed);
          if (movingFixes.current >= 2) setMovementStatus("En déplacement");
          else if (stoppedFixes.current >= 3) setMovementStatus("À l’arrêt");
          else if (filteredSpeed > 2.5) setMovementStatus("Mouvement possible — confirmation GPS");
          setLocationStatus("GPS actualisé · précision ±" + Math.round(accuracy) + " m");
        } else {
          speedSamples.current = [];
          movingFixes.current = 0;
          stoppedFixes.current = 0;
          distanceAnchor.current = null;
          setSpeedKmh(null);
          setMovementStatus("Vitesse GPS indisponible ou signal imprécis");
          setLocationStatus("Position reçue, mais précision insuffisante pour le kilométrage");
        }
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
        speedSamples.current = [];
        movingFixes.current = 0;
        stoppedFixes.current = 0;
        distanceAnchor.current = null;
        setSpeedKmh(null);
        setGpsAccuracy(null);
        setMovementStatus("Position GPS indisponible");
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [active, onPositionChange, routeMarkers, stepIndex, steps]);

  const currentStep = steps[stepIndex];
  const wantedCurrentPlace = currentStep ? normalizePlace(currentStep.place) : "";
  const currentDeliveryMarker = currentStep ? routeMarkers.find((marker) => {
    const markerPlace = normalizePlace(marker.name);
    return Boolean(markerPlace && wantedCurrentPlace && (markerPlace === wantedCurrentPlace || markerPlace.includes(wantedCurrentPlace) || wantedCurrentPlace.includes(markerPlace)));
  }) : undefined;
  const isDepotStep = currentStep?.kind === "Retour au dépôt";
  const deliveryZone = currentDeliveryMarker
    ? { center: currentDeliveryMarker.coordinate, radiusMeters: isDepotStep ? 500 : 10000 }
    : null;
  const remainingSeconds = timerStartedAt === null
    ? 300
    : Math.max(0, 300 - Math.floor((timerNow - timerStartedAt) / 1000));
  useEffect(() => {
    if (timerStartedAt === null) return;
    const interval = window.setInterval(() => {
      const now = Date.now();
      setTimerNow(now);
      if (now - timerStartedAt >= 5 * 60 * 1000) {
        const step = steps[stepIndex];
        if (step) {
          setCompletedAt((current) => ({ ...current, [step.id]: new Date(now).toISOString() }));
          setStepIndex((index) => Math.min(index + 1, steps.length));
          setArrivalMessage("Étape validée après les 5 minutes de confirmation.");
        }
        timerStartedAtRef.current = null;
        setTimerStartedAt(null);
      }
    }, 1000);
    return () => window.clearInterval(interval);
  }, [timerStartedAt, steps, stepIndex]);

  function startDeliveryTimer() {
    if (!insideDeliveryZone || movementStatus !== "À l’arrêt" || timerStartedAt !== null) return;
    const now = Date.now();
    timerStartedAtRef.current = now;
    setTimerNow(now);
    setTimerStartedAt(now);
    setArrivalMessage("Compte à rebours démarré. Le camion doit rester stationné en sécurité.");
  }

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
    timerStartedAtRef.current = null;
    setTimerStartedAt(null);
    setCompletedAt((current) => ({ ...current, [step.id]: new Date().toISOString() }));
    setStepIndex((index) => Math.min(index + 1, steps.length));
  }

  function restartTour() {
    timerStartedAtRef.current = null;
    setTimerStartedAt(null);
    setInsideDeliveryZone(false);
    setStepIndex(0);
    setCompletedAt({});
    distanceTotalMeters.current = 0;
    distanceAnchor.current = null;
    setDistanceKm(0);
    setGpsAccuracy(null);
    setDayFinished(false);
  }

  function finishDay() {
    if (steps.length === 0 || stepIndex < steps.length) return;
    timerStartedAtRef.current = null;
    setTimerStartedAt(null);
    setActive(false);
    setExpanded(false);
    setSpeedKmh(null);
    setLocationStatus("Journée terminée");
    setMovementStatus("À l’arrêt — journée terminée");
    setDayFinished(true);
    onPositionChange(null);
  }

  function stopTracking() {
    setActive(false);
    setExpanded(false);
    setLocationStatus("Suivi GPS arrêté");
    setMovementStatus("Suivi arrêté");
    setSpeedKmh(null);
    speedSamples.current = [];
    movingFixes.current = 0;
    stoppedFixes.current = 0;
    distanceAnchor.current = null;
    setGpsAccuracy(null);
    timerStartedAtRef.current = null;
    setTimerStartedAt(null);
    setInsideDeliveryZone(false);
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

      {expanded && <div className="navigation-fullscreen-map"><RouteMap geometry={routeGeometry} markers={routeMarkers} currentPosition={position} deliveryZone={deliveryZone} /></div>}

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
        <div className="gps-distance">
          <span>KILOMÉTRAGE GPS DE LA TOURNÉE</span>
          <strong>{distanceKm.toFixed(2)} km</strong>
          <small>Cumul estimatif · les points imprécis et les sauts GPS sont ignorés</small>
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
          <strong>{insideDeliveryZone ? (isDepotStep ? "Zone du dépôt détectée" : "Zone de livraison détectée") : (isDepotStep ? "En approche du dépôt" : "En approche de la livraison")}</strong>
          <span>{deliveryZone ? (isDepotStep ? "Rayon de 500 m autour du dépôt" : "Rayon de 10 km autour de " + currentStep.place) : "Repère cartographique indisponible."}</span>
          {timerStartedAt !== null ? (
            <div className="delivery-countdown" aria-live="polite">
              <strong>{String(Math.floor(remainingSeconds / 60)).padStart(2, "0")}:{String(remainingSeconds % 60).padStart(2, "0")}</strong>
              <span>Temps restant avant validation</span>
              <div className="delivery-countdown-track"><span style={{ width: ((300 - remainingSeconds) / 300 * 100) + "%" }} /></div>
            </div>
          ) : (
            <button type="button" className="delivery-timer-button" onClick={startDeliveryTimer} disabled={!insideDeliveryZone || movementStatus !== "À l’arrêt"}>
              {insideDeliveryZone ? (movementStatus === "À l’arrêt" ? (isDepotStep ? "Démarrer les 5 minutes au dépôt (stationné)" : "Démarrer les 5 minutes (camion stationné)") : "En attente de l’arrêt du camion") : (isDepotStep ? "En attente de l’arrivée au dépôt" : "En attente de l’entrée dans la zone")}
            </button>
          )}
          <small>{isDepotStep ? "Zone GPS indicative de 500 m autour de l’adresse du dépôt. Le chronomètre doit être lancé manuellement uniquement une fois le camion stationné en sécurité." : "Zone approximative : le centre de la ville est utilisé, pas l’adresse exacte du site de livraison. Confirmation à démarrer uniquement une fois stationné en sécurité."}</small>
        </div>
      )}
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
      ) : steps.length > 0 ? (
        <div className="tour-finished">
          <strong>Bravo, toutes les étapes sont validées !</strong>
          <p>Une fois revenu au dépôt et stationné en sécurité, confirme la fin de journée pour afficher les félicitations.</p>
          <button type="button" onClick={finishDay} disabled={dayFinished}>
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
        La zone de livraison est estimée à 10 km autour du repère cartographique de la ville. Le chronomètre de 5 minutes doit être lancé uniquement lorsque le camion est stationné en sécurité ; il s’interrompt si le GPS détecte une sortie de zone ou un déplacement. Le suivi fonctionne uniquement lorsque cette page reste ouverte. La vitesse GPS et le statut de déplacement sont indicatifs.
      </p>
    </section>
  );
}
