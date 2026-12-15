# Rando Calme

PWA mobile (Android / Chrome) qui génère des traces GPX de randonnée pédestre, orientée **itinéraires peu fréquentés**.
Sans serveur payant : tout tourne dans le navigateur, le routage utilise BRouter (OpenStreetMap).

## État d'avancement

| Étape | Contenu | État |
|---|---|---|
| 1 | Carte, zone (cercle / rectangle), recherche **automatique** des départs et des itinéraires (boucle, aller-retour, A → B, cochables ensemble), profil altimétrique, export / partage GPX | **fait** |
| 2 | Profil BRouter « rando calme » (envoyé au serveur), curseur de tranquillité, revêtement Auto / Goudron / Terre / Mixte, répartition dur / stabilisé / terre, score de calme, tracé coloré, altitudes IGN, pentes raides | **fait** |
| 3 | Météo à l'heure de passage tous les 500 m (Open-Meteo, Météo-France), indice de boue, mode Auto, alertes, meilleure heure de départ, curseur d'heure, graphique, cache hors ligne | **fait** |
| 1+ | Se rendre au départ en voiture : boutons Waze et Google Maps sur chaque itinéraire | **fait** |
| 2+ | Tracer son propre parcours : points posés sur la carte, tronçons qui suivent les chemins (ou ligne droite), boucler, retour, déplacer un point, fiche complète (calme, météo, profil) et export GPX | **fait** |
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

## Comment ça marche (étapes 2 et 3)

- **Profil « rando calme »** : `js/brf.js` dérive du profil de randonnée de référence de BRouter (`js/brf-template.js`)
  un profil réglé selon la tranquillité, le revêtement, le sol détrempé et le niveau. L'appli l'envoie au serveur
  BRouter (`POST /brouter/profile`) une fois par réglage ; si le serveur le refuse ou l'oublie, elle bascule
  sur un profil standard.
- **Revêtement et calme** : BRouter renvoie les tags OSM de chaque tronçon (`surface`, `tracktype`, `highway`, itinéraires
  balisés). `js/analysis.js` en tire la répartition dur / stabilisé / terre (avec la part « estimée » quand le tag
  `surface` manque) et un score de calme par tronçon.
- **Indice de boue** (`js/mud.js`) : pluie des 7 derniers jours pondérée par l'ancienneté, séchage (soleil, vent,
  température, humidité), humidité du sol, gel / dégel. En mode Auto il règle le revêtement.
- **Météo** (`js/weather.js`) : un point tous les 500 m, heure de passage selon le niveau, prévision à l'altitude du point,
  requêtes groupées par zones. Le résumé, les alertes et la meilleure heure sont calculés sans nouvelle requête.
- **Altitudes** (`js/alti.js`) : API altimétrique IGN, avec repli sur le MNT de BRouter.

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
