# Lézarde Design System — « Pierre Blonde & Midi Doré »

Reference design language for **Lézarde** (`Ta pause au soleil`). Every UI component, map overlay, and future feature must follow these tokens, hierarchy rules, and ergonomics invariants.

---

## 1. Palette & Semantic Tokens (`src/index.css`)

| Role | Token | Hex | Usage |
|---|---|---|---|
| Canvas / Glass | `--color-limestone` | `#FAF6EE` | App background, floating overlays (`bg-[#FAF6EE]/94`) |
| Elevated surface | — | `#FFFFFF` | Cards, popovers, embedded resting controls |
| Soft stone | `--color-stone-soft` | `#F3ECE0` | Hover states, neutral spot pills |
| Warm stone | `--color-stone-warm` | `#EAE0CF` | Active soft-ink tint (`bg-[#EAE0CF]`), tab rails, track base |
| Stone border | `--color-stone-deep` | `#DCD0BC` | Secondary button borders (`Maps`, `Plans`, `GPX`) |
| Sun (primary warmth) | `--color-sun` | `#E8921A` | Sunny route lines, sun icons, hero sun CTAs, focus rings |
| Sun glow | `--color-sun-glow` | `#FBBF24` | Sun progress gradients, possible window ticks, live dot |
| Sun tint | `--color-sun-tint` | `#FEF3C7` | Soft active/recommended sun backgrounds |
| Shade / Slate | `--color-shade` | `#4A5D73` | Shaded route lines, overcast/rain/night UI, sunset icon |
| Park / Greenery | `--color-park` | `#4D7C5F` | Park & tree route segments, Fraîcheur mode accents (`#6B9A7C` gradient end) |
| GPS / Live | `--color-gps` | `#2563EB` | User GPS dot, orientation cone, active `Ma position` chip icon |
| Ink | `--color-ink` | `#1F1B16` | Primary text, Tier 1 primary engagement CTAs |
| Muted ink | `--color-ink-muted` | `#5C544B` | Secondary labels, metrics, inactive ticks |

**Strict rule**: Never introduce off-palette accent greens/yellows (e.g., lime `#65A30D`) or raw Unicode emojis in UI markup.

---

## 2. Typography

- **Display (`--font-display`)**: `Fraunces` — wordmark *Lézarde*, walk titles, editorial verdict headlines.
- **UI & Metrics (`--font-sans`)**: `Plus Jakarta Sans` — chips, buttons, timestamps, and numeric readouts with `tabular-nums`.

---

## 3. Three-Tier Visual Hierarchy (DA Rule)

Never let secondary controls visually compete with primary engagement actions:

1. **Tier 1 — Solid Fill (max 1 primary engagement CTA per zone)**
   - **Ink / Expresso (`bg-[#1F1B16] text-[#FAF6EE]`)**: primary walk commitment CTA (`Partir lézarder`, `Partir au frais`, `Partir marcher` — always Expresso even when inspecting another city), `Partir d’ici` in map click menu, active `Stop` filter chip (`Café ×`, exact `h-9` / `36px` matching sibling chips), and the selected item *inside* a popover menu. **Expresso Accent Rule**: all solid `#1F1B16` controls must use crisp `#FAF6EE` (limestone white) for **both text and icons** — never yellow or mint icon tints on black.
   - **Sun (`bg-[#E8921A] text-white`)**: reserved exclusively for the Desktop `SunDock` sunny-day switch CTA (`Auj./Dem. Xh–Yh`) and the active GPS follow lock inside dark `WalkHud`.
   - **Never** use solid fills on the `Soleil | Frais` header switch, `Duration`, `Location`, or `SunDock` micro-buttons.
2. **Tier 2 — Soft Semantic Tint (`bg-<accent>/12..15` + `border-<accent>/35..45` + dark ink/accent text)**
   - Active or recommended secondary states: `Best Window` shortcut (`14h–17h`), `✓ Meilleur` pill matching the active mode (Soft Sun `#FEF3C7`/`#9A5508` in Soleil mode; Soft Park `#4D7C5F/12` in Frais mode), route score pills (`%` sun / `%` shade, or `%` park when `>= 8%` on overcast/rainy days), wind pill when breezy (`>= 20 km/h`), `Accalmie` slate tint.
