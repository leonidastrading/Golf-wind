# Milham Wind Caddie

A mobile web app for **Milham Park Golf Club** (Kalamazoo, MI) that:

- Uses your phone's **GPS** to detect which hole you're on (or pick a hole manually with ‹ ›).
- Shows distance to the **front / center / back** of the green, or to any layup target you tap on the hole map.
- Pulls **live weather** (temperature, humidity, pressure, wind speed, gusts, direction) from Open-Meteo, falling back to the NWS Kalamazoo airport (KAZO) observation.
- Shows the **wind relative to your shot line** and a **plays-like yardage** with the % added or subtracted, plus crosswind aim and a club suggestion from your own club distances.
- Rotated **satellite hole view** (tee at the bottom, green at top).

## How the adjustment is calculated

| Factor | Rule |
| --- | --- |
| Headwind | +1% per mph of wind component into you |
| Tailwind | −0.5% per mph of wind component behind you |
| Air density | 0.65 × % change in air density vs. a 70°F, 50% RH, standard-pressure day at the course's elevation (cold / dry / high-pressure air → plays longer) |
| Crosswind | ~0.8 yds drift per mph per 150 yds → aim offset |

These are standard rules of thumb; tune the constants at the top of `public/app.js`.

## Project layout

- `public/` — the static site (no build step). `course.json` holds hole lines, greens, tees, fairways and bunkers from OpenStreetMap.
- `scripts/build_course.py` — regenerates `course.json` from OSM.
- `vercel.json` — serves `public/` on Vercel.

Run locally: `python3 -m http.server -d public 8000` (GPS needs HTTPS or localhost).

Data: © OpenStreetMap contributors · Weather: Open-Meteo / NWS · Imagery: Esri World Imagery.
