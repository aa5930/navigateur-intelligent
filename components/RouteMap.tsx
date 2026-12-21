"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";

type Position = { latitude: number; longitude: number };
type Props = {
  geometry: [number, number][];
  markers: { name: string; kind: string; coordinate: [number, number] }[];
  currentPosition?: Position | null;
  deliveryZone?: { center: [number, number]; radiusMeters: number } | null;
  followCurrentPosition?: boolean;
};

function escapePopup(value: string) {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[character] || character);
}

export default function RouteMap({
  geometry,
  markers,
  currentPosition,
  deliveryZone,
  followCurrentPosition = false,
}: Props) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const currentMarkerRef = useRef<import("leaflet").CircleMarker | null>(null);
  const zoneRef = useRef<import("leaflet").Circle | null>(null);

  const trafficCenter = currentPosition
    ? `${currentPosition.latitude},${currentPosition.longitude}`
    : geometry.length
      ? `${geometry[Math.floor(geometry.length / 2)][1]},${geometry[Math.floor(geometry.length / 2)][0]}`
      : "50.2,3.8";
  const trafficMapUrl = `https://www.google.com/maps/@?api=1&map_action=map&center=${encodeURIComponent(trafficCenter)}&zoom=12&layer=traffic`;

  useEffect(() => {
    let cancelled = false;

    async function draw() {
      const L = await import("leaflet");
      if (cancelled || !element.current) return;

      const activeMap = L.map(element.current, {
        scrollWheelZoom: false,
        zoomControl: false,
      });
      mapRef.current = activeMap;
      L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19,
      }).addTo(activeMap);
      L.control.zoom({ position: "topright" }).addTo(activeMap);

      const routePoints = geometry.map(([lon, lat]) => [lat, lon] as [number, number]);
      if (routePoints.length >= 2) {
        L.polyline(routePoints, { color: "#a8f078", weight: 5, opacity: 0.9 }).addTo(activeMap);
      }

      markers.forEach((marker, index) => {
        const [lon, lat] = marker.coordinate;
        const isDepot = index === 0;
        const circle = L.circleMarker([lat, lon], {
          radius: isDepot ? 9 : 7,
          color: "#0b1423",
          weight: 2,
          fillColor: isDepot ? "#a8f078" : marker.kind === "Chargement" ? "#70c8ff" : "#ffca72",
          fillOpacity: 1,
        }).addTo(activeMap);
        circle.bindPopup(
          "<strong>" + escapePopup(isDepot ? "Dépôt" : marker.kind) + "</strong><br/>" + escapePopup(marker.name),
        );
      });

      if (deliveryZone) {
        zoneRef.current = L.circle(
          [deliveryZone.center[1], deliveryZone.center[0]],
          {
            radius: deliveryZone.radiusMeters,
            color: "#328dff",
            weight: 2,
            dashArray: "7 7",
            fillColor: "#328dff",
            fillOpacity: 0.08,
          },
        ).addTo(activeMap);
      }

      const boundsPoints = routePoints.length
        ? routePoints
        : markers.map(({ coordinate }) => [coordinate[1], coordinate[0]] as [number, number]);
      if (boundsPoints.length) {
        activeMap.fitBounds(L.latLngBounds(boundsPoints), { padding: [28, 28], maxZoom: 14 });
      } else {
        activeMap.setView([50.2, 3.8], 8);
      }
    }

    draw();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      currentMarkerRef.current = null;
      zoneRef.current = null;
    };
  }, [geometry, markers]);

  useEffect(() => {
    let cancelled = false;
    async function updateZone() {
      const L = await import("leaflet");
      if (cancelled || !mapRef.current) return;
      zoneRef.current?.remove();
      zoneRef.current = null;
      if (deliveryZone) {
        zoneRef.current = L.circle(
          [deliveryZone.center[1], deliveryZone.center[0]],
          {
            radius: deliveryZone.radiusMeters,
            color: "#328dff",
            weight: 2,
            dashArray: "7 7",
            fillColor: "#328dff",
            fillOpacity: 0.08,
          },
        ).addTo(mapRef.current);
      }
    }
    updateZone();
    return () => { cancelled = true; };
  }, [deliveryZone?.center[0], deliveryZone?.center[1], deliveryZone?.radiusMeters]);

  useEffect(() => {
    let cancelled = false;
    async function updateCurrentMarker() {
      const L = await import("leaflet");
      if (cancelled || !mapRef.current) return;
      if (!currentPosition) {
        currentMarkerRef.current?.remove();
        currentMarkerRef.current = null;
        return;
      }
      const point: [number, number] = [currentPosition.latitude, currentPosition.longitude];
      if (currentMarkerRef.current) {
        currentMarkerRef.current.setLatLng(point);
      } else {
        currentMarkerRef.current = L.circleMarker(point, {
          radius: 9,
          color: "#ffffff",
          weight: 3,
          fillColor: "#328dff",
          fillOpacity: 1,
        }).addTo(mapRef.current);
        currentMarkerRef.current.bindPopup("Position GPS reçue");
      }
      if (followCurrentPosition) {
        mapRef.current.setView(point, Math.max(mapRef.current.getZoom(), 14), { animate: false });
      }
    }
    updateCurrentMarker();
    return () => { cancelled = true; };
  }, [currentPosition, followCurrentPosition]);

  return (
    <div className="route-map-wrap">
      <div ref={element} className="route-map" aria-label="Carte de l'itinéraire" />
      <div className="map-overlay">
        <a
          className="map-traffic-chip map-traffic-link"
          href={trafficMapUrl}
          target="_blank"
          rel="noreferrer"
          aria-label="Ouvrir Google Maps avec la circulation en direct"
        >
          <span aria-hidden="true">🚦</span>
          <span><strong>Trafic en direct</strong><small>Voir les bouchons sur Google Maps</small></span>
        </a>
        <button
          type="button"
          className="map-recenter"
          disabled={!currentPosition}
          onClick={() => {
            if (!currentPosition || !mapRef.current) return;
            const point: [number, number] = [currentPosition.latitude, currentPosition.longitude];
            mapRef.current.setView(point, Math.max(mapRef.current.getZoom(), 14), { animate: true });
          }}
        >
          Centrer sur le camion
        </button>
      </div>
    </div>
  );
}
