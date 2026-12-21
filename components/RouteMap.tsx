"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";

type Props = {
  geometry: [number, number][];
  markers: { name: string; kind: string; coordinate: [number, number] }[];
};

export default function RouteMap({ geometry, markers }: Props) {
  const element = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let map: import("leaflet").Map | undefined;
    let cancelled = false;

    async function draw() {
      const L = await import("leaflet");
      if (cancelled || !element.current) return;
      const activeMap = L.map(element.current, { scrollWheelZoom: false });
      map = activeMap;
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
      activeMap.fitBounds(line.getBounds(), { padding: [24, 24] });
    }
    draw();
    return () => { cancelled = true; map?.remove(); };
  }, [geometry, markers]);

  return <div ref={element} className="route-map" aria-label="Carte de l'itinéraire" />;
}
