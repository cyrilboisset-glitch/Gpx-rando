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
| 4 | 8 à 20 itinéraires, formes variées, dédoublonnage (> 80 % de chemin commun), « Plus d'itinéraires », tri et filtres (distance, D+, calme, bitume, terre, météo, types), sources / abris / cabanes en points GPX, options « éviter le bitume » et « privilégier la forêt », fond SCAN 25 avec clé IGN. Plan IGN corrigé (mauvais nom de couche depuis l'étape 1) | **fait** (voir limites) |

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

## Étape 4 : variantes, filtres, finitions

- **Variantes** : 8, 12, 16 ou 20 propositions. Les boucles varient en direction, en largeur et en allongement ; tout itinéraire dont plus de 80 % du tracé est déjà dans un autre est écarté. « Plus d'itinéraires » en ajoute la moitié sans toucher à ceux déjà trouvés ; « Relancer » repart de zéro (mes tracés restent).
- **Tri et filtres** (`js/filters.js`) : pertinence, distance, D+, calme, moins de bitume, moins de terre, météo ; types, calme minimum, bitume et terre maximum, D+ maximum, « sans pluie ni orage » (charge la météo de chaque itinéraire, 3 requêtes à la fois). La carte suit la liste.
- **Points utiles** (`js/poi.js`) : sources, abris, cabanes à moins de 150 m du tracé (Overpass, cache 7 jours), affichés sur la carte, listés dans la fiche et ajoutés au GPX comme points nommés.
- **Options** : « Éviter le bitume » et « Privilégier la forêt » modifient le profil de routage envoyé à BRouter.
- **SCAN 25** : champ « Clé IGN » dans les réglages ; ajoute un fond au bouton des fonds de carte (service privé de la Géoplateforme, couche `GEOGRAPHICALGRIDSYSTEMS.MAPS`, non vérifiée sans clé).

Non fait : « privilégier crêtes », « chien autorisé » et les points d'eau comme critère de routage (BRouter ne sait pas les exprimer).

## Critères stricts

Un itinéraire hors critères n'est jamais proposé : distance dans la fourchette demandée (bornes incluses), D+ dans la fourchette, part de chemins calmes au moins égale au curseur de tranquillité, vraie boucle (moins de 8 % de chemin repris). Les parcours qui ne respectent pas ces règles sont calculés puis écartés, sans seconde chance « souple ». Si l'altitude IGN, plus précise, sort le D+ de la fourchette à l'ouverture d'une fiche, l'itinéraire est retiré. Mes tracés dessinés à la main ne sont pas concernés. Si rien ne convient, l'appli le dit et indique combien de parcours ont été écartés et pourquoi.

## Mes traces et navigation (v0.8)

- **Règle « pas de pluie depuis 5 jours »** (`js/mud.js`) : en revêtement Auto, si moins de 1 mm de pluie est tombé sur les 5 derniers jours, les chemins de terre sont autorisés (indice de boue plafonné à 20, plus aucune préférence pour le goudron). Exceptions : sol gelé, dégel, fonte de neige, ou historique météo incomplet. Les modes forcés (Goudron, Terre, Mixte) ne changent pas.
- **Mes traces** (`js/library.js`) : « Enregistrer » sur une fiche (itinéraire généré, dessiné ou importé) la garde dans l'appli (IndexedDB, sur le téléphone). La liste permet de voir, naviguer, exporter en GPX, partager, renommer, retirer. « Importer un GPX » ajoute un fichier existant (trace ou route, points de passage conservés).
- **Navigation** (`js/navigation.js`) : bouton « Naviguer » sur une fiche ou dans Mes traces. Position GPS accrochée au tracé, distance et D+ restants, heure d'arrivée, barre de progression, alerte rouge et vibration quand on s'écarte de plus de 40 m (3 positions de suite), détection de l'arrivée. L'écran reste allumé. Un aller-retour ou une boucle qui repasse au même endroit ne fait pas sauter la position.
- **Limites** : le fond de carte demande du réseau (pas de cartes hors ligne : exporter en GPX vers OsmAnd pour un usage sans réseau) ; le suivi GPS s'arrête si l'écran s'éteint ou si l'appli passe en arrière-plan (pas de service en arrière-plan) ; pas de guidage virage par virage.

## Calcul accéléré (v0.8.1)

