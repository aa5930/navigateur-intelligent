"use client";

import { useEffect, useState } from "react";

type TourStep = { id: string; kind: string; place: string };
type Position = { latitude: number; longitude: number };

export default function NavigationMode({
  steps,
  onPositionChange,
}: {
  steps: TourStep[];
  onPositionChange: (position: Position | null) => void;
}) {
  const [active, setActive] = useState(false);
  const [position, setPosition] = useState<Position | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const [error, setError] = useState("");
  const [locationStatus, setLocationStatus] = useState("GPS non démarré");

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
      { enableHighAccuracy: true, maximumAge: 10000, timeout: 20000 },
    );

    return () => navigator.geolocation.clearWatch(watchId);
  }, [active, onPositionChange]);

  const currentStep = steps[stepIndex];
  const mapsUrl =
    currentStep && position
      ? "https://www.google.com/maps/dir/?api=1&origin=" +
        encodeURIComponent(position.latitude + "," + position.longitude) +
        "&destination=" +
        encodeURIComponent(currentStep.place) +
        "&travelmode=driving"
      : "";

  function stopTracking() {
    setActive(false);
    setLocationStatus("Suivi GPS arrêté");
    onPositionChange(null);
  }

  return (
    <section className="navigation-card" aria-label="Mode navigation et suivi de tournée">
      <div className="navigation-heading">
        <div>
          <span className="navigation-kicker">MODE GPS + TOURNÉE</span>
          <h3>Suivre ma tournée</h3>
        </div>
        <span className={active ? "gps-state gps-on" : "gps-state"}>{active ? "GPS actif" : "En pause"}</span>
      </div>

      {!active ? (
        <button type="button" className="primary-button navigation-start" onClick={() => setActive(true)} disabled={steps.length === 0}>
          <span>Démarrer le suivi GPS</span><span className="button-arrow">⌖</span>
        </button>
      ) : (
        <button type="button" className="navigation-stop" onClick={stopTracking}>Arrêter le suivi GPS</button>
      )}

      <p className="gps-status">{locationStatus}</p>
      {position && (
        <p className="gps-coordinates">
          Position : {position.latitude.toFixed(5)}, {position.longitude.toFixed(5)}
        </p>
      )}
      {error && <p className="route-error">{error}</p>}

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
            <button type="button" className="complete-step" onClick={() => setStepIndex((index) => Math.min(index + 1, steps.length))}>
              Valider cette étape
            </button>
          </div>
        </div>
      ) : (
        <div className="tour-finished">
          <strong> Tournée terminée !</strong>
          <p>Toutes les étapes ont été validées.</p>
          <button type="button" onClick={() => setStepIndex(0)}>Recommencer la tournée</button>
        </div>
      )}

      <p className="navigation-disclaimer">
        Le GPS suit ta position lorsque cette page reste ouverte. Le guidage vocal et les changements d’itinéraire sont assurés par Google Maps. La validation des étapes reste manuelle.
      </p>
    </section>
  );
}
