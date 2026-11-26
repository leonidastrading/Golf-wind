# Milham Wind Caddie

A mobile web app for **Milham Park Golf Club** (Kalamazoo, MI) that:

- Uses your phone's **GPS** to detect which hole you're on (or pick a hole manually with ‹ ›).
- Shows distance to the **front / center / back** of the green, or to any layup target you tap on the hole map.
- Pulls **live weather** (temperature, humidity, pressure, wind speed, gusts, direction) from Open-Meteo, falling back to the NWS Kalamazoo airport (KAZO) observation.
- Shows the **wind relative to your shot line** and a **plays-like yardage** with the % added or subtracted, plus crosswind aim and a club suggestion from your own club distances.
- Rotated **satellite hole view** (tee at the bottom, green at top), with big on-map yardages for each leg.
- **Drag the blue ball** to place yourself anywhere on any hole, and **drag the orange ring** (or tap) to set a layup target — the map shows you→target and target→green, like a GPS rangefinder app.
- A **carry column** next to the map: green center, plus front/carry yardages (and plays-like) for every bunker and water hazard ahead of you.

## How the adjustment is calculated

| Factor | Rule |
| --- | --- |
| Headwind | +1% per mph of wind component into you |
| Tailwind | −0.5% per mph of wind component behind you |
| Temperature | vs. a 75°F summer day: air-density effect plus ~1% per 10°F colder for a cold ball / slower swing (hot days help half as much). 42°F with no wind ≈ +8% |
| Humidity | air-density effect vs. 50% RH (humid air is slightly thinner → tiny help) |
| Air pressure | air-density effect vs. normal pressure at the course's elevation |
| Crosswind | ~0.8 yds drift per mph per 150 yds → aim offset |

These are standard rules of thumb; tune the constants at the top of `public/app.js`.

## Project layout

- `public/` — the static site (no build step). `course.json` holds hole lines, greens, tees, fairways and bunkers from OpenStreetMap.
- `scripts/build_course.py` — regenerates `course.json` from OSM.
- `vercel.json` — serves `public/` on Vercel.

Run locally: `python3 -m http.server -d public 8000` (GPS needs HTTPS or localhost).

Data: © OpenStreetMap contributors · Weather: Open-Meteo / NWS · Imagery: Esri World Imagery.
