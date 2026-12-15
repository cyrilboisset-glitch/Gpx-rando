// Carte Leaflet : fonds, marqueurs, zone, tracés. `L` est global (vendor/leaflet).
import { zoneBounds } from './geo.js';

const L = window.L;

export const BASE_LAYERS = {
  topo: {
    label: 'Topo',
    url: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
    options: {
      subdomains: 'abc',
      maxZoom: 17,
      attribution:
        '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>, SRTM | © <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA)',
    },
  },
  osm: {
    label: 'OSM',
    url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    options: {
      maxZoom: 19,
      attribution: '© <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    },
  },
  ign: {
    label: 'Plan IGN',
    url:
      'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
      '&LAYER=GEOGRAPHICALGRIDSYSTEMS.PLANIGNV2&STYLE=normal&FORMAT=image/png' +
      '&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    options: {
      maxZoom: 18,
      attribution: '© <a href="https://geoservices.ign.fr">IGN</a> Plan IGN',
    },
  },
};

/**
 * SCAN 25 / cartes IGN détaillées : service privé de la Géoplateforme, il faut une clé personnelle.
 * Sans clé (ou clé vide) la couche est retirée de la liste des fonds.
 */
export function setScan25(key) {
  const k = (key || '').trim();
  if (!k) {
    delete BASE_LAYERS.scan25;
    return;
  }
  BASE_LAYERS.scan25 = {
    label: 'SCAN 25',
    url:
      `https://data.geopf.fr/private/wmts?apikey=${encodeURIComponent(k)}&SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0` +
      '&LAYER=GEOGRAPHICALGRIDSYSTEMS.MAPS&STYLE=normal&FORMAT=image/jpeg' +
      '&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}',
    options: { maxZoom: 18, attribution: '© <a href="https://geoservices.ign.fr">IGN</a> SCAN 25' },
  };
}

// Couleurs des variantes (lisibles sur fond topo)
export const ROUTE_COLORS = [
  '#c2185b', '#1565c0', '#e65100', '#6a1b9a', '#00796b', '#5d4037',
  '#455a64', '#9e9d24', '#ad1457', '#0277bd', '#d84315', '#4527a0',
];

