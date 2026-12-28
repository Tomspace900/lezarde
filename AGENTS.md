# AGENTS.md — Lézarde

Project-wide instructions for coding agents working on **Lézarde** (`Ta pause au soleil`).

## 1. Overview & Core Principles

- **What it is**: Mobile-first sunny-walk PWA — pleasant pedestrian loops (no dead-ends/backtracking), sunny Point A → B routes, real-time 3D WebGL solar shadows, hourly weather, and live GPS tracking.
- **100% city-agnostic**: Never hardcode Bordeaux-specific monuments, street names, addresses, or geographic assumptions in app logic, UI copy, or algorithms. Every feature must generalize cleanly to any city or map tile.
- **Public repo privacy**: Never commit personal addresses, home/work coordinates, API keys, tokens, secrets, or generated `data/` files.
- **Roadmap source of truth**: GitHub Issues drive all planned work; keep PRs and changes tightly scoped to the target issue.

## 2. Tech Stack & Project Map

- **Frontend**: React 19, strict TypeScript (`strict`, `noUnusedLocals`, `noUnusedParameters`), Tailwind CSS v4 (`@tailwindcss/vite`), Base UI (`@base-ui/react`), Phosphor Icons (`@phosphor-icons/react`), MapLibre GL JS v4, Three.js, `vite-plugin-pwa`.
- **Backend**: Typed Node ESM server (`tsx`) & Vercel Serverless Functions (`Fluid Compute`), zero-key public data sources (IGN BD TOPO, OpenFreeMap MVT, OpenStreetMap / Overpass, BAN, Photon Komoot, Open-Meteo).
- **Key paths**:
  - `src/App.tsx`, `src/components/` — Mobile-first React UI (`WalkMap.tsx`, `AddressInput.tsx`, `FilterChipsBar.tsx`, `SunDock.tsx`, `RouteDeck.tsx`, `RouteCard.tsx`, `TopHud.tsx`, `MapClickMenu.tsx`)
  - `src/lib/webglSunEngine.ts`, `src/lib/tileMath.ts` — Custom Three.js WebGL 3D building (`z=15` GPU pool) & GPU shadow layer mounted in MapLibre
  - `src/index.css` — Tailwind v4 `@theme` design tokens and MapLibre DOM marker styles
  - `api/` — Thin Vercel Serverless Function entrypoints (`config.ts`, `weather.ts`, `geocode.ts`, `reverse.ts`, `buildings.ts`, `routes.ts`)
  - `server/` — `engine.ts` (shared Web Standard API handlers), `index.ts` (local HTTP server), `tiles.ts`, `tileCache.ts` (multi-tier LRU + Vercel Runtime Cache / disk), `buildingTiles.ts` (`z=15` IGN + OpenFreeMap + S3DB), `ignRasters.ts` + `lidarTrees.ts` + `facades.ts` (IGN LiDAR trees, roof & façade tones), `networkTiles.ts` (`z=14` Overpass + OpenFreeMap fallback), `overpass.ts`, `geocode.ts`, `router.ts` (`WalkRouter`), `shadows.ts`, `sun.ts`, `weather/` (multi-model fusion, live-observation nowcast; rescore any weight change with `scripts/weather-backtest.ts`)
  - `shared/types.ts` — Shared TypeScript contracts between client and server; `shared/roofSurface.ts` & `shared/season.ts` — roof slopes and foliage used by both the walk planner and the 3D map (keep `tests/shadowParity.test.ts` green)
  - `vercel.json` — Vercel Fluid Compute, `cdg1` region, PWA headers & SPA routing

## 3. Commands & Deployment Workflow

```bash
npm run build        # Strict typecheck (tsc --noEmit) + Vite & PWA production build
npm test             # Unit tests (node:test via tsx)
npm start            # Run API server + built PWA on http://localhost:3456 (on-demand tiles)
npm run dev:server   # Watch-mode TypeScript API server on :3456
npm run dev:web      # Vite dev server on :5173 (proxies /api -> :3456)
```

- **Local verification only**: Always run and test changes locally via `npm start` (or `npm run dev:server` + `npm run dev:web`).
- **Never deploy to Vercel manually**: Do **not** run `vercel`, `vercel deploy`, or `vercel --prod` from the CLI. Work proceeds as a sequence of issue-scoped commits on `main`; pushing `main` to GitHub triggers the Vercel production deployment automatically.

## 4. Design System & UX Invariants

- **Design system**: Follow [DESIGN_SYSTEM.md](./DESIGN_SYSTEM.md) for the 3-tier visual hierarchy (Solid CTA / Soft Semantic Tint / Neutral Surface), two-layer route encoding (sun / shade over greenery), and responsive `FilterChipsBar` / `SunDock` / `WalkHud` rules.
- **Brand & tone**: **Lézarde — Ta pause au soleil**. Warm, natural French UI copy; smartphone-first touch targets and ergonomics (avoid iOS input zoom, respect safe areas and `100dvh`).
- **Palette « Pierre Blonde & Midi Doré »** (`src/index.css`):
  - Limestone canvas `#FAF6EE`, elevated card/sheet `#FFFFFF`
  - Sun `#E8921A`, Shade `#4A5D73`, Park `#4D7C5F`, Ink `#1F1B16`
- **Typography**: **Fraunces** (`--font-display`) for the wordmark and walk titles; **Plus Jakarta Sans** (`--font-sans`) for UI labels, controls, and numeric readouts.
- **Components & icons**:
  - Use **Base UI** (`@base-ui/react`) primitives for interactive controls (dialogs, popovers, sliders, switches, toggles, tabs).
  - Use **Phosphor Icons** (`@phosphor-icons/react`) for all iconography — **never use raw Unicode emojis** in the UI.

## 5. Engineering & Performance Invariants

- **Static 3D geometry on time scrub**: Never rebuild 3D building meshes or jump/reset the camera when the user changes time or date; only update sun/light uniforms, shadow maps, and sky/lighting parameters.
- **Caching & GPU state**: Preserve the GPU shadow-map LRU cache in `src/lib/webglSunEngine.ts` and route LRU caching on the server. Always cleanly reset/restore WebGL state at the end of Three.js render passes so MapLibre renders without visual artifacts.
- **Mobile 60fps & bundle hygiene**: Avoid main-thread stalls during pan/zoom/scrub, keep chunks lean for PWA precaching, and handle `webglcontextlost` gracefully.
- **Input validation & XSS safety**: Validate and bound all untrusted query/body parameters in `server/`. Never interpolate untrusted strings into raw `innerHTML` for MapLibre DOM markers or popups — use `textContent` / DOM creation or strict sanitization.

## 6. Definition of Done

1. **Clean build**: `npm run build` (`tsc --noEmit && vite build`) passes with 0 errors and 0 TypeScript warnings.
2. **Local browser verification**: For any UI, layout, or 3D/map change, verify locally against the local server in a real browser across both **Desktop** and **Mobile** viewports with **0 console errors**.
3. **Commit & deploy discipline**: Before any commit, run `/cleanup` then `/commit`. Never commit `data/`, secrets, or personal info, and never run manual Vercel CLI deploys — pushing `main` triggers deployment.