3. **Tier 3 — Neutral Surface + Colored Icon (`bg-[#FAF6EE]/94` floating or `bg-white/95` embedded, `border-[#1F1B16]/12`, `text-[#1F1B16]`)**
   - Unified resting state for **all** resting filter chips (Location, Duration, `Arrêt`), each led by its own icon, `Maintenant`, `Maps` / `Plans`, `GPX`, collapsed Mobile route summary bar (with Tier 1 Expresso `Partir` action on the right), `CompassButton`, and `TopHud` buttons. The header `[Soleil | Frais]` segmented tabs sit inside a `#EAE0CF/85` rail with crisp `bg-white` active tab (`#1F1B16` ink + semantic Sun/Park icon).

---

## 4. Map & Route Color Encoding

Active routes render in **two stacked layers**, so greenery can be sunny or shaded:
- **Line (top)**: Sun (`#E8921A`) where the walker gets direct sunlight; Shade (`#4A5D73`) in building, tree or terrain shadow, and on overcast/rain/night walks.
- **Base (wider, underneath)**: Greenery (`#6B9A7C`) through parks, gardens, forest tracks or under tree canopy; white on streets. The legend shows it as a green ring.
- **Night**: in 3D the white base turns to dark navy (`#1B2940`) and the line to moonlit slate (`#9DB2CC`), so the route stays readable without glowing.

### 3D City Tones
- **One roof family per district**: frank, warm tiles, blue-grey zinc or slate, with slight variations between neighbours and no stray patches (`harmonizeRoofMaterials`). Walls stay Pierre Blonde, clearly lighter than roofs.
- **Street depth**: narrow streets are darker than squares at any hour (baked sky view, `src/lib/sunEngine/skyView.ts`), kept light enough for street names to stay readable.
- **Trees are always opaque and coloured**: green in summer, golden in autumn, soft olive in winter, never grey.
- **Windows** are tone on tone, only visible up close, and never drawn on spires, domes or landmark towers.
- **Seasons**: the same foliage (`shared/season.ts`) drives the shade used to plan walks.

Desktop keeps a top-right corner stack `[Installer] [Legend] [(i)]` (with `(i)` tucked in the corner, opening downward only on tap/click). Mobile places the discreet visible `[Legend] [(i)]` stack (`Soleil · Parcs · Ombre`, or `Trajet · Parcs` when overcast) at **bottom-left directly above `SunDock`** (opposite `[Recentrer]`, with `(i)` opening upward cleanly), keeping `SunDock` clear and leaving the top under filters free of legend clutter. `RouteCard` mirrors the route split via a bottom-edge composition bar (`4px` unselected / `6px` selected: sun amber `#E8921A` / shade slate `#4A5D73`, with a half-height parks/forests strip `#4D7C5F` across their boundary) alongside concise 1-line metrics (`duration · km · D+ · % vert · % eau`) while spots stay directly on the 3D map. In **Frais / Fraîcheur** mode (`effectivePreference === 'shade'`), active `RouteCard` borders shift from `#E8921A` to `#4D7C5F`.

---

## 5. Component & Ergonomics Standards

