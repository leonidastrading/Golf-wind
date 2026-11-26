/* Milham Wind Caddie — GPS hole tracking + weather-adjusted yardages. */
(() => {
  "use strict";

  // ---------- constants / tuning ----------
  const YD = 1.09361; // yards per meter
  const WEATHER_REFRESH_MS = 5 * 60 * 1000;
  const OFF_COURSE_M = 1500; // farther than this from the course => preview mode
  const HOLE_SWITCH_MARGIN_M = 15; // hysteresis for auto hole switching
  // Wind rules of thumb (per mph of wind component along the shot line)
  const HEAD_PCT_PER_MPH = 1.0; // headwind adds ~1% per mph
  const TAIL_PCT_PER_MPH = 0.5; // tailwind subtracts ~0.5% per mph
  const CROSS_DRIFT_YDS = 0.8; // yards of drift per mph of crosswind per 150 yds
  // Ball flight distance changes ~0.65% for each 1% change in air density
  const DENSITY_SENSITIVITY = 0.65;
  // Baseline = an ideal summer day: 75°F, 50% humidity, normal pressure for the course's elevation.
  const REF_TEMP_F = 75;
  const REF_RH = 50;
  // Cold ball / body: on top of thinner-or-thicker air, a cold ball is less lively and you swing slower.
  // ~1% per 10°F below baseline; hot days help only half as much.
  const BALL_PCT_PER_10F_COLD = 1.0;
  const BALL_PCT_PER_10F_HOT = 0.5;

  const DEFAULT_CLUBS = [
    ["Driver", 230], ["3 Wood", 210], ["5 Wood", 195], ["Hybrid", 185], ["4 Iron", 182],
    ["5 Iron", 175], ["6 Iron", 165], ["7 Iron", 155], ["8 Iron", 145],
    ["9 Iron", 135], ["PW", 125], ["GW 1", 112], ["GW 2", 102], ["SW", 92], ["LW", 75],
  ];

  // ---------- state ----------
  const S = {
    course: null,
    hole: 0, // index
    auto: true,
    me: null, // {lat, lon, acc}
    target: null, // custom [lat, lon] or null => auto layup target / green
    pos: null, // position placed by hand on the map, overrides GPS
    rangefinder: null, // yards typed in from a rangefinder; overrides the computed distance
    wx: null,
    clubs: loadClubs(),
    sat: loadPref("sat", true),
  };

  const $ = (id) => document.getElementById(id);

  // ---------- geo helpers ----------
  const rad = (d) => (d * Math.PI) / 180;
  const deg = (r) => (r * 180) / Math.PI;
  function distM(a, b) {
    const R = 6371000;
    const dLat = rad(b[0] - a[0]);
    const dLon = rad(b[1] - a[1]);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[0])) * Math.cos(rad(b[0])) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function bearing(a, b) {
    const y = Math.sin(rad(b[1] - a[1])) * Math.cos(rad(b[0]));
    const x = Math.cos(rad(a[0])) * Math.sin(rad(b[0])) - Math.sin(rad(a[0])) * Math.cos(rad(b[0])) * Math.cos(rad(b[1] - a[1]));
    return (deg(Math.atan2(y, x)) + 360) % 360;
  }
  // local planar projection (meters east/north of origin)
  function toXY(p, o) {
    const R = 6371000;
    return [rad(p[1] - o[1]) * R * Math.cos(rad(o[0])), rad(p[0] - o[0]) * R];
  }
  function fromXY(xy, o) {
    const R = 6371000;
    return [o[0] + deg(xy[1] / R), o[1] + deg(xy[0] / (R * Math.cos(rad(o[0]))))];
  }
  function centroid(poly) {
    let la = 0, lo = 0;
    for (const p of poly) { la += p[0]; lo += p[1]; }
    return [la / poly.length, lo / poly.length];
  }
  function pointInPoly(pt, poly) {
    let inside = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [yi, xi] = poly[i], [yj, xj] = poly[j];
      if ((yi > pt[0]) !== (yj > pt[0]) && pt[1] < ((xj - xi) * (pt[0] - yi)) / (yj - yi) + xi) inside = !inside;
    }
    return inside;
  }
  function distToPath(pt, path) {
    let best = Infinity;
    const o = pt;
    for (let i = 0; i < path.length - 1; i++) {
      const a = toXY(path[i], o), b = toXY(path[i + 1], o);
      const dx = b[0] - a[0], dy = b[1] - a[1];
      const L2 = dx * dx + dy * dy || 1;
      let t = -(a[0] * dx + a[1] * dy) / L2;
      t = Math.max(0, Math.min(1, t));
      best = Math.min(best, Math.hypot(a[0] + t * dx, a[1] + t * dy));
    }
    return best;
  }
  const compass = (d) => ["N", "NNE", "NE", "ENE", "E", "ESE", "SE", "SSE", "S", "SSW", "SW", "WSW", "W", "WNW", "NW", "NNW"][Math.round(d / 22.5) % 16];

  // ---------- physics ----------
  function airDensity(tempF, rh, pHpa) {
    const Tc = ((tempF - 32) * 5) / 9;
    const T = Tc + 273.15;
    const es = 6.1078 * Math.pow(10, (7.5 * Tc) / (Tc + 237.3)); // hPa
    const pv = (rh / 100) * es;
    const pd = pHpa - pv;
    return (pd * 100) / (287.058 * T) + (pv * 100) / (461.495 * T);
  }
  function stdPressureAt(elevM) {
    return 1013.25 * Math.pow(1 - 2.25577e-5 * elevM, 5.25588);
  }

  const pRefFor = (w) => stdPressureAt(w.elev);

  /** Returns adjustment info for a shot of `yards` toward bearing `shotBrg`. */
  function adjust(yards, shotBrg) {
    const w = S.wx;
    if (!w) return null;
    const towards = (w.dir + 180) % 360; // meteorological "from" -> blowing toward
    const rel = rad(towards - shotBrg);
    const along = w.speed * Math.cos(rel); // + tail, - head
    const cross = w.speed * Math.sin(rel); // + pushes ball right
    const windPct = along < 0 ? -along * HEAD_PCT_PER_MPH : -along * TAIL_PCT_PER_MPH;

    // Air density effect, split into its parts (each measured against the summer baseline).
    const pRef = stdPressureAt(w.elev);
    const rhoRef = airDensity(REF_TEMP_F, REF_RH, pRef);
    const dens = (t, rh, p) => DENSITY_SENSITIVITY * (airDensity(t, rh, p) / rhoRef - 1) * 100;
    const airPct = dens(w.temp, w.rh, w.pressure);
    const tempAirPct = dens(w.temp, REF_RH, pRef);
    const humPct = dens(REF_TEMP_F, w.rh, pRef);
    const presPct = airPct - tempAirPct - humPct; // remainder (pressure + interaction)
    const dT = REF_TEMP_F - w.temp; // + when colder than baseline
    const ballPct = dT > 0 ? (dT / 10) * BALL_PCT_PER_10F_COLD : (dT / 10) * BALL_PCT_PER_10F_HOT;
    const tempPct = tempAirPct + ballPct;

    const totalPct = windPct + tempPct + humPct + presPct;
    const plays = yards * (1 + totalPct / 100);
    const drift = cross * CROSS_DRIFT_YDS * (yards / 150);
    return { along, cross, windPct, tempPct, humPct, presPct, totalPct, plays, drift };
  }

  // ---------- data ----------
  async function loadCourse() {
    const r = await fetch("/course.json");
    S.course = await r.json();
    S.course.holes.forEach((h) => {
      h.tee = h.path[0];
      h.pin = centroid(h.green);
    });
  }

  async function loadWeather() {
    const [lat, lon] = S.course.center;
    const url =
      `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
      `&current=temperature_2m,relative_humidity_2m,surface_pressure,wind_speed_10m,wind_direction_10m,wind_gusts_10m,weather_code` +
      `&wind_speed_unit=mph&temperature_unit=fahrenheit&timezone=auto`;
    try {
      const r = await fetch(url);
      if (!r.ok) throw new Error(r.status);
      const j = await r.json();
      const c = j.current;
      S.wx = {
        temp: c.temperature_2m,
        rh: c.relative_humidity_2m,
        pressure: c.surface_pressure,
        speed: c.wind_speed_10m,
        gust: c.wind_gusts_10m,
        dir: c.wind_direction_10m,
        elev: j.elevation ?? 260,
        time: new Date(),
      };
      S.wx.source = "Open-Meteo";
    } catch (e) {
      try {
        S.wx = await loadNwsWeather();
      } catch (e2) {
        $("updated").textContent = "Weather unavailable — retrying soon";
        setTimeout(loadWeather, 30000);
      }
    }
    if (S.wx) {
      $("updated").textContent = `Weather (${S.wx.source}) updated ${S.wx.time.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`;
    }
    render();
  }

  // Fallback: latest observation at Kalamazoo airport (KAZO) from the US National Weather Service.
  async function loadNwsWeather() {
    const r = await fetch("https://api.weather.gov/stations/KAZO/observations/latest", { headers: { Accept: "application/geo+json" } });
    if (!r.ok) throw new Error(r.status);
    const p = (await r.json()).properties;
    const v = (x) => (x && x.value != null ? x.value : null);
    const kmhToMph = (k) => (k == null ? 0 : k / 1.609344);
    const elev = 260;
    const tempC = v(p.temperature);
    const slp = v(p.barometricPressure) ?? v(p.seaLevelPressure);
    if (tempC == null) throw new Error("no temp");
    return {
      temp: (tempC * 9) / 5 + 32,
      rh: v(p.relativeHumidity) ?? 60,
      // NWS gives sea-level-corrected pressure; convert to station pressure at course elevation
      pressure: slp ? (slp / 100) * (stdPressureAt(elev) / 1013.25) : stdPressureAt(elev),
      speed: kmhToMph(v(p.windSpeed)),
      gust: kmhToMph(v(p.windGust) ?? v(p.windSpeed)),
      dir: v(p.windDirection) ?? 0,
      elev,
      time: new Date(),
      source: "NWS KAZO",
    };
  }

  // ---------- GPS ----------
  function startGps() {
    if (!("geolocation" in navigator)) {
      $("gpsStatus").textContent = "GPS not supported — previewing from tee";
      return;
    }
    navigator.geolocation.watchPosition(
      (pos) => {
        S.me = { lat: pos.coords.latitude, lon: pos.coords.longitude, acc: pos.coords.accuracy };
        if (S.auto) autoPickHole();
        render();
      },
      (err) => {
        $("gpsStatus").textContent = err.code === 1 ? "Location blocked — enable it to track your hole" : "GPS unavailable — previewing from tee";
        S.me = null;
        render();
      },
      { enableHighAccuracy: true, maximumAge: 3000, timeout: 20000 }
    );
  }

  function onCourse() {
    return S.me && distM([S.me.lat, S.me.lon], S.course.center) < OFF_COURSE_M;
  }

  function autoPickHole() {
    if (!onCourse()) return;
    const me = [S.me.lat, S.me.lon];
    const holes = S.course.holes;
    // On a green? That decides it.
    const onGreen = holes.findIndex((h) => pointInPoly(me, h.green));
    if (onGreen >= 0) return setHole(onGreen, false);
    const d = holes.map((h) => distToPath(me, h.path));
    let best = 0;
    d.forEach((v, i) => { if (v < d[best]) best = i; });
    if (best !== S.hole && d[best] + HOLE_SWITCH_MARGIN_M < d[S.hole]) setHole(best, false);
  }

  function setHole(i, manual) {
    const n = S.course.holes.length;
    i = ((i % n) + n) % n;
    if (i !== S.hole) { S.target = null; S.pos = null; S.rangefinder = null; }
    S.hole = i;
    if (manual) S.auto = false;
    render();
  }

  // ---------- clubs ----------
  function loadClubs() {
    try {
      const v = JSON.parse(localStorage.getItem("clubs") || "null");
      if (Array.isArray(v) && v.length) {
        // Keep saved distances; add any clubs introduced since (e.g. 4 Iron, GW 2) in bag order.
        const saved = new Map(v.map(([n, d]) => [n === "GW" ? "GW 1" : n, d]));
        const merged = DEFAULT_CLUBS.map(([n, d]) => [n, saved.has(n) ? saved.get(n) : d]);
        for (const [n, d] of saved) if (!merged.some((c) => c[0] === n)) merged.push([n, d]);
        return merged;
      }
    } catch (e) { /* ignore */ }
    return DEFAULT_CLUBS.map((c) => c.slice());
  }
  function loadPref(k, d) {
    try { const v = localStorage.getItem(k); return v == null ? d : v === "1"; } catch (e) { return d; }
  }
  function savePref(k, v) {
    try { localStorage.setItem(k, v ? "1" : "0"); } catch (e) { /* ignore */ }
  }
  function saveClubs() {
    try { localStorage.setItem("clubs", JSON.stringify(S.clubs)); } catch (e) { /* ignore */ }
  }
  function pickClub(yds) {
    const sorted = S.clubs.filter((c) => c[1] > 0).sort((a, b) => a[1] - b[1]);
    if (!sorted.length) return null;
    for (const c of sorted) if (c[1] >= yds - 3) return c;
    return sorted[sorted.length - 1];
  }
  function renderClubs() {
    const box = $("clubs");
    box.innerHTML = "";
    S.clubs.forEach((c, i) => {
      const l = document.createElement("label");
      l.textContent = c[0];
      const inp = document.createElement("input");
      inp.type = "number"; inp.inputMode = "numeric"; inp.value = c[1];
      inp.addEventListener("change", () => { S.clubs[i][1] = Number(inp.value) || 0; saveClubs(); render(); });
      l.appendChild(inp);
      box.appendChild(l);
    });
  }

  // ---------- rendering ----------
  function playerPos(h) {
    if (S.pos) return S.pos;
    return onCourse() ? [S.me.lat, S.me.lon] : h.tee;
  }

  // Hole centerline densified into ~3 m steps (cached per hole).
  function densePath(h) {
    if (h._dense) return h._dense;
    const out = [h.path[0]];
    for (let i = 0; i < h.path.length - 1; i++) {
      const a = h.path[i], b = h.path[i + 1];
      const steps = Math.max(1, Math.ceil(distM(a, b) / 3));
      for (let s = 1; s <= steps; s++) out.push([a[0] + ((b[0] - a[0]) * s) / steps, a[1] + ((b[1] - a[1]) * s) / steps]);
    }
    return (h._dense = out);
  }

  // Default layup target: a point on the centerline ahead of the player (like a GPS app's "middle" ring).
  function autoTarget(h, me) {
    const remaining = distM(me, h.pin) * YD;
    if (remaining <= 260) return h.pin;
    const want = Math.min(250, Math.max(remaining / 2, remaining - 220)) / YD; // meters
    const pts = densePath(h);
    let start = 0, best = Infinity;
    pts.forEach((p, i) => { const d = distM(me, p); if (d < best) { best = d; start = i; } });
    for (let i = start; i < pts.length; i++) {
      if (distM(me, pts[i]) >= want && distM(pts[i], h.pin) < distM(me, h.pin)) return pts[i];
    }
    return h.pin;
  }

  // Bunkers / water along this hole with front + carry distances from the player.
  function hazards(h, me) {
    const c = S.course;
    const list = [];
    const toPinBrg = rad(bearing(me, h.pin));
    const fwd = [Math.sin(toPinBrg), Math.cos(toPinBrg)];
    const pinCarry = distM(me, h.pin);
    const add = (g, kind) => {
      const ctr = centroid(g);
      if (distToPath(ctr, h.path) > 45) return;
      const cxy = toXY(ctr, me);
      const ahead = cxy[0] * fwd[0] + cxy[1] * fwd[1];
      if (ahead < 5 || ahead > pinCarry + 40) return;
      let front = Infinity, carry = 0;
      for (const p of g) { const d = distM(me, p); front = Math.min(front, d); carry = Math.max(carry, d); }
      // side relative to the hole centerline at the nearest point
      const pts = densePath(h);
      let k = 0, bd = Infinity;
      pts.forEach((p, i) => { const d = distM(ctr, p); if (d < bd) { bd = d; k = i; } });
      const a = pts[Math.max(0, k - 1)], b = pts[Math.min(pts.length - 1, k + 1)];
      const ab = toXY(b, a), ac = toXY(ctr, a);
      const cross = ab[0] * ac[1] - ab[1] * ac[0]; // >0 => left
      const greenside = distM(ctr, h.pin) < 40;
      const side = bd < 6 ? "C" : cross > 0 ? "L" : "R";
      const name = `${greenside ? "Greenside " : ""}${side === "C" ? "" : side + " "}${kind}`;
      list.push({ name, front: front * YD, carry: carry * YD, brg: bearing(me, ctr), kind });
    };
    c.bunkers.forEach((g) => add(g, "Bunker"));
    c.water.forEach((g) => add(g, "Water"));
    return list.sort((x, y) => y.carry - x.carry);
  }

  function greenDepth(from, h) {
    // project green vertices onto the line from player to pin to get front/back
    const brg = rad(bearing(from, h.pin));
    const f = [Math.sin(brg), Math.cos(brg)];
    let mn = Infinity, mx = -Infinity;
    for (const p of h.green) {
      const xy = toXY(p, from);
      const t = xy[0] * f[0] + xy[1] * f[1];
      mn = Math.min(mn, t); mx = Math.max(mx, t);
    }
    return { front: mn * YD, back: mx * YD };
  }

  const fmtPct = (p) => `${p >= 0 ? "+" : "−"}${Math.abs(p).toFixed(1)}%`;

  function render() {
    if (!S.course) return;
    const h = S.course.holes[S.hole];
    $("holeNum").textContent = `Hole ${h.n}`;
    $("holePar").textContent = h.par;
    $("holeYds").textContent = h.yards;

    // GPS status
    const ab = $("autoBtn");
    ab.classList.toggle("on", S.auto);
    ab.textContent = S.auto ? "Auto hole: GPS" : "Auto hole: off";
    if (S.me) {
      $("gpsStatus").textContent = onCourse()
        ? `GPS ±${Math.round(S.me.acc * YD)} yds`
        : `${(distM([S.me.lat, S.me.lon], S.course.center) / 1609.34).toFixed(1)} mi from course — showing from tee`;
    }

    const me = playerPos(h);
    const tgt = S.target || autoTarget(h, me);
    const tgtIsPin = tgt === h.pin;
    const gpsYds = distM(me, tgt) * YD;
    const tgtYds = S.rangefinder != null ? S.rangefinder : gpsYds;
    const shotBrg = bearing(me, tgt);

    const rf = S.rangefinder != null;
    $("targetLabel").textContent = rf ? "Rangefinder yds" : tgtIsPin ? "To green center / target" : "To target";
    const di = $("distCenter");
    if (document.activeElement !== di) di.value = Math.round(tgtYds);
    di.classList.toggle("rf", rf);
    $("rfClear").classList.toggle("hidden", !rf);
    $("rfHint").textContent = rf ? `GPS says ${Math.round(gpsYds)}` : "Tap to enter rangefinder yds";
    const gd = greenDepth(me, h);
    $("distFront").textContent = Math.max(0, Math.round(gd.front));
    $("distMid").textContent = Math.round(distM(me, h.pin) * YD);
    $("distBack").textContent = Math.max(0, Math.round(gd.back));
    $("resetTarget").classList.toggle("hidden", !S.target);
    $("gpsPosBtn").classList.toggle("hidden", !S.pos);
    $("posLabel").textContent = S.pos ? "Position: placed on map" : onCourse() ? "Position: GPS" : "Position: tee";
    $("satBtn").classList.toggle("on", S.sat);
    renderHazards(h, me);

    const w = S.wx;
    if (w) {
      $("wSpeed").textContent = `${Math.round(w.speed)} mph`;
      $("wGust").textContent = `${Math.round(w.gust)} mph`;
      $("wDir").textContent = `${compass(w.dir)} ${Math.round(w.dir)}°`;
      $("wTemp").textContent = `${Math.round(w.temp)}°F`;
      $("wHum").textContent = `${Math.round(w.rh)}%`;
      $("wPres").textContent = `${(w.pressure * 0.02953).toFixed(2)} inHg`;

      const a = adjust(tgtYds, shotBrg);
      const rot = ((w.dir + 180 - shotBrg) % 360 + 360) % 360;
      $("windArrow").setAttribute("transform", `rotate(${rot})`);

      let relTxt;
      const absAlong = Math.abs(a.along), absCross = Math.abs(a.cross);
      if (w.speed < 2) relTxt = "Calm";
      else {
        const parts = [];
        if (absAlong >= 1) parts.push(`${Math.round(absAlong)} mph ${a.along < 0 ? "into" : "helping"}`);
        if (absCross >= 1) parts.push(`${Math.round(absCross)} ${a.cross > 0 ? "L→R" : "R→L"}`);
        relTxt = parts.join(" · ") || "Calm";
      }
      $("windRel").textContent = relTxt;

      $("playsLike").textContent = Math.round(a.plays);
      const pe = $("pctTotal");
      pe.textContent = `${fmtPct(a.totalPct)} (${a.plays - tgtYds >= 0 ? "+" : "−"}${Math.abs(Math.round(a.plays - tgtYds))} yds)`;
      pe.className = "pct " + (a.totalPct > 0.05 ? "up" : a.totalPct < -0.05 ? "down" : "");
      const club = pickClub(a.plays);
      $("clubSuggest").textContent = club ? `Club: ${club[0]} (${club[1]})` : "";

      $("bWind").textContent = fmtPct(a.windPct);
      $("bWindTxt").textContent = absAlong < 1 ? "negligible" : `${Math.round(absAlong)} mph ${a.along < 0 ? "headwind" : "tailwind"}`;
      $("bTemp").textContent = fmtPct(a.tempPct);
      $("bTempTxt").textContent = `${Math.round(w.temp)}°F vs ${REF_TEMP_F}°F — air density + ball/body`;
      $("bHum").textContent = fmtPct(a.humPct);
      $("bHumTxt").textContent = `${Math.round(w.rh)}% vs ${REF_RH}% (humid air is thinner)`;
      $("bPres").textContent = fmtPct(a.presPct);
      $("bPresTxt").textContent = `${(w.pressure * 0.02953).toFixed(2)} vs ${(pRefFor(w) * 0.02953).toFixed(2)} inHg normal here`;
      $("bTotal").textContent = `${fmtPct(a.totalPct)} → ${Math.round(a.plays)} yds`;
      const dr = Math.abs(a.drift);
      $("aimTxt").textContent = dr < 2
        ? "Crosswind: minimal — aim at target."
        : `Crosswind ${Math.round(absCross)} mph ${a.cross > 0 ? "left→right" : "right→left"}: aim about ${Math.round(dr)} yds ${a.cross > 0 ? "left" : "right"} of target.`;
    }

    drawHole(h, me, tgt);
  }

  function renderHazards(h, me) {
    const box = $("hazards");
    const rows = [[`Green center`, distM(me, h.pin) * YD, null, bearing(me, h.pin), true]]
      .concat(hazards(h, me).map((z) => [z.name, z.carry, z.front, z.brg, false]));
    box.innerHTML = rows.map(([name, carry, front, brg, isGreen]) => {
      const a = S.wx ? adjust(carry, brg) : null;
      const pl = a ? `<span class="hz-pl">plays ${Math.round(a.plays)}</span>` : "";
      const fr = front != null ? `<span class="hz-front">front ${Math.round(front)}</span>` : "";
      return `<div class="hz${isGreen ? " hz-green" : ""}"><div class="hz-name">${name}${isGreen ? "" : " carry"}</div>` +
        `<div class="hz-sub">${fr}${pl}</div><div class="hz-num">${Math.round(carry)}</div></div>`;
    }).join("");
  }

  // ---------- hole map (SVG, rotated so the hole plays "up") ----------
  let view = null; // {origin, f, r}
  function drawHole(h, me, tgt) {
    const svg = $("holeSvg");
    const origin = h.tee;
    const b = rad(bearing(h.tee, h.pin));
    const f = [Math.sin(b), Math.cos(b)]; // forward (east, north)
    const r = [Math.cos(b), -Math.sin(b)]; // right
    const proj = (p) => {
      const xy = toXY(p, origin);
      return [xy[0] * r[0] + xy[1] * r[1], -(xy[0] * f[0] + xy[1] * f[1])];
    };
    view = { origin, f, r };

    // bounds: hole path + green + player (if near)
    const pts = h.path.concat(h.green).map(proj);
    const meP = proj(me);
    // only a real GPS fix widens the view; a position placed by hand stays inside the hole view
    if (!S.pos && distToPath(me, h.path) < 250) pts.push(meP);
    let minX = Math.min(...pts.map((p) => p[0])), maxX = Math.max(...pts.map((p) => p[0]));
    let minY = Math.min(...pts.map((p) => p[1])), maxY = Math.max(...pts.map((p) => p[1]));
    const len = maxY - minY;
    const halfW = Math.max(len * 0.33, (maxX - minX) / 2 + 30, 60);
    const cx = (minX + maxX) / 2;
    minX = cx - halfW; maxX = cx + halfW;
    minY -= 25; maxY += 25;
    svg.setAttribute("viewBox", `${minX} ${minY} ${maxX - minX} ${maxY - minY}`);
    const k = (maxY - minY) / 500; // scale for strokes/labels

    let s = "";
    if (S.sat) s += satTiles(proj, minX, minY, maxX, maxY, origin);
    const poly = (g, cls) => `<polygon class="${cls}" points="${g.map(proj).map((p) => p.join(",")).join(" ")}"/>`;
    const near = (g) => distM(centroid(g), centroid([h.tee, h.pin])) < len * 1.2 + 200;
    const c = S.course;
    if (!S.sat) s += c.fairways.filter(near).map((g) => poly(g, "fair")).join("");
    if (!S.sat) {
      s += c.water.filter(near).map((g) => poly(g, "water")).join("");
      s += c.greens.filter((g) => g !== h.green && near(g)).map((g) => poly(g, "bgrn")).join("");
      s += poly(h.green, "grn");
      s += c.tees.filter(near).map((g) => poly(g, "tee")).join("");
      s += c.bunkers.filter(near).map((g) => poly(g, "bunk")).join("");
    } else {
      s += poly(h.green, "grn-outline").replace("<polygon", `<polygon style="stroke-width:${2 * k}"`);
    }
    s += `<polyline class="path" style="stroke-width:${1.2 * k}" points="${h.path.map(proj).map((p) => p.join(",")).join(" ")}"/>`;

    const tP = proj(tgt);
    const pinP = proj(h.pin);
    const tgtIsPin = tgt === h.pin;
    const leg = (a, b, yds) => {
      s += `<line class="shot" style="stroke-width:${1.8 * k}" x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}"/>`;
      if (Math.hypot(b[0] - a[0], b[1] - a[1]) < 45 * k) return;
      const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
      s += `<text class="leg" text-anchor="middle" dominant-baseline="middle" style="font-size:${30 * k}px;stroke-width:${5 * k}" x="${mx}" y="${my}">${Math.round(yds)}</text>`;
    };
    leg(meP, tP, distM(me, tgt) * YD);
    if (!tgtIsPin) leg(tP, pinP, distM(tgt, h.pin) * YD);

    // flag
    s += `<line class="flag" style="stroke-width:${1.5 * k}" x1="${pinP[0]}" y1="${pinP[1]}" x2="${pinP[0]}" y2="${pinP[1] - 18 * k}"/>`;
    s += `<polygon class="flagc" points="${pinP[0]},${pinP[1] - 18 * k} ${pinP[0] + 11 * k},${pinP[1] - 14.5 * k} ${pinP[0]},${pinP[1] - 11 * k}"/>`;

    // target ring (draggable)
    {
      s += `<circle class="tgt-outer" style="stroke-width:${3 * k}" cx="${tP[0]}" cy="${tP[1]}" r="${17 * k}"/>`;
      s += `<circle class="tgt" style="stroke-width:${2.5 * k}" cx="${tP[0]}" cy="${tP[1]}" r="${13 * k}"/>`;
      s += `<circle fill="#000" cx="${tP[0]}" cy="${tP[1]}" r="${1.6 * k}"/>`;
    }

    // player / ball (draggable)
    s += `<circle class="me" style="stroke-width:${2.5 * k}" cx="${meP[0]}" cy="${meP[1]}" r="${8 * k}"/>`;
    view.k = k;
    view.meP = meP;
    view.tP = tP;
    view.bounds = [minX, minY, maxX, maxY];

    // wind arrow in map corner
    if (S.wx && S.wx.speed >= 1) {
      const rot = ((S.wx.dir + 180 - deg(b)) % 360 + 360) % 360;
      windFx.set(rot, S.wx.speed, S.wx.gust);
      const ax = maxX - 28 * k, ay = minY + 34 * k;
      s += `<g transform="translate(${ax},${ay}) rotate(${rot}) scale(${k})">
        <circle r="22" fill="rgba(0,0,0,.45)"/>
        <line x1="0" y1="14" x2="0" y2="-8" stroke="#ffd24a" stroke-width="4" stroke-linecap="round"/>
        <polygon points="0,-17 -7,-6 7,-6" fill="#ffd24a"/></g>`;
      s += `<text class="lbl" text-anchor="middle" style="font-size:${12 * k}px;stroke-width:${3 * k}" x="${ax}" y="${ay + 38 * k}">${Math.round(S.wx.speed)} mph</text>`;
    }
    if (!S.wx || S.wx.speed < 1) windFx.set(0, 0, 0);
    svg.innerHTML = s;
  }

  // ---------- animated wind streaks over the hole map (only when wind > 10 mph) ----------
  const WIND_FX_MIN_MPH = 10;
  const windFx = (() => {
    const cv = document.getElementById("windFx");
    const ctx = cv.getContext("2d");
    const reduce = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let angle = 0, speed = 0, gust = 0, running = false, visible = true, parts = [], w = 0, h = 0, dpr = 1, t0 = 0;

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      const r = cv.getBoundingClientRect();
      w = r.width; h = r.height;
      cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    function spawn(p, anywhere) {
      p.x = Math.random() * w; p.y = Math.random() * h;
      p.life = 0; p.max = 100 + Math.random() * 120; // frames
      p.k = 0.75 + Math.random() * 0.5; // per-streak speed variation
      if (!anywhere) p.life = 0;
      return p;
    }
    function frame(ts) {
      if (!running) return;
      requestAnimationFrame(frame);
      if (!visible || document.hidden) return;
      const dt = Math.min(3, t0 ? (ts - t0) / 16.7 : 1); t0 = ts;
      if (!w) resize();
      ctx.clearRect(0, 0, w, h);
      // direction of travel in screen space: 0° = up the hole
      const ux = Math.sin(rad(angle)), uy = -Math.cos(rad(angle));
      // gusty pulse between average wind and gusts
      const pulse = speed + (Math.max(gust, speed) - speed) * (0.5 + 0.5 * Math.sin(ts / 900));
      const base = 0.11 * pulse; // px per frame per mph-ish
      ctx.lineCap = "round";
      for (const p of parts) {
        const v = base * p.k * dt;
        p.x += ux * v; p.y += uy * v; p.life += dt;
        if (p.life > p.max || p.x < -40 || p.x > w + 40 || p.y < -40 || p.y > h + 40) { spawn(p); continue; }
        const fade = Math.min(1, p.life / 15, (p.max - p.life) / 15);
        const len = 8 + base * p.k * 14;
        ctx.strokeStyle = `rgba(150,205,255,${(0.55 * fade).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.beginPath();
        ctx.moveTo(p.x - ux * len, p.y - uy * len);
        ctx.lineTo(p.x, p.y);
        ctx.stroke();
      }
    }
    function start() {
      if (running) return;
      resize();
      const n = Math.min(170, Math.round((w * h) / 2600 + speed * 2));
      parts = Array.from({ length: n }, () => { const p = spawn({}); p.life = Math.random() * p.max; return p; });
      running = true; t0 = 0;
      cv.classList.add("on");
      requestAnimationFrame(frame);
    }
    function stop() {
      running = false;
      cv.classList.remove("on");
      ctx.clearRect(0, 0, w, h);
    }
    window.addEventListener("resize", () => { if (running) { resize(); } });
    if ("IntersectionObserver" in window) {
      new IntersectionObserver((es) => { visible = es[0].isIntersecting; }).observe(cv);
    }
    return {
      set(rot, mph, gustMph) {
        angle = rot; speed = mph; gust = gustMph || mph;
        if (!reduce && mph > WIND_FX_MIN_MPH) start(); else stop();
      },
    };
  })();

  // Esri World Imagery tiles placed into the rotated SVG via an affine transform per tile.
  function satTiles(proj, minX, minY, maxX, maxY, origin) {
    const z = 18;
    const n = 2 ** z;
    const tileX = (lon) => ((lon + 180) / 360) * n;
    const tileY = (lat) => ((1 - Math.log(Math.tan(rad(lat)) + 1 / Math.cos(rad(lat))) / Math.PI) / 2) * n;
    const tLon = (x) => (x / n) * 360 - 180;
    const tLat = (y) => deg(Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n))));
    // lat/lon of the 4 viewBox corners -> tile range
    const { f, r } = view;
    const corners = [[minX, minY], [maxX, minY], [minX, maxY], [maxX, maxY]].map(([x, y]) =>
      fromXY([x * r[0] - y * f[0], x * r[1] - y * f[1]], origin));
    const xs = corners.map((c) => tileX(c[1])), ys = corners.map((c) => tileY(c[0]));
    const x0 = Math.floor(Math.min(...xs)), x1 = Math.floor(Math.max(...xs));
    const y0 = Math.floor(Math.min(...ys)), y1 = Math.floor(Math.max(...ys));
    if ((x1 - x0 + 1) * (y1 - y0 + 1) > 80) return "";
    let out = "";
    for (let x = x0; x <= x1; x++) {
      for (let y = y0; y <= y1; y++) {
        const nw = proj([tLat(y), tLon(x)]), ne = proj([tLat(y), tLon(x + 1)]), sw = proj([tLat(y + 1), tLon(x)]);
        const m = [ne[0] - nw[0], ne[1] - nw[1], sw[0] - nw[0], sw[1] - nw[1], nw[0], nw[1]].map((v) => v.toFixed(3)).join(" ");
        out += `<image href="https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}" x="0" y="0" width="1.004" height="1.004" preserveAspectRatio="none" transform="matrix(${m})"/>`;
      }
    }
    return out;
  }

  // ---------- map interaction: drag the ball or the target ring, tap to move the target ----------
  function svgPoint(ev) {
    const svg = $("holeSvg");
    const pt = svg.createSVGPoint();
    pt.x = ev.clientX; pt.y = ev.clientY;
    const loc = pt.matrixTransform(svg.getScreenCTM().inverse());
    const [minX, minY, maxX, maxY] = view.bounds;
    return { x: Math.min(maxX, Math.max(minX, loc.x)), y: Math.min(maxY, Math.max(minY, loc.y)) };
  }
  function svgToLatLon(loc) {
    const { f, r, origin } = view;
    // invert projection: x = xy·r, -y = xy·f  =>  xy = x*r + (-y)*f
    return fromXY([loc.x * r[0] - loc.y * f[0], loc.x * r[1] - loc.y * f[1]], origin);
  }

  let drag = null; // {what: "me"|"tgt"|"tap", x0, y0, moved}
  // Which handle (if any) is under a screen point: "me", "tgt" or "tap".
  function hitTest(pt) {
    if (!view || !view.bounds) return null;
    const loc = svgPoint(pt);
    const hit = 26 * view.k;
    const dMe = Math.hypot(loc.x - view.meP[0], loc.y - view.meP[1]);
    const dT = Math.hypot(loc.x - view.tP[0], loc.y - view.tP[1]);
    if (dMe < hit && dMe <= dT) return "me";
    if (dT < hit) return "tgt";
    return "tap";
  }
  function onPointerDown(ev) {
    const what = hitTest(ev);
    if (!what) return;
    drag = { what, x0: ev.clientX, y0: ev.clientY, moved: false, id: ev.pointerId };
    // Only capture the finger when it grabbed the ball or ring; otherwise let the page scroll.
    if (what !== "tap") $("holeSvg").setPointerCapture(ev.pointerId);
  }
  // iOS: block page scrolling only for touches that start on the ball or the ring.
  function onTouchStart(ev) {
    if (ev.touches.length === 1 && hitTest(ev.touches[0]) !== "tap" && hitTest(ev.touches[0])) ev.preventDefault();
  }
  function onTouchMove(ev) {
    if (drag && drag.what !== "tap") ev.preventDefault();
  }
  function onPointerMove(ev) {
    if (!drag || ev.pointerId !== drag.id) return;
    if (!drag.moved && Math.hypot(ev.clientX - drag.x0, ev.clientY - drag.y0) < 6) return;
    drag.moved = true;
    if (drag.what === "tap") return;
    const ll = svgToLatLon(svgPoint(ev));
    if (drag.what === "me") S.pos = ll; else S.target = ll;
    S.rangefinder = null;
    scheduleRender();
  }
  function onPointerUp(ev) {
    if (!drag || ev.pointerId !== drag.id) return;
    if (!drag.moved && drag.what === "tap") { S.target = svgToLatLon(svgPoint(ev)); S.rangefinder = null; }
    drag = null;
    render();
  }
  let rafPending = false;
  function scheduleRender() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => { rafPending = false; render(); });
  }

  // ---------- init ----------
  async function init() {
    $("prev").addEventListener("click", () => setHole(S.hole - 1, true));
    $("next").addEventListener("click", () => setHole(S.hole + 1, true));
    $("autoBtn").addEventListener("click", () => { S.auto = !S.auto; if (S.auto && S.me) autoPickHole(); render(); });
    $("resetTarget").addEventListener("click", () => { S.target = null; S.rangefinder = null; render(); });
    // Rangefinder override: type a yardage into the big number.
    const di = $("distCenter");
    di.addEventListener("focus", () => di.select());
    di.addEventListener("input", () => {
      di.value = di.value.replace(/\D/g, "").slice(0, 3);
      const n = parseInt(di.value, 10);
      S.rangefinder = n > 0 ? n : null;
      render();
    });
    di.addEventListener("keydown", (e) => { if (e.key === "Enter") di.blur(); });
    di.addEventListener("blur", () => render());
    $("rfClear").addEventListener("click", () => { S.rangefinder = null; render(); });
    $("gpsPosBtn").addEventListener("click", () => { S.pos = null; S.target = null; render(); });
    const svg = $("holeSvg");
    svg.addEventListener("pointerdown", onPointerDown);
    svg.addEventListener("pointermove", onPointerMove);
    svg.addEventListener("pointerup", onPointerUp);
    svg.addEventListener("pointercancel", () => { drag = null; });
    svg.addEventListener("touchstart", onTouchStart, { passive: false });
    svg.addEventListener("touchmove", onTouchMove, { passive: false });
    $("satBtn").addEventListener("click", () => { S.sat = !S.sat; savePref("sat", S.sat); render(); });
    renderClubs();
    await loadCourse();
    render();
    startGps();
    loadWeather();
    setInterval(loadWeather, WEATHER_REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden && (!S.wx || Date.now() - S.wx.time > 60000)) loadWeather();
    });
  }
  init();
})();
