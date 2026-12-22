"use client";

import { useEffect, useRef, useState } from "react";
import RouteMap from "@/components/RouteMap";

type TourStep = { id: string; kind: string; place: string };
type Position = { latitude: number; longitude: number };

const DELIVERY_ZONE_RADIUS_METERS = 50;
const DEPOT_ZONE_RADIUS_METERS = 500;
const MAX_GPS_ACCURACY_METERS = 25;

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
  onStepCompleted,
}: {
  steps: TourStep[];
  onPositionChange: (position: Position | null) => void;
  routeGeometry: [number, number][];
  routeMarkers: { name: string; kind: string; coordinate: [number, number] }[];
  onStepCompleted?: (stepIndex: number, step: TourStep, completedAt: string) => void;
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
  const previousSpeedFix = useRef<(Position & { accuracy: number; timestamp: number }) | null>(null);
  const [gpsAccuracy, setGpsAccuracy] = useState<number | null>(null);
  const [insideDeliveryZone, setInsideDeliveryZone] = useState(false);
  const [dayFinished, setDayFinished] = useState(false);
  const dayCompletionStarted = useRef(false);
  const [showTimerTest, setShowTimerTest] = useState(false);
  const [simulatedMovement, setSimulatedMovement] = useState<"moving" | "stopped">("moving");
  const [timerSeconds, setTimerSeconds] = useState(0);
  const [timerSource, setTimerSource] = useState<"gps" | "simulation" | null>(null);
  const [timerReady, setTimerReady] = useState(false);
  const [timerPaused, setTimerPaused] = useState(false);
  const [simulationStepIndex, setSimulationStepIndex] = useState(0);
  const [simulationCompletedCount, setSimulationCompletedCount] = useState(0);
  const [simulationMessage, setSimulationMessage] = useState("");
  const [gpsDemoActive, setGpsDemoActive] = useState(false);

  useEffect(() => {
    if (!active || gpsDemoActive) return;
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
          setMovementStatus("Vitesse indisponible — signal GPS imprécis");
          setLocationStatus("Position reçue, mais précision insuffisante pour afficher la vitesse");
        }
        setError("");
      },
      (geoError) => {
        setPosition(null);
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
        setGpsAccuracy(null);
        setMovementStatus("Position GPS indisponible");
      },
      { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 },
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [active, gpsDemoActive, onPositionChange]);

  useEffect(() => {
    if (!gpsDemoActive) return;
    const path = [
      { latitude: 49.2640, longitude: 4.0420 },
      { latitude: 49.2620, longitude: 4.0398 },
      { latitude: 49.2600, longitude: 4.0370 },
      { latitude: 49.2582, longitude: 4.0340 },
      { latitude: 49.2566, longitude: 4.0317 },
    ];
    let index = 0;
    const interval = window.setInterval(() => {
      index += 1;
      if (index < path.length) {
        const next = path[index];
        setPosition(next); onPositionChange(next); setGpsAccuracy(5); setSpeedKmh(25);
        setMovementStatus("En déplacement");
        setLocationStatus("Simulation GPS — approche de la livraison");
      } else {
        window.clearInterval(interval);
        const arrival = path[path.length - 1];
        setPosition(arrival); onPositionChange(arrival); setGpsAccuracy(5); setSpeedKmh(0);
        setMovementStatus("À l’arrêt");
        setLocationStatus("Simulation GPS — arrivé dans la zone de livraison");
      }
    }, 1800);
    return () => window.clearInterval(interval);
  }, [gpsDemoActive, onPositionChange]);

  const gpsDemoStep: TourStep = { id: "gps-demo-delivery", kind: "Livraison", place: "Place d'Erlon, 51100 Reims" };
  const currentStep = gpsDemoActive ? gpsDemoStep : steps[stepIndex];
  const displayStepIndex = gpsDemoActive ? 0 : showTimerTest ? simulationStepIndex : stepIndex;
  const displayStep = gpsDemoActive ? gpsDemoStep : showTimerTest ? steps[simulationStepIndex] : currentStep;
  const wantedCurrentPlace = currentStep ? normalizePlace(currentStep.place) : "";
  const currentDeliveryMarker = gpsDemoActive
    ? { name: "Place d'Erlon, 51100 Reims", kind: "Livraison", coordinate: [4.0317, 49.2566] as [number, number] }
    : currentStep ? routeMarkers.find((marker) => {
      const markerPlace = normalizePlace(marker.name);
      return Boolean(markerPlace && wantedCurrentPlace && markerPlace === wantedCurrentPlace);
    }) : undefined;
  const isDepotStep = currentStep?.kind === "Retour au dépôt";
  const isTimedStop = currentStep?.kind === "Chargement" || currentStep?.kind === "Livraison";
  // Les étapes ordinaires peuvent être validées par un passager pendant le déplacement.
  // Le retour au dépôt reste soumis à un arrêt confirmé dans la zone du dépôt.
  const canValidateCurrentStep = active &&
    (isDepotStep ? movementStatus === "À l’arrêt" && insideDeliveryZone : true);
  const currentZoneRadius = isDepotStep ? DEPOT_ZONE_RADIUS_METERS : DELIVERY_ZONE_RADIUS_METERS;
  const deliveryZone = currentDeliveryMarker
    ? { center: currentDeliveryMarker.coordinate, radiusMeters: currentZoneRadius }
    : null;
  useEffect(() => {
    if (!position || !currentDeliveryMarker || gpsAccuracy === null || gpsAccuracy > MAX_GPS_ACCURACY_METERS) {
      setInsideDeliveryZone(false);
      return;
    }
    const radius = currentZoneRadius;
    const distance = distanceMeters(position, {
      latitude: currentDeliveryMarker.coordinate[1],
      longitude: currentDeliveryMarker.coordinate[0],
    });
    setInsideDeliveryZone(distance <= radius);
  }, [position, currentDeliveryMarker, currentStep?.kind, gpsAccuracy, currentZoneRadius]);

  // Chronomètre passif : il démarre après confirmation GPS d’un arrêt dans un rayon
  // de 50 m du chargement ou de la livraison. À la fin, l'étape avance automatiquement.
  // Tout mouvement, perte de précision ou sortie de zone remet le compteur à zéro.
  useEffect(() => {
    const timedStop = currentStep?.kind === "Chargement" || currentStep?.kind === "Livraison";
    const canContinue = active && insideDeliveryZone && movementStatus === "À l’arrêt" && timedStop && !showTimerTest;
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
      setTimerSeconds(300);
      setTimerReady(false);
    }
  }, [active, insideDeliveryZone, movementStatus, showTimerTest, timerSource, timerReady, currentStep?.kind]);

  useEffect(() => {
    if (!showTimerTest || timerSource !== "simulation" || !timerReady || simulatedMovement !== "stopped") return;
    const testStep = steps[simulationStepIndex];
    if (!testStep) {
      setSimulationMessage("Toutes les étapes de test ont été parcourues.");
      setTimerSource(null);
      setTimerReady(false);
      return;
    }
    setSimulationCompletedCount((count) => count + 1);
    setSimulationMessage("Étape de test validée automatiquement : " + testStep.kind + " — " + testStep.place);
    setSimulationStepIndex((index) => Math.min(index + 1, steps.length));
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    setTimerPaused(false);
  }, [showTimerTest, timerSource, timerReady, simulatedMovement, simulationStepIndex, steps]);

  useEffect(() => {
    if (!timerReady || timerSource !== "gps" || !active || gpsDemoActive || !insideDeliveryZone || movementStatus !== "À l’arrêt" || showTimerTest || !isTimedStop) return;
    // Validation automatique uniquement pour un arrêt réel, confirmé par GPS.
    completeCurrentStep();
  }, [timerReady, timerSource, active, gpsDemoActive, insideDeliveryZone, movementStatus, showTimerTest, isTimedStop, currentStep?.id]);

  useEffect(() => {
    if (!timerSource || timerSeconds <= 0 || timerPaused) return;
    const timeout = window.setTimeout(() => {
      setTimerSeconds((seconds) => {
        if (seconds <= 1) {
          setTimerReady(true);
          return 0;
        }
        return seconds - 1;
      });
    }, 1000);
    return () => window.clearTimeout(timeout);
  }, [timerSource, timerSeconds, timerPaused]);

  function startSimulationStop() {
    setShowTimerTest(true);
    if (simulationCompletedCount === 0 && simulationStepIndex === 0) setSimulationStepIndex(stepIndex);
    setSimulationMessage("");
    setSimulatedMovement("stopped");
    setTimerSource("simulation");
    setTimerSeconds(300);
    setTimerReady(false);
    setTimerPaused(false);
  }

  function simulateMovement() {
    setSimulatedMovement("moving");
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    setTimerPaused(false);
  }

  function resetTimerSimulation() {
    setSimulatedMovement("moving");
    setSimulationStepIndex(stepIndex);
    setSimulationCompletedCount(0);
    setSimulationMessage("");
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    setTimerPaused(false);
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
    if (gpsDemoActive) return;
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
    setTimerPaused(false);
    onStepCompleted?.(stepIndex, step, completedTime);
    setStepIndex((index) => Math.min(index + 1, steps.length));

    // La fin de journée est déclenchée dès que le GPS confirme le retour au dépôt
    // et que la dernière étape est validée, sans demander un clic supplémentaire.
    if (isFinalDepotReturn) {
      setActive(false);
      setExpanded(false);
      setSpeedKmh(null);
      setPosition(null);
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
      movementStatus === "À l’arrêt"
    ) {
      completeCurrentStep();
    }
  }, [active, dayFinished, stepIndex, steps.length, currentStep?.kind, insideDeliveryZone, movementStatus]);

  function restartTour() {
    setInsideDeliveryZone(false);
    setTimerSource(null);
    setTimerSeconds(0);
    setTimerReady(false);
    setTimerPaused(false);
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
    setGpsDemoActive(false);
    setActive(false);
    setPosition(null);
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
        <div className="navigation-heading-actions"><span className={active ? "gps-state gps-on" : "gps-state"}>{gpsDemoActive ? "SIMULATION GPS" : active ? "GPS actif" : "En pause"}</span>{expanded && <button type="button" className="navigation-collapse" onClick={() => setExpanded(false)}>Réduire ↓</button>}</div>
      </div>

      {!active ? (
        <button type="button" className="primary-button navigation-start" onClick={() => { setActive(true); setExpanded(true); }} disabled={steps.length === 0}>
          <span>Démarrer le suivi GPS</span><span className="button-arrow">⌖</span>
        </button>
      ) : (
        <button type="button" className="navigation-stop" onClick={stopTracking}>Arrêter le suivi GPS</button>
      )}

      {expanded && <div className="navigation-fullscreen-map"><RouteMap geometry={gpsDemoActive ? [[4.0420, 49.2640], [4.0398, 49.2620], [4.0370, 49.2600], [4.0340, 49.2582], [4.0317, 49.2566]] : routeGeometry} markers={gpsDemoActive ? [{ name: "Départ simulation — Reims", kind: "Départ", coordinate: [4.0420, 49.2640] }, { name: "Place d'Erlon, 51100 Reims", kind: "Livraison", coordinate: [4.0317, 49.2566] }] : routeMarkers} currentPosition={position} deliveryZone={deliveryZone} followCurrentPosition={gpsDemoActive} /></div>}

      <div className="timer-test-panel">
        <div className="timer-test-heading">
          <strong>Simulation GPS en direct</strong>
          <button type="button" onClick={() => {
            if (gpsDemoActive) {
              setGpsDemoActive(false); setActive(false); setPosition(null); setGpsAccuracy(null); setSpeedKmh(null);
              setInsideDeliveryZone(false); setTimerSource(null); setTimerSeconds(0); setTimerReady(false);
              setLocationStatus("Simulation GPS arrêtée"); setMovementStatus("Simulation terminée");
              onPositionChange(null); setExpanded(false); return;
            }
            setShowTimerTest(false); setGpsDemoActive(true); setActive(true); setExpanded(true);
            setDayFinished(false); setInsideDeliveryZone(false); setTimerSource(null); setTimerSeconds(0); setTimerReady(false);
            setGpsAccuracy(5); setSpeedKmh(25); setMovementStatus("En déplacement");
            setLocationStatus("Simulation GPS — camion en route vers Reims");
            const start = { latitude: 49.2640, longitude: 4.0420 }; setPosition(start); onPositionChange(start);
          }}>{gpsDemoActive ? "Arrêter la simulation GPS" : "Lancer le camion vers Reims"}</button>
        </div>
        <div className="timer-test-content">
          <p>Essai isolé : le camion virtuel rejoint la zone de livraison de la Place d'Erlon. Aucune étape réelle, aucun historique et aucune tournée ne sont modifiés.</p>
          <div className="timer-test-status"><span>Destination</span><strong>Place d'Erlon, 51100 Reims</strong></div>
          <div className="timer-test-status"><span>Zone GPS</span><strong>Rayon de 50 mètres</strong></div>
          <div className="timer-test-status"><span>État du test</span><strong>{gpsDemoActive ? (insideDeliveryZone ? "Dans la zone — " + movementStatus : movementStatus) : "En attente du lancement"}</strong></div>
          {gpsDemoActive && <p className="navigation-hint">À l’arrivée, le camion s’arrête et le compte à rebours de 5 minutes démarre. Le mode test ne valide pas la tournée réelle.</p>}
        </div>
      </div>
      <div className="timer-test-panel">
        <div className="timer-test-heading">
          <strong>Test du chronomètre (simulation)</strong>
          <button type="button" onClick={() => { setShowTimerTest((value) => !value); resetTimerSimulation(); }}>
            {showTimerTest ? "Masquer le test" : "Ouvrir le test"}
          </button>
        </div>
        {showTimerTest && (
          <div className="timer-test-content">
            <p>Simulation indépendante du GPS réel : le test valide automatiquement une étape de démonstration après 5 minutes, puis affiche la suivante, sans modifier la vraie tournée ni son historique.</p>
            <div className="timer-test-status">
              <span>Étape de test</span>
              <strong>{steps[simulationStepIndex] ? `${steps[simulationStepIndex].kind} — ${steps[simulationStepIndex].place}` : "Toutes les étapes de test sont terminées"}</strong>
            </div>
            <div className="timer-test-status">
              <span>Étapes validées en test</span>
              <strong>{simulationCompletedCount}</strong>
            </div>
            <div className="timer-test-status">
              <span>Camion simulé</span>
              <strong>{simulatedMovement === "moving" ? "En déplacement" : "À l'arrêt"}</strong>
            </div>
            <div className="timer-countdown" aria-live="polite">
              <span>{timerReady ? "5 minutes écoulées" : timerPaused ? "Simulation en pause" : timerSource === "simulation" ? "Compte à rebours en cours" : "En attente d'un arrêt simulé"}</span>
              <strong>{String(Math.floor(timerSeconds / 60)).padStart(2, "0")}:{String(timerSeconds % 60).padStart(2, "0")}</strong>
            </div>
            <div className="timer-test-actions">
              <button type="button" onClick={simulateMovement}>Simuler le redémarrage (annuler)</button>
              <button type="button" onClick={startSimulationStop}>Simuler un arrêt (5 min)</button>
              {timerSource === "simulation" && !timerPaused && !timerReady && <button type="button" onClick={() => setTimerPaused(true)}>Mettre en pause</button>}
              {timerSource === "simulation" && timerPaused && <button type="button" onClick={() => setTimerPaused(false)}>Reprendre</button>}
              <button type="button" onClick={() => setTimerSeconds((seconds) => { const next = Math.max(0, seconds - 60); if (next === 0 && timerSource === "simulation") setTimerReady(true); return next; })} disabled={timerSource !== "simulation" || timerReady}>Avancer de 1 minute</button>
              <button type="button" onClick={resetTimerSimulation}>Réinitialiser</button>
            </div>
            {simulationMessage && <p className="timer-ready-message">{simulationMessage}</p>}
          </div>
        )}
      </div>
      {!showTimerTest && currentStep && (
        <div className="timer-test-panel gps-timer-panel">
          <div className="timer-test-heading">
            <strong>Chronomètre indicatif — étape actuelle</strong>
          </div>
          <div className="timer-countdown" aria-live="polite">
            <span>{timerSource === "gps" ? (timerReady ? (gpsDemoActive ? "Simulation : 5 minutes écoulées" : "5 minutes écoulées — passage automatique à l’étape suivante") : "Compte à rebours passif en cours — arrêt confirmé") : insideDeliveryZone ? "À proximité du repère — attente de l’arrêt confirmé" : "En attente de proximité du repère"}</span>
            <strong>{String(Math.floor(timerSeconds / 60)).padStart(2, "0")}:{String(timerSeconds % 60).padStart(2, "0")}</strong>
          </div>
          <small>Le compteur démarre automatiquement après confirmation de l’arrêt dans un rayon de 50 m du lieu. Tout mouvement, signal GPS imprécis ou sortie de zone l’annule et le remet à zéro.</small>
          {timerReady && <p className="timer-ready-message">{gpsDemoActive ? "Test terminé : les 5 minutes d’arrêt dans la zone ont été simulées. La tournée réelle reste intacte." : "Les 5 minutes sont écoulées : passage automatique à l’étape suivante."}</p>}
          <small>{gpsDemoActive ? "En mode simulation, aucune étape réelle n’est validée." : "Après 5 minutes d’arrêt confirmé dans la zone, l’étape passe automatiquement à la suivante."}</small>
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
          <span>{deliveryZone ? (isDepotStep ? "Repère indicatif dans un rayon de 500 m" : "Repère indicatif dans un rayon de 50 m autour de " + currentStep.place) : "Repère cartographique indisponible."}</span>
          <small>La position GPS vérifie la proximité du site. Pour un chargement ou une livraison, le chronomètre démarre après confirmation d’un arrêt dans un rayon de 50 m et valide automatiquement l’étape après 5 minutes. La validation manuelle reste disponible. Vérifier le lieu exact et ne jamais manipuler l’écran en conduisant.</small>
        </div>
      )}
      {displayStep ? (
        <div className="next-step-card">
          <div className="next-step-top">
            <span>{gpsDemoActive ? "ÉTAPE SIMULÉE" : "PROCHAINE ÉTAPE"}</span>
            <span>{displayStepIndex + 1} / {gpsDemoActive ? 1 : steps.length}</span>
          </div>
          <strong>{displayStep.kind} — {displayStep.place}</strong>
          <div className="navigation-progress"><span style={{ width: ((displayStepIndex / Math.max(1, gpsDemoActive ? 1 : steps.length)) * 100) + "%" }} /></div>
          <div className="navigation-actions">
            {showTimerTest || gpsDemoActive ? (
              <span className="navigation-hint">Simulation affichée — la vraie tournée reste inchangée.</span>
            ) : mapsUrl ? (
              <a className="navigation-maps-link" href={mapsUrl} target="_blank" rel="noreferrer">
                Ouvrir le guidage Google Maps ↗
              </a>
            ) : (
              <span className="navigation-hint">Démarre le GPS pour lancer le guidage vers cette étape.</span>
            )}
            {showTimerTest || gpsDemoActive ? null : (
              <>
                {isTimedStop && <p className="navigation-hint">Le passage automatique est prévu après 5 minutes d’arrêt confirmé. À l’arrêt, le conducteur peut valider lui-même. En déplacement, seul un passager doit utiliser le bouton.</p>}
                {movementStatus !== "À l’arrêt" && !isDepotStep && <p className="navigation-hint">⚠️ Véhicule en mouvement : ne manipule pas l’écran en conduisant. La validation manuelle est réservée au passager.</p>}
                <button type="button" className="complete-step" aria-label="Valider l’étape en cours" onClick={completeCurrentStep} disabled={!canValidateCurrentStep}>
                  {isDepotStep && movementStatus !== "À l’arrêt" ? "Retour au dépôt : attendre l’arrêt du véhicule" : isDepotStep && !insideDeliveryZone ? "Validation disponible à proximité du dépôt" : movementStatus !== "À l’arrêt" ? "Valider l’étape (passager uniquement)" : "Valider manuellement et passer à la suivante"}
                </button>
              </>
            )}
          </div>
        </div>
      ) : showTimerTest ? (
        <div className="tour-finished"><strong>Toutes les étapes de test sont validées !</strong><p>La tournée réelle n’a pas été modifiée.</p></div>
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
        La proximité et le chronomètre sont des indications GPS approximatives. Pour un chargement ou une livraison, le compte à rebours démarre après confirmation GPS d’un arrêt dans un rayon de 50 m. Le retour au dépôt conserve un rayon de 500 m. Après 5 minutes, l’étape avance automatiquement si l’arrêt et la position restent confirmés. Tout mouvement, perte de précision GPS supérieure à 25 m ou sortie de zone remet le compteur à zéro. Le suivi fonctionne uniquement lorsque cette page reste ouverte. La vitesse GPS et le statut de déplacement sont indicatifs.
      </p>
    </section>
  );
}