- **Préparation en parallèle** : la recherche des points de départ (Overpass) et l'envoi du profil de routage à BRouter se font en même temps, au lieu de l'un après l'autre. Un même profil n'est jamais envoyé deux fois.
- **Préchauffage** : 2,5 s après l'ouverture de l'appli, elle cherche déjà les départs de la zone et envoie le profil. Au clic sur « Générer », le premier calcul démarre tout de suite.
- **Requêtes Overpass doublées** : si un serveur ne répond pas en 3,5 s, le suivant est interrogé en parallèle et le premier qui répond l'emporte.
- **Essayé et abandonné** : trois calculs BRouter en parallèle (le serveur public en refuse davantage, sans gain de temps) et une calibration de la distance avec abandon anticipé (aucun gain mesurable).
- **Limite** : le goulot reste le serveur public brouter.de, lent et variable (en montagne, plusieurs minutes). Un BRouter auto-hébergé, à renseigner dans les Réglages, supprime cette variabilité.

## Calcul : arrêt anticipé et suivi (v0.8.2)

- **Départs sans espoir** : après chaque calcul de BRouter, si le D+ est hors de portée même ramené à la distance minimale (marge de 15 % côté maximum, 40 % côté minimum), le départ est abandonné au lieu de dépenser 5 à 10 appels de plus. Si au moins 8 départs sont dans ce cas et qu'ils font 75 % des essais, la recherche s'arrête et le dit (« trop raides pour le D+ maximum… »). Cela ne produit jamais d'itinéraire hors critères, seulement moins d'essais.
- **Réponses illisibles** (page d'erreur du serveur public, corps coupé) : elles sont relancées comme les autres erreurs passagères, au lieu de brûler un départ. Dans un essai, 78 départs sur 80 avaient été perdus ainsi.
- **Avancement en direct** : « 3 / 8 itinéraires · 4 départs essayés · 1 min 12 s », avec un avertissement « serveur de routage lent (~7 s par calcul) » quand le serveur public met plus de 4 s par appel.
- **Mesures** : le même calcul de 8 itinéraires en Dordogne (37 appels) a pris 6 s quand brouter.de était calme et 147 s quand il était chargé (7,6 s par appel). L'appli ne maîtrise pas cette variation : seul un BRouter auto-hébergé la supprime.

## Recherche insistante et arrière-plan (v0.9)

- **Insistante** (`persist` dans `generateRoutes`) : tant qu'aucun itinéraire ne respecte les critères, la recherche enchaîne des rondes avec de nouveaux départs (reste des parkings, puis points tirés dans la zone), de nouvelles directions et des formes de boucle de plus en plus variées. Les critères ne changent jamais. Elle s'arrête quand le nombre demandé est atteint, quand on appuie sur « Arrêter », ou après 3 h. Pour « Plus d'itinéraires », elle s'arrête aussi si 4 rondes de suite n'apportent rien de neuf. Sans réseau, elle attend son retour au lieu d'abandonner. Les départs repérés comme sans espoir côté D+ ne sont pas retentés, et une ronde sans résultat est suivie d'une pause pour ne pas marteler le serveur public.
- **Arrière-plan (APK)** : un service Android au premier plan (type « synchronisation de données ») avec une notification permanente d'avancement et un verrou anti-veille garde la recherche en vie écran éteint ou dans une autre appli. Notifications ponctuelles pour le premier itinéraire et la fin. À la première recherche, l'appli demande l'autorisation des notifications puis la dispense d'économie d'énergie.
- **Limites** : fermer l'appli depuis les applis récentes arrête la recherche. Dans un navigateur (PWA), la recherche ne continue que tant que l'onglet reste ouvert. Les mesures de réseau en arrière-plan n'ont pas pu être faites sur un téléphone.

## Mise à jour de l'appli (v0.10)

- **Bouton** : Réglages → « Mise à jour de l'appli » → « Vérifier les mises à jour ». S'il existe une version plus récente, « Télécharger et installer » récupère l'APK, vérifie son empreinte SHA-256, puis ouvre l'installateur Android (même signature : la mise à jour s'installe par-dessus, données conservées). La première fois, Android demande d'autoriser Rando Calme à installer des applis.
- **Source** : `dist/version.json` dans le dépôt (versionCode, versionName, notes, SHA-256), à côté de `dist/rando-calme.apk`. Il se génère avec `node tools/release-info.mjs "notes"` après la construction de l'APK. L'adresse est modifiable dans les Réglages si la branche change.
- **Vérification automatique** : au plus toutes les 12 h, l'appli regarde discrètement s'il y a une nouveauté et le signale par un message.
- **Navigateur (PWA)** : le bouton recharge simplement la page avec les derniers fichiers.
- La première installation de cette version se fait à la main : les versions antérieures n'ont pas ce bouton.
