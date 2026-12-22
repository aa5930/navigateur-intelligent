"use client";

import { useEffect, useRef } from "react";
import "leaflet/dist/leaflet.css";

type Props = {
  latitude: number;
  longitude: number;
  radius: number;
  onPositionChange: (latitude: number, longitude: number) => void;
};

export default function PointEditorMap({ latitude, longitude, radius, onPositionChange }: Props) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const markerRef = useRef<import("leaflet").Marker | null>(null);
  const circleRef = useRef<import("leaflet").Circle | null>(null);
  const onChangeRef = useRef(onPositionChange);
  onChangeRef.current = onPositionChange;

  useEffect(() => {
    let cancelled = false;
    async function init() {
      const L = await import("leaflet");
      if (cancelled || !element.current) return;
      const map = L.map(element.current, { scrollWheelZoom: true }).setView([latitude, longitude], 16);
      mapRef.current = map;
      const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxZoom: 20,
        attribution: '&copy; OpenStreetMap',
      });
      const satellite = L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        {
          maxZoom: 19,
          attribution: 'Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community',
        }
      );
      streets.addTo(map);
      L.control.layers(
        { "Plan": streets, "Satellite": satellite },
        {},
        { collapsed: false, position: "topright" }
      ).addTo(map);
      const marker = L.marker([latitude, longitude], { draggable: true }).addTo(map);
      markerRef.current = marker;
      marker.on("dragend", () => {
        const p = marker.getLatLng();
        onChangeRef.current(p.lat, p.lng);
      });
      marker.bindTooltip("Déplace-moi pour corriger le point");
      const circle = L.circle([latitude, longitude], { radius, color: "#70c8ff", weight: 2, fillOpacity: 0.08 }).addTo(map);
      circleRef.current = circle;
      map.on("click", (event: import("leaflet").LeafletMouseEvent) => {
        marker.setLatLng(event.latlng);
        onChangeRef.current(event.latlng.lat, event.latlng.lng);
      });
    }
    void init();
    return () => {
      cancelled = true;
      mapRef.current?.remove();
      mapRef.current = null;
      markerRef.current = null;
      circleRef.current = null;
    };
  }, []);

  useEffect(() => {
    const point: [number, number] = [latitude, longitude];
    markerRef.current?.setLatLng(point);
    circleRef.current?.setLatLng(point);
    circleRef.current?.setRadius(radius);
    if (mapRef.current) mapRef.current.panTo(point, { animate: false });
  }, [latitude, longitude, radius]);

  return <div ref={element} className="point-editor-map" aria-label="Carte pour déplacer le point GPS" />;
}
