# Lézarde — Ta pause au soleil

Application web progressive (PWA) mobile-first pour trouver **ta pause au soleil** : boucles piétonnes agréables sans impasses ni allers-retours, trajets **Point A → B** au soleil, carte **3D WebGL avec ombres solaires physiques en temps réel**, météo horaire et suivi GPS en direct.

## Identité visuelle

- **Palette « Pierre Blonde & Midi Doré »** : calcaire chaud (`#FAF6EE`), pierre 3D (`#F4EDE1 → #EADFCE → #DDCFBA`), miel ambré (`#E8921A`), ardoise bleutée (`#4A5D73`), vert platane (`#4D7C5F`), encre espresso (`#1F1B16`).
- **Typographie** : **Fraunces** (wordmark et titres des balades) + **Plus Jakarta Sans** (interface et chiffres).
- **Iconographie** : **Phosphor Icons** (`@phosphor-icons/react`, zéro emoji brut) + logo SVG mi-soleil / mi-ombre (`public/icon.svg`).

## Démarrage local

```bash
npm install
npm run fetch-data   # Télécharge bâtiments IGN BD TOPO + réseau piéton OSM dans data/
npm run enrich:3d    # Fusionne les volumes/toitures OSM Simple 3D Buildings (LoD2)
npm run build        # Typecheck strict + build Vite + Service Worker PWA
npm start            # Lance le serveur API + PWA sur http://localhost:3456
```

Mode développement :

```bash
npm run dev:server   # API TypeScript (tsx watch) sur :3456
npm run dev:web      # Vite sur :5173 (proxy /api -> :3456)
```

> **PWA & GPS sur smartphone :** le Service Worker (`vite-plugin-pwa`), le manifest et les icônes PNG sont intégrés. Hors `localhost`, iOS Safari et Android Chrome exigent une URL **HTTPS** pour l'installation PWA et la géolocalisation.

## Architecture

- **Frontend** : React 19, TypeScript strict, Tailwind CSS v4, **Base UI** (`@base-ui/react`), **Phosphor Icons**, MapLibre GL JS v4 + moteur custom **Three.js WebGL** (`src/lib/webglSunEngine.ts` : géométrie fusionnée LoD1/LoD2 S3DB, ombres GPU `PCFShadowMap`, cache LRU GPU de shadow maps, arêtes architecturales, éclairage physique jour / heure dorée / couvert / pluie / nuit).
- **Backend** : Node TypeScript (`server/index.ts`, `server/router.ts`, `server/shadows.ts`, `server/sun.ts`, `server/weather.ts`), types partagés (`shared/types.ts`).
- **Données (100 % gratuit, sans clé API)** :
  - **IGN BD TOPO WFS** + **OSM Simple 3D Buildings** (`scripts/fetch-bordeaux-data.mjs`, `scripts/enrich-osm-3d.mjs`) : bâtiments 3D LoD1/LoD2 avec vraies flèches et toitures.
  - **OpenStreetMap (Overpass)** : réseau piéton élagué (2-core), places, parcs et arrêts (cafés, restaurants, boulangeries, bars).
  - **Open-Meteo** : météo horaire, rayonnement direct et détection des meilleurs créneaux solaires.
  - **OpenFreeMap Positron** : fond de carte vectoriel mondial.

## Roadmap (suivie dans les GitHub Issues)

1. **PWA béton iPhone & Android** (fix zoom input iOS, icônes maskable/opaque, `webglcontextlost`, code-splitting Workbox, Open Graph, aide install iOS).
2. **Architecture Multi-villes / Monde par tuiles & Déploiement Vercel** (Vercel Functions, compartimentation dynamique par tuiles `z=14`, IGN + Overture/OSM S3DB + Photon + cache persistant).
3. **Algorithme Solaire & UX Partage** (progression du soleil pendant la marche, trottoir au soleil, Mode Fraîcheur/Ombre en été, vent, horaires d'ouverture, partage d'URL + Apple Plans + SunDock lever→coucher + Timelapse).
4. **Rendu 3D Nouvelle Génération** (frustum d'ombres dynamique mobile + texel snapping, ruban de trajet 3D depth-aware/X-ray, Web Worker géométrie, shader architectural AO/nuit/ciel).
