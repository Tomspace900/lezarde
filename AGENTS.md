# AGENTS.md — Lézarde

Project-wide instructions for coding agents working on **Lézarde** (`Ta pause au soleil`).

## 1. Overview & Core Principles

- **What it is**: Mobile-first sunny-walk PWA — pleasant pedestrian loops (no dead-ends/backtracking), sunny Point A → B routes, real-time 3D WebGL solar shadows, hourly weather, and live GPS tracking.
- **100% city-agnostic**: Never hardcode Bordeaux-specific monuments, street names, addresses, or geographic assumptions in app logic, UI copy, or algorithms. Every feature must generalize cleanly to any city or map tile.
- **Public repo privacy**: Never commit personal addresses, home/work coordinates, API keys, tokens, secrets, or generated `data/` files.
- **Roadmap source of truth**: GitHub Issues drive all planned work; keep PRs and changes tightly scoped to the target issue.

## 2. Tech Stack & Project Map

- **Frontend**: React 19, strict TypeScript (`strict`, `noUnusedLocals`, `noUnusedParameters`), Tailwind CSS v4 (`@tailwindcss/vite`), Base UI (`@base-ui/react`), Phosphor Icons (`@phosphor-icons/react`), MapLibre GL JS v4, Three.js, `vite-plugin-pwa`.
- **Backend**: Typed Node ESM server (`tsx`), zero-key public data sources (IGN BD TOPO, OpenStreetMap / Overpass, Open-Meteo, OpenFreeMap).
- **Key paths**:
  - `src/App.tsx`, `src/components/` — Mobile-first React UI and controls
  - `src/lib/webglSunEngine.ts` — Custom Three.js WebGL 3D building & GPU shadow layer mounted in MapLibre
  - `src/index.css` — Tailwind v4 `@theme` design tokens and MapLibre DOM marker styles
  - `server/` — `index.ts` (HTTP/API), `router.ts` (routing), `shadows.ts` (solar shadow engine), `sun.ts` (ephemeris), `weather.ts` (Open-Meteo)
  - `shared/types.ts` — Shared TypeScript contracts between client and server
  - `scripts/` — Data ingestion (`fetch-bordeaux-data.mjs`, `enrich-osm-3d.mjs`) outputting to gitignored `data/`

## 3. Commands

```bash
npm run build        # Strict typecheck (tsc --noEmit) + Vite & PWA production build
npm start            # Run API server + built PWA on http://localhost:3456
npm run dev:server   # Watch-mode TypeScript API server on :3456
npm run dev:web      # Vite dev server on :5173 (proxies /api -> :3456)
npm run fetch-data   # Download IGN BD TOPO buildings + OSM pedestrian graph into data/
npm run enrich:3d    # Merge OSM Simple 3D Buildings (LoD2) volumes/roofs into data/
```

## 4. Design System & UX Invariants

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
2. **Browser verification**: For any UI, layout, or 3D/map change, verify in a real browser across both **Desktop** and **Mobile** viewports with **0 console errors**.
3. **Commit discipline**: Before any commit, run the full cleanup & commit workflow (`/cleanup` then `/commit`). Never commit `data/`, secrets, or personal info.
