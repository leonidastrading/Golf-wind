"""Rebuild public/course.json from OpenStreetMap golf features for Milham Park Golf Club.

Usage:
  curl -o map.json "https://api.openstreetmap.org/api/0.6/map.json?bbox=-85.5760,42.2440,-85.5590,42.2530"
  python3 scripts/build_course.py map.json > public/course.json
"""
import json, math, sys

d = json.load(open(sys.argv[1]))
nodes = {e["id"]: (round(e["lat"], 7), round(e["lon"], 7)) for e in d["elements"] if e["type"] == "node"}
ways = {e["id"]: e for e in d["elements"] if e["type"] == "way"}
feat = {k: [] for k in ("hole", "green", "tee", "fairway", "bunker", "water_hazard")}

def geom(e):
    return [list(nodes[n]) for n in e["nodes"] if n in nodes]

for e in d["elements"]:
    t = e.get("tags", {}); g = t.get("golf")
    if e["type"] == "way" and g in feat:
        feat[g].append({"ref": t.get("ref"), "par": t.get("par"), "g": geom(e)})
    if e["type"] == "relation" and g in feat:
        for m in e["members"]:
            if m["type"] == "way" and m["role"] == "outer" and m["ref"] in ways:
                feat[g].append({"g": geom(ways[m["ref"]])})
    if t.get("natural") == "water" and e["type"] == "way":
        feat["water_hazard"].append({"g": geom(e)})

def cen(p):
    return [sum(x[0] for x in p) / len(p), sum(x[1] for x in p) / len(p)]

def dist(a, b):
    R = 6371000; la = math.radians((a[0] + b[0]) / 2)
    return math.hypot((a[0] - b[0]) * math.pi / 180 * R, (a[1] - b[1]) * math.pi / 180 * R * math.cos(la))

holes = []
for h in sorted(feat["hole"], key=lambda h: int(h["ref"])):
    p = h["g"]
    L = sum(dist(p[i], p[i + 1]) for i in range(len(p) - 1))
    gr = min(feat["green"], key=lambda x: dist(cen(x["g"]), p[-1]))
    holes.append({"n": int(h["ref"]), "par": int(h["par"]), "path": p, "yards": round(L * 1.09361), "green": gr["g"]})

out = {
    "name": "Milham Park Golf Club", "center": [42.2487, -85.5673], "holes": holes,
    "tees": [x["g"] for x in feat["tee"]], "fairways": [x["g"] for x in feat["fairway"]],
    "bunkers": [x["g"] for x in feat["bunker"]], "water": [x["g"] for x in feat["water_hazard"]],
    "greens": [x["g"] for x in feat["green"]],
}
print(json.dumps(out, separators=(",", ":")))
