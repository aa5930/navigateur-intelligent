"use client";

import { useEffect, useRef, useState } from "react";
import "leaflet/dist/leaflet.css";

type Position = { latitude: number; longitude: number };
type Props = {
  geometry: [number, number][];
  markers: { name: string; kind: string; coordinate: [number, number]; geofenceRadiusMeters?: number; geofenceGeoJSON?: { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] } }[];
  currentPosition?: Position | null;
  deliveryZone?: { center: [number, number]; radiusMeters: number; geoJSON?: { type: "Polygon"; coordinates: number[][][] } | { type: "MultiPolygon"; coordinates: number[][][][] } } | null;
  followCurrentPosition?: boolean;
  trafficEnabled?: boolean;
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
  trafficEnabled = false,
}: Props) {
  const element = useRef<HTMLDivElement>(null);
  const mapRef = useRef<import("leaflet").Map | null>(null);
  const currentMarkerRef = useRef<import("leaflet").CircleMarker | null>(null);
  const zoneRef = useRef<import("leaflet").Layer | null>(null);
  const trafficLayerRef = useRef<import("leaflet").TileLayer | null>(null);
  const baseLayerControlRef = useRef<import("leaflet").Control | null>(null);
  const [trafficConfigured, setTrafficConfigured] = useState<boolean | null>(null);
  const userMovedMapRef = useRef(false);
  const savedMapViewRef = useRef<{ center: [number, number]; zoom: number } | null>(null);
  const mapInputCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!trafficEnabled) {
      setTrafficConfigured(false);
      return;
    }
    let cancelled = false;
    fetch("/api/trafic/status", { cache: "no-store" })
      .then((response) => response.ok ? response.json() : null)
      .then((data) => {
        if (!cancelled) setTrafficConfigured(Boolean(data?.configured));
      })
      .catch(() => {
        if (!cancelled) setTrafficConfigured(false);
      });
    return () => { cancelled = true; };
  }, [trafficEnabled]);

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
      const markMapAsManuallyMoved = () => { userMovedMapRef.current = true; };
      activeMap.on("dragstart", markMapAsManuallyMoved);
      const mapElement = activeMap.getContainer();
      const markMapClick = (event: MouseEvent) => {
        if ((event.target as Element | null)?.closest(".leaflet-control-zoom")) {
          markMapAsManuallyMoved();
        }
      };
      mapElement.addEventListener("wheel", markMapAsManuallyMoved, { passive: true });
      mapElement.addEventListener("touchstart", markMapAsManuallyMoved, { passive: true });
      mapElement.addEventListener("dblclick", markMapAsManuallyMoved);
      mapElement.addEventListener("click", markMapClick);
      mapInputCleanupRef.current = () => {
        mapElement.removeEventListener("wheel", markMapAsManuallyMoved);
        mapElement.removeEventListener("touchstart", markMapAsManuallyMoved);
        mapElement.removeEventListener("dblclick", markMapAsManuallyMoved);
        mapElement.removeEventListener("click", markMapClick);
      };
      const streetLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19,
      });
      const satelliteLayer = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
        attribution: "Imagerie satellite © Esri, Maxar, Earthstar Geographics",
        maxZoom: 19,
      });
      streetLayer.addTo(activeMap);
      const overlays: Record<string, import("leaflet").Layer> = {};
      if (trafficEnabled) {
        trafficLayerRef.current = L.tileLayer("/api/trafic/tile/{z}/{x}/{y}", {
          opacity: 0.82,
          maxZoom: 19,
          attribution: "Trafic temps réel © TomTom",
          crossOrigin: true,
        }).addTo(activeMap);
        overlays["Trafic en direct"] = trafficLayerRef.current;
      }
      baseLayerControlRef.current = L.control.layers(
        { "Plan classique": streetLayer, "Satellite": satelliteLayer },
        overlays,
        { position: "topright", collapsed: false },
      ).addTo(activeMap);
      L.control.zoom({ position: "topright" }).addTo(activeMap);

      if (trafficEnabled) {
        const refreshTraffic = window.setInterval(() => trafficLayerRef.current?.redraw(), 120000);
        (activeMap as import("leaflet").Map & { __trafficRefresh?: number }).__trafficRefresh = refreshTraffic;
      }

      const routePoints = geometry.map(([lon, lat]) => [lat, lon] as [number, number]);
      if (routePoints.length >= 2) {
        L.polyline(routePoints, { color: "#a8f078", weight: 5, opacity: 0.9 }).addTo(activeMap);
      }

      markers.forEach((marker, index) => {
        const [lon, lat] = marker.coordinate;
        const isDepot = index === 0;
        // Livraison : afficher uniquement le contour communal exact lorsqu'il existe.
        // Aucun point central ni cercle approximatif ne doit être dessiné pour une commune.
        if (marker.kind === "Livraison") {
          if (marker.geofenceGeoJSON) {
            L.geoJSON(marker.geofenceGeoJSON as import("geojson").GeoJsonObject, {
              style: {
                color: "#ffca72",
                weight: 2,
                fillColor: "#ffca72",
                fillOpacity: 0.09,
              },
            }).addTo(activeMap);
          }
        } else if (!isDepot && marker.kind === "Chargement") {
          L.circle([lat, lon], {
            radius: marker.geofenceRadiusMeters ?? 100,
            color: "#70c8ff",
            weight: 1.5,
            dashArray: "5 7",
            fillColor: "#70c8ff",
            fillOpacity: 0.045,
          }).addTo(activeMap);
        }
        // Les marqueurs restent réservés au dépôt et aux lieux de chargement.
        if (marker.kind !== "Livraison") {
          const circle = L.circleMarker([lat, lon], {
            radius: isDepot ? 9 : 7,
            color: "#0b1423",
            weight: 2,
            fillColor: isDepot ? "#a8f078" : marker.kind === "Chargement" ? "#70c8ff" : "#ffca72",
            fillOpacity: 1,
          }).addTo(activeMap);
          circle.bindPopup(
            "<strong>" + escapePopup(isDepot ? "Dépôt" : marker.kind) + "</strong><br/>" + escapePopup(marker.name)
              + (!isDepot && marker.kind === "Chargement" ? "<br/>Zone GPS autour du point : " + (marker.geofenceRadiusMeters ?? 100) + " m" : !isDepot && marker.geofenceGeoJSON ? "<br/>Contour cartographique OpenStreetMap" : !isDepot && marker.geofenceRadiusMeters ? "<br/>Zone de secours : " + Math.round(marker.geofenceRadiusMeters) + " m" : ""),
          );
        }
      });

      // Le contour de livraison est déjà dessiné avec les marqueurs communaux :
      // ne pas le superposer une seconde fois. Le cercle actif reste utile au dépôt/chargement.
      if (deliveryZone && !deliveryZone.geoJSON) {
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

      // Au premier affichage, cadrer l'itinéraire. Après une manipulation manuelle,
      // conserver strictement le centre et le zoom lors des mises à jour des données.
      if (userMovedMapRef.current && savedMapViewRef.current) {
        activeMap.setView(savedMapViewRef.current.center, savedMapViewRef.current.zoom, { animate: false });
      } else {
        const boundsPoints = routePoints.length
          ? routePoints
          : markers.map(({ coordinate }) => [coordinate[1], coordinate[0]] as [number, number]);
        if (boundsPoints.length) {
          activeMap.fitBounds(L.latLngBounds(boundsPoints), { padding: [28, 28], maxZoom: 14 });
        } else {
          activeMap.setView([50.2, 3.8], 8);
        }
      }
    }

    draw();
    return () => {
      cancelled = true;
      mapInputCleanupRef.current?.();
      mapInputCleanupRef.current = null;
      if (mapRef.current && userMovedMapRef.current) {
        const center = mapRef.current.getCenter();
        savedMapViewRef.current = { center: [center.lat, center.lng], zoom: mapRef.current.getZoom() };
      }
      const trafficRefresh = (mapRef.current as (import("leaflet").Map & { __trafficRefresh?: number }) | null)?.__trafficRefresh;
      if (trafficRefresh) window.clearInterval(trafficRefresh);
      trafficLayerRef.current = null;
      baseLayerControlRef.current = null;
      mapRef.current?.remove();
      mapRef.current = null;
      currentMarkerRef.current = null;
      zoneRef.current = null;
    };
  }, [geometry, markers, trafficEnabled]);

  useEffect(() => {
    let cancelled = false;
    async function updateZone() {
      const L = await import("leaflet");
      if (cancelled || !mapRef.current) return;
      zoneRef.current?.remove();
      zoneRef.current = null;
      // Pour une livraison, le contour communal est déjà visible : éviter le doublon.
      if (deliveryZone && !deliveryZone.geoJSON) {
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
  }, [deliveryZone?.center[0], deliveryZone?.center[1], deliveryZone?.radiusMeters, deliveryZone?.geoJSON]);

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
      {trafficEnabled && (
        <div className="map-overlay">
          <div className="map-traffic-chip">
            <span aria-hidden="true">🚦</span>
            <span>
              <strong>Trafic en direct</strong>
              <small>{trafficConfigured === false ? "Clé TomTom à configurer sur Render" : "TomTom · actualisation automatique"}</small>
            </span>
          </div>
          {trafficConfigured && (
            <div className="traffic-legend" aria-label="Légende du trafic">
              <span><i className="traffic-green" /> Fluide</span>
              <span><i className="traffic-yellow" /> Ralenti</span>
              <span><i className="traffic-orange" /> Dense</span>
              <span><i className="traffic-red" /> Bouchon</span>
            </div>
          )}
        </div>
      )}
      <button
        type="button"
        className="map-recenter"
        disabled={!currentPosition}
        onClick={() => {
          if (!currentPosition || !mapRef.current) return;
          const point: [number, number] = [currentPosition.latitude, currentPosition.longitude];
          userMovedMapRef.current = true;
          mapRef.current.setView(point, Math.max(mapRef.current.getZoom(), 14), { animate: true });
          savedMapViewRef.current = { center: point, zoom: Math.max(mapRef.current.getZoom(), 14) };
        }}
      >
        Centrer sur le camion
      </button>
    </div>
  );
}