- **Primitives & Icons**: `@base-ui/react` for interactive controls (`Tabs`, `Popover`, `Toggle`, `ToggleGroup`, `Slider`, `Dialog`); `@phosphor-icons/react` (`duotone` / `bold` / `fill`) for all icons.
- **Touch Targets**: `h-9` (exact 36px across all chips and split pill triggers) for `FilterChipsBar` chips, `h-8`–`h-9` (32–36px) for `SunDock` header buttons & ticks, `min-h-10`/`min-h-11` (40–44px) for `RouteCard` CTAs.
- **`FilterChipsBar`, Header & Mobile Controls**:
  - **App Mode Switch (`[☀ Soleil | 🌳 Frais]`)**: sits directly inside the header Brand Pill (`Lézarde`) on Mobile and inside the Sidebar Header on Desktop, always interactive regardless of weather.
  - **Desktop (`embedded`, 382px sidebar)**: 2 intentional rows — Row 1 `[Full-width Location / A→B]`; Row 2 `[Duration] · [Arrêt]`. (Clicking the Location field offers `Ma position` directly via `AddressInput`.)
  - **Mobile (`floating`)**: Header Row 1 keeps the `Lézarde · [Soleil | Frais]` pill (plus icon-only `Installer` if installable); Row 2 fits cleanly on one line with 3 chips: `[Location (flex-1 min-w-[116px])] · [Duration] · [Arrêt]`.
  - **Google Maps-style Compass (`CompassButton`)**: hidden when aligned North (`|bearing| <= 1.5°`), appearing automatically in neutral Tier 3 styling (`border-[#1F1B16]/12 bg-[#FAF6EE]/92`) in the top-right map corner (below `[Legend] [(i)]` on Desktop, directly under filters on Mobile) when rotated.
  - **Controls directly above `SunDock`**:
    - **Mobile**: left-aligned `[Legend] [(i)]` (`side="top"`) opposite right-aligned `[Recentrer]`.
    - **Desktop**: `[Recentrer]` pinned at the far right edge above `SunDock` (`bottom-[156px]`).
  - **Native Mobile Drawer (`RouteDeck`)**: no pagination dots and no drag handle pill on `RouteCard`; dragging the map triggers a smooth `250ms` transition into a 2-zone collapsed bar (tap/swipe up left side to expand `activeLoop.title` + concise metrics; 1-tap Expresso `Partir` CTA on the right). Reopening within 6h preserves filter preferences, snaps to live GPS when already granted, defaults to `Maintenant` when currently sunny/daytime, and starts live navigation in 1 tap on `Partir`.
  - Opening the Location popover in `loop` mode clears the start input and focuses it for instant typing (restoring the committed label if closed without selection). Switching to `Point A → B` stays local inside the popover until a destination is actually chosen — never render an empty destination-less A→B screen.
  - On rainy/overcast days (`!canWalkInSun`), routes remain immediately visible with no blocking or stacked weather banner; `SunDock` highlights the sunny alternate day with an amber indicator dot inside `Auj. | Dem.` (plus a Desktop `Dem. Xh–Yh` CTA), and `RouteCard` displays `%` park (`>= 8%`) or no score badge when below 8%.
- **Loop duration**: a notched `Slider` (10, 20, 30, 45 min and 1 h, `shared/loopDuration.ts`) that recomputes routes on release only. Always word it as a trend (`~ 45 min`), never as a limit, with one short hint per notch.
- **Placing points on the map**: pins are never draggable. Mouse: a click opens `MapClickMenu`. Touch: a tap does nothing, a long press (500 ms) moves the start at once, and its toast offers `Plutôt y aller` to make the point the destination instead.
- **`SunDock`**:
  - Flank the slider track with `SunHorizon` icons and their numeric sunrise/sunset times (`8h32`, `17h18`).
  - Top micro-row includes weather icon, clock + green `Maintenant` dot (or icon-only/pill button when scrubbed away), temperature/sky pill with **full** sun compass direction (`Sud-Est`, `Sud-Ouest`, etc.) on both Mobile (`min-[340px]:inline`) and Desktop, `Best Window` shortcut, and the segmented **`[Auj. | Dem.]`** day switcher (no timelapse `Play` button).
  - The temperature/sky pill (`WeatherBadge`) is a `Popover` trigger (hover with a mouse, tap on touch) showing forecast reliability, expected minutes of sun and, when the selected time is now, the latest airport observation. A reliability icon sits just outside the pill on every daytime slot: `CheckCircle` in Park (reliable), `WaveSine` in Shade (medium), `Question` in dark Sun `#9A5508` (uncertain).
  - **Mobile Slim Timeline (`<md`)**: replaces the clickable hourly forecast grid with a passive 5-mark hour scale under the slider. Desktop (`md:`) keeps the full clickable hourly forecast grid.
  - When `isNowActive` is true, display a subtle green live dot beside the clock readout instead of a `Maintenant` button; show the neutral `Maintenant` button only when scrubbed away from current time.
  - Keep `hourSpan` even when `displayStep === 2` so hour ticks align cleanly with the slider track.
- **`WalkHud`**: 2-row layout (Row 1: live semantic dot + status left, `Follow` + `Terminer` right; Row 2: full-width title, remaining metrics, next cue & sunny/shaded sidewalk pill).
