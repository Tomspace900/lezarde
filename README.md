# Lézarde — Ta pause au soleil

Application web progressive (PWA) mobile-first pour trouver **ta pause au soleil** : boucles piétonnes agréables sans impasses ni allers-retours, trajets **Point A → B** au soleil, carte **3D WebGL avec ombres solaires physiques en temps réel**, météo horaire et suivi GPS en direct.

## Identité visuelle

- **Palette « Pierre Blonde & Midi Doré »** : calcaire chaud (`#FAF6EE`), pierre 3D (`#F4EDE1 → #EADFCE → #DDCFBA`), miel ambré (`#E8921A`), ardoise bleutée (`#4A5D73`), vert platane (`#4D7C5F`), encre espresso (`#1F1B16`).
- **Typographie** : **Fraunces** (wordmark et titres des balades) + **Plus Jakarta Sans** (interface et chiffres).
- **Iconographie** : **Phosphor Icons** (`@phosphor-icons/react`, zéro emoji brut) + logo SVG mi-soleil / mi-ombre (`public/icon.svg`).

## Démarrage local

```bash
npm install
npm run build        # Typecheck strict + build Vite + Service Worker PWA
npm start            # Lance le serveur API + PWA sur http://localhost:3456 (tuiles à la volée)
```

Mode développement :

```bash
npm run dev:server   # API TypeScript (tsx watch) sur :3456
npm run dev:web      # Vite sur :5173 (proxy /api -> :3456)
```

> **PWA & GPS sur smartphone :** le Service Worker (`vite-plugin-pwa`), le manifest et les icônes PNG sont intégrés. Hors `localhost`, iOS Safari et Android Chrome exigent une URL **HTTPS** pour l'installation PWA et la géolocalisation.

## Architecture

- **Frontend** : React 19, TypeScript strict, Tailwind CSS v4, **Base UI** (`@base-ui/react`), **Phosphor Icons**, MapLibre GL JS v4 + moteur custom **Three.js WebGL** (`src/lib/webglSunEngine.ts` : streaming incrémental de tuiles 3D `z=15` LoD1/LoD2 S3DB avec fondu radial d'horizon, ombres GPU `PCFShadowMap`, cache LRU GPU de shadow maps, arêtes architecturales, éclairage physique jour / heure dorée / couvert / pluie / nuit).
- **Backend & Déploiement** : Vercel Serverless Functions (`api/*.ts`, Fluid Compute) + serveur local ESM (`server/index.ts`, `server/engine.ts`, `server/buildingTiles.ts`, `server/networkTiles.ts`, `server/tileCache.ts`, `server/geocode.ts`, `server/router.ts`, `server/shadows.ts`, `server/sun.ts`, `server/weather/`), cache multi-niveaux (RAM + Vercel Runtime Cache / disque local).
- **Données mondiales (100 % gratuit, sans clé API)** :
  - **IGN BD TOPO WFS** (France) + **OpenFreeMap MVT** (Monde) + **OSM Simple 3D Buildings** : bâtiments 3D LoD1/LoD2 par tuiles `z=15` à la volée.
  - **IGN LiDAR HD + BD ORTHO infrarouge** (France, WMS-R sans clé) : position, hauteur et couronne de chaque arbre, calculées en arrière-plan puis complétées par les arbres OSM. Ailleurs : arbres OSM et zones boisées.
  - **OpenStreetMap (Overpass multi-miroirs + fallback OpenFreeMap MVT)** : réseau piéton par tuiles `z=14`, places, parcs et arrêts (cafés, restaurants, boulangeries, bars).
  - **BAN + Photon (Komoot)** : géocodage et reverse-géocodage mondial avec scoring unifié.
  - **Open-Meteo (`timezone=auto`)** : météo horaire, fuseau horaire local réel, rayonnement direct et détection des meilleurs créneaux solaires.
  - **OpenFreeMap Positron** : fond de carte vectoriel mondial.

## Roadmap (suivie dans les GitHub Issues)

1. **PWA béton iPhone & Android** (fix zoom input iOS, icônes maskable/opaque, `webglcontextlost`, code-splitting Workbox, Open Graph, aide install iOS).
2. **Architecture Multi-villes / Monde par tuiles & Déploiement Vercel** (Vercel Functions, compartimentation dynamique par tuiles `z=14`, IGN + Overture/OSM S3DB + Photon + cache persistant).
3. **Algorithme Solaire & UX Partage** (progression du soleil pendant la marche, trottoir au soleil, Mode Fraîcheur/Ombre en été, vent, horaires d'ouverture, partage d'URL + Apple Plans + SunDock lever→coucher + Timelapse).
4. **Rendu 3D Nouvelle Génération** (frustum d'ombres dynamique mobile + texel snapping, ruban de trajet 3D depth-aware/X-ray, Web Worker géométrie, shader architectural AO/nuit/ciel).