const dot = (cls, label) =>
  L.divIcon({
    className: '',
    html: `<div class="pin ${cls}"><span>${label}</span></div>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });

export function createMap(el, { layer = 'topo', view = null } = {}) {
  const map = L.map(el, {
    zoomControl: false,
    attributionControl: true,
    tap: true,
  });
  map.attributionControl.setPrefix(false);
  map.setView(view ? [view.lat, view.lon] : [46.6, 2.4], view ? view.zoom : 6);

  let baseKey = layer in BASE_LAYERS ? layer : 'topo';
  let base = null;
  function setBase(key) {
    if (base) map.removeLayer(base);
    baseKey = key;
    const def = BASE_LAYERS[key];
    base = L.tileLayer(def.url, def.options).addTo(map);
    base.bringToBack();
  }
  setBase(baseKey);

  // Couches
  const zoneLayer = L.layerGroup().addTo(map);
  const routeLayer = L.layerGroup().addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const draftLayer = L.layerGroup().addTo(map);
  const poiLayer = L.layerGroup().addTo(map);
  const selLayer = L.layerGroup().addTo(map);
  let startMarker = null;
  let centerMarker = null;
  let cornerMarker = null;
  let hoverMarker = null;
  let colorLayer = null;
  let hikerMarker = null;
  let meMarker = null;
  let meCircle = null;
  let routeLines = []; // {id, line, casing}
  let bottomPad = 0;
  const fitOpts = (extra = {}) => ({
    paddingTopLeft: [24, 70],
    paddingBottomRight: [24, 24 + bottomPad],
    ...extra,
  });

  const api = {
    map,
    get baseKey() {
      return baseKey;
    },
    cycleBase() {
      const keys = Object.keys(BASE_LAYERS);
      const next = keys[(keys.indexOf(baseKey) + 1) % keys.length];
      setBase(next);
      return next;
    },
    setBase,

    onTap(fn) {
      map.on('click', (e) => fn({ lat: e.latlng.lat, lon: e.latlng.lng }));
    },
    onMoveEnd(fn) {
      map.on('moveend', () => {
        const c = map.getCenter();
        fn({ lat: c.lat, lon: c.lng, zoom: map.getZoom() });
      });
    },

    // -------- Départ / arrivée
    setStart(p, onDrag) {
      if (startMarker) markerLayer.removeLayer(startMarker);
      startMarker = null;
      if (!p) return;
      startMarker = L.marker([p.lat, p.lon], {
        icon: dot('start', 'D'),
        draggable: true,
        zIndexOffset: 1000,
        keyboard: false,
      }).addTo(markerLayer);
      startMarker.on('dragend', () => {
        const ll = startMarker.getLatLng();
        onDrag({ lat: ll.lat, lon: ll.lng });
      });
    },
    /** Centre de la zone circulaire (repère déplaçable). */
    setCenter(p, onDrag) {
      if (centerMarker) markerLayer.removeLayer(centerMarker);
      centerMarker = null;
      if (!p) return;
      centerMarker = L.marker([p.lat, p.lon], {
        icon: dot('center', '◎'),
        draggable: true,
        zIndexOffset: 800,
        keyboard: false,
      }).addTo(markerLayer);
      centerMarker.on('dragend', () => {
        const ll = centerMarker.getLatLng();
        onDrag({ lat: ll.lat, lon: ll.lng });
      });
    },
    /** Départ / arrivée / demi-tour de la variante sélectionnée. */
    setSelectedEnds(v) {
      selLayer.clearLayers();
      if (!v) return;
      const first = v.coords[0];
      const last = v.coords[v.coords.length - 1];
      const add = (p, cls, label) =>
        L.marker([p.lat, p.lon], { icon: dot(cls, label), interactive: false, zIndexOffset: 950 }).addTo(selLayer);
      if (v.type === 'ab') add(last, 'end', 'A');
      if (v.type === 'out-back' && v.waypoints[0]) add(v.waypoints[0], 'turn', '↺');
      add(first, 'start', 'D');
    },
    setCorner(p) {
      if (cornerMarker) markerLayer.removeLayer(cornerMarker);
      cornerMarker = null;
      if (!p) return;
      cornerMarker = L.marker([p.lat, p.lon], { icon: dot('corner', '▢'), keyboard: false }).addTo(
        markerLayer
      );
    },

    // -------- Zone
    setZone(zone, { fit = false } = {}) {
      zoneLayer.clearLayers();
      if (!zone) return;
      const style = {
        color: '#1c6b47',
        weight: 2,
        dashArray: '8 6',
        fillColor: '#1c6b47',
        fillOpacity: 0.06,
        interactive: false,
      };
      if (zone.kind === 'circle') {
        L.circle([zone.center.lat, zone.center.lon], { ...style, radius: zone.radius }).addTo(
          zoneLayer
        );
      } else {
        L.rectangle(
          [
            [zone.south, zone.west],
            [zone.north, zone.east],
          ],
          style
        ).addTo(zoneLayer);
      }
      if (fit) map.fitBounds(zoneBounds(zone), fitOpts({ maxZoom: 15 }));
    },

    // -------- Tracés
    /**
     * @param {Array} variants  [{id, coords}]
     * @param {number|null} selectedId
     * @param {(id:number)=>void} onSelect
     */
    setRoutes(variants, selectedId, onSelect) {
      routeLayer.clearLayers();
      routeLines = [];
      variants.forEach((v) => {
        const color = ROUTE_COLORS[(v.id - 1) % ROUTE_COLORS.length];
        const latlngs = v.coords.map((p) => [p.lat, p.lon]);
        const selected = v.id === selectedId;
        const casing = L.polyline(latlngs, {
          color: '#fff',
          weight: selected ? 9 : 6,
          opacity: selected ? 0.95 : 0.7,
          interactive: false,
        }).addTo(routeLayer);
        const line = L.polyline(latlngs, {
          color,
          weight: selected ? 5 : 3.5,
          opacity: selected ? 1 : 0.7,
          lineJoin: 'round',
        }).addTo(routeLayer);
        line.on('click', (e) => {
          L.DomEvent.stopPropagation(e);
          onSelect(v.id);
        });
        if (selected) {
          casing.bringToFront();
          line.bringToFront();
        }
        routeLines.push({ id: v.id, line, casing });
      });
    },
    fitRoutes(variants) {
      const pts = variants.flatMap((v) => v.coords.map((p) => [p.lat, p.lon]));
      if (pts.length) map.fitBounds(L.latLngBounds(pts), fitOpts());
    },
    clearRoutes() {
      api.setPois(null);
      api.setTrackColors(null);
      api.setHiker(null);
      routeLayer.clearLayers();
      selLayer.clearLayers();
      routeLines = [];
      api.setHover(null);
    },

    /** Petit point mobile (survol du profil altimétrique). */
    /** Tracé coloré (calme, revêtement, météo) par-dessus l'itinéraire sélectionné. [{pts:[[lat,lon]…], color}] */
    setTrackColors(segs) {
      if (colorLayer) {
        map.removeLayer(colorLayer);
        colorLayer = null;
      }
      if (!segs || !segs.length) return;
      colorLayer = L.layerGroup(
        segs.map((s) => L.polyline(s.pts, { color: s.color, weight: 7, opacity: 0.95, lineCap: 'butt', interactive: false }))
      ).addTo(map);
    },
    /** Position du randonneur à l'heure choisie (curseur d'heure). */
    setHiker(p, label) {
      if (hikerMarker) {
        markerLayer.removeLayer(hikerMarker);
        hikerMarker = null;
      }
      if (!p) return;
      hikerMarker = L.marker([p.lat, p.lon], {
        interactive: false,
        icon: L.divIcon({ className: 'hiker', html: `<span>${label || ''}</span>`, iconSize: [34, 34], iconAnchor: [17, 17] }),
      }).addTo(markerLayer);
    },
    /** Tracé en cours de dessin : segments [{pts:[{lat,lon}], pending, straight}] et points posés (déplaçables). */
    setDraft(points, segs, onDrag) {
      draftLayer.clearLayers();
      for (const sg of segs) {
        if (!sg.pts || sg.pts.length < 2) continue;
        L.polyline(sg.pts.map((q) => [q.lat, q.lon]), {
          color: '#c2410c', weight: 5, opacity: sg.pending ? 0.5 : 0.95, lineCap: 'round',
          dashArray: sg.pending || sg.straight ? '1 9' : null, interactive: false,
        }).addTo(draftLayer);
      }
      points.forEach((q, i) => {
        if (i > 0 && q === points[0]) return; // boucle fermée : l'arrivée est confondue avec le départ
        const cls = 'dpt' + (i === 0 ? ' first' : '') + (i === points.length - 1 && i > 0 ? ' last' : '');
        const m = L.marker([q.lat, q.lon], {
          draggable: true,
          icon: L.divIcon({ className: cls, html: `<span>${i === 0 ? 'D' : i + 1}</span>`, iconSize: [30, 30], iconAnchor: [15, 15] }),
        });
        m.on('dragend', (e) => onDrag && onDrag(i, { lat: e.target.getLatLng().lat, lon: e.target.getLatLng().lng }));
        m.addTo(draftLayer);
      });
    },
    /** Sources, abris, cabanes le long du parcours sélectionné. */
    setPois(pois) {
      poiLayer.clearLayers();
      for (const q of pois || []) {
        const color = { water: '#1d6fd1', shelter: '#d97706', hut: '#8b5e34' }[q.kind] || '#555';
        L.marker([q.lat, q.lon], {
          icon: L.divIcon({ className: 'poi', html: `<span style="background:${color}"></span>`, iconSize: [14, 14], iconAnchor: [7, 7] }),
          interactive: true, keyboard: false,
        }).bindTooltip(q.name || { water: 'Source', shelter: 'Abri', hut: 'Cabane' }[q.kind], { direction: 'top' }).addTo(poiLayer);
      }
    },
    setHover(p) {
      if (hoverMarker) {
        markerLayer.removeLayer(hoverMarker);
        hoverMarker = null;
      }
      if (!p) return;
      hoverMarker = L.circleMarker([p.lat, p.lon], {
        radius: 7,
        color: '#fff',
        weight: 3,
        fillColor: '#111827',
        fillOpacity: 1,
        interactive: false,
      }).addTo(markerLayer);
    },

    // -------- Position de l'utilisateur
    setMe(p, accuracy) {
      if (meMarker) markerLayer.removeLayer(meMarker);
      if (meCircle) markerLayer.removeLayer(meCircle);
      meMarker = L.circleMarker([p.lat, p.lon], {
        radius: 8,
        color: '#fff',
        weight: 3,
        fillColor: '#1a73e8',
        fillOpacity: 1,
        interactive: false,
      }).addTo(markerLayer);
      meCircle = L.circle([p.lat, p.lon], {
        radius: accuracy || 0,
        color: '#1a73e8',
        weight: 1,
        fillOpacity: 0.1,
        interactive: false,
      }).addTo(markerLayer);
    },

    /** Suivi de position pendant la navigation : recentre sans changer le zoom (16 au minimum). */
    follow(p, zoom = 16) {
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), zoom), { animate: true });
    },
    /** Appelé quand l'utilisateur déplace la carte au doigt. */
    onUserMove(fn) {
      map.on('dragstart', fn);
    },
    clearMe() {
      if (meMarker) markerLayer.removeLayer(meMarker);
      if (meCircle) markerLayer.removeLayer(meCircle);
      meMarker = meCircle = null;
    },
    flyTo(p, zoom = 14) {
      map.setView([p.lat, p.lon], Math.max(map.getZoom(), zoom));
    },
    invalidate() {
      map.invalidateSize();
    },
    /** Hauteur (px) masquée par la feuille du bas, pour les cadrages. */
    setBottomPad(px) {
      bottomPad = px;
    },
  };
  return api;
}
