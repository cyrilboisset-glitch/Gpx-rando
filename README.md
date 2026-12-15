# Rando Calme

PWA mobile (Android / Chrome) qui génère des traces GPX de randonnée pédestre, orientée **itinéraires peu fréquentés**.
Sans serveur payant : tout tourne dans le navigateur, le routage utilise BRouter (OpenStreetMap).

## État d'avancement

| Étape | Contenu | État |
|---|---|---|
| 1 | Carte, zone (cercle / rectangle), recherche **automatique** des départs et des itinéraires (boucle, aller-retour, A → B, cochables ensemble), profil altimétrique, export / partage GPX | **fait** |
| 2 | Profil BRouter « rando calme », score de tranquillité, revêtement (dur / stabilisé / terre) | à faire |
| 3 | Météo le long du tracé, indice de boue, meilleure heure de départ | à faire |
| 1+ | Se rendre au départ en voiture : boutons Waze et Google Maps sur chaque itinéraire | **fait** |
| 4 | 10–20 variantes, dédoublonnage, filtres et tri, finitions | à faire |

## Utiliser sur le téléphone

L'application est un site statique (aucun build). Il faut la servir en **HTTPS** pour que la géolocalisation,
l'installation et le mode hors ligne fonctionnent. Le plus simple : GitHub Pages.

1. Sur GitHub : *Settings → Pages → Build and deployment → Deploy from a branch*, choisir la branche et le dossier `/ (root)`.
2. Ouvrir l'adresse `https://<utilisateur>.github.io/Gpx-rando/` dans Chrome sur le téléphone.
3. Menu ⋮ → *Installer l'application* (ou *Ajouter à l'écran d'accueil*).

## APK Android

`dist/rando-calme.apk` : coquille WebView qui embarque l'appli web (aucun hébergement nécessaire) et ajoute les
passerelles natives (position, enregistrement dans Téléchargements, partage du GPX). Android 10 minimum.

```bash
export ANDROID_HOME=/chemin/vers/android-sdk   # platforms;android-34 + build-tools;34.0.0
cd android && gradle assembleRelease           # → app/build/outputs/apk/release/app-release.apk
```

La clé `android/debug.keystore` est une clé de développement publique, volontairement versionnée : toutes les
versions de l'APK portent la même signature et s'installent par-dessus la précédente.

## Tester en local

```bash
npm test          # tests unitaires (géométrie, GPX, générateurs d'itinéraires)
npm start         # http://localhost:8080
```

## Structure

```
index.html, css/app.css        interface (feuille du bas, gros boutons)
js/main.js                     orchestration de l'interface
js/map.js                      carte Leaflet : fonds, marqueurs, zone, tracés
js/router.js                   client BRouter + générateurs boucle / aller-retour / A → B
js/overpass.js                 départs automatiques (parkings, sentiers, hameaux) via Overpass
js/geo.js                      distances, zones, dénivelé, durée (Naismith) — sans DOM
js/gpx.js                      export GPX 1.1
js/profile.js                  profil altimétrique (canvas)
sw.js, manifest.webmanifest    PWA (hors ligne pour l'application, pas pour les tuiles)
vendor/leaflet                 Leaflet 1.9.4 (BSD-2)
tests/                         tests Node (`node --test`)
```

## Notes

- Routage : serveur public `https://brouter.de/brouter` (profil `hiking-mountain`, repli `hiking-beta` puis `trekking`).
  L'adresse est modifiable dans *Réglages* (BRouter auto-hébergé possible).
- Fonds de carte : OpenTopoMap, OpenStreetMap, Plan IGN (Géoplateforme, sans clé).
- Les noms de fichiers GPX sont en ASCII ; le partage utilise la feuille de partage Android (repli : téléchargement).
