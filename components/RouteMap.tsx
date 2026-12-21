"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";

type Position = { latitude: number; longitude: number };
type Props = {
  geometry: [number, number][];
  markers: { name: string; kind: string; coordinate: [number, number] }[];
  currentPosition?: Position | null;
  deliveryZone?: { center: [number, number]; radiusMeters: number } | null;
};

export default function RouteMap({
  geometry,
  markers,
  currentPosition,
  deliveryZone,
}: Props) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const currentMarkerRef = useRef<import("leaflet").CircleMarker | null>(null);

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
      const latLngs = geometry.map(([lon, lat]) => [lat, lon] as [number, number]);
      const line = L.polyline(latLngs, { color: "#a8f078", weight: 5, opacity: 0.9 }).addTo(activeMap);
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
        circle.bindPopup("<strong>" + (isDepot ? "Dépôt" : marker.kind) + "</strong><br/>" + marker.name.replace(/[&<>"]/g, ""));
      });
      const routeBounds = line.getBounds();
      if (deliveryZone) {
        const [zoneLon, zoneLat] = deliveryZone.center;
        const zoneCircle = L.circle([zoneLat, zoneLon], {
          radius: deliveryZone.radiusMeters,
          color: "#328dff",
          weight: 2,
          dashArray: "7 7",
          fillColor: "#328dff",
          fillOpacity: 0.08,
        }).addTo(activeMap);
        routeBounds.extend(zoneCircle.getBounds());
      }
      activeMap.fitBounds(routeBounds, { padding: [28, 28] });
    }

    draw();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      currentMarkerRef.current = null;
    };
  }, [geometry, markers, deliveryZone?.center[0], deliveryZone?.center[1], deliveryZone?.radiusMeters]);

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
    }
    updateCurrentMarker();
    return () => { cancelled = true; };
  }, [currentPosition]);

  return (
    <div className="route-map-wrap">
      <div ref={element} className="route-map" aria-label="Carte de l'itinéraire" />
      <div className="map-overlay">
        <a className="map-traffic-link" href="https://www.google.com/maps/@?api=1&map_action=map&basemap=roadmap&layer=traffic" target="_blank" rel="noreferrer">Voir la carte du trafic ↗</a>
      </div>
    </div>
  );
}
