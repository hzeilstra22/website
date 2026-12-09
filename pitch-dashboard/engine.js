/* Pitch-calling engine: runs the pre-pitch MLP in the browser and turns its outcome probabilities into calls.
 * Mirrors pitch_reccomendation.ipynb (sections 3a, 3c, 3d): score every pitch type at every location, value each
 * outcome in runs for the count and base-out state, read each (pitch, zone) call at the pitcher's own aim point,
 * keep zones he actually uses, and compare the best call with his usual call.
 * Data: model.js and data.js (window.PITCH_MODEL / PITCH_DATA), written by Module_7/export_dashboard.py. No dependencies; works in any JS engine.
 */
(function (root) {
  'use strict';

  var ZONES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 11, 12, 13, 14];
  var GROUPS = [
    { key: 'called', label: 'Called strike', classes: ['called_strike'] },
    { key: 'whiff', label: 'Whiff', classes: ['whiff'] },
    { key: 'foul', label: 'Foul', classes: ['foul'] },
    { key: 'weak', label: 'Weak contact', classes: ['weak', 'topped', 'under'] },
    { key: 'ball', label: 'Ball', classes: ['ball'] },
    { key: 'damage', label: 'Damaging contact', classes: ['flare_burner', 'solid', 'barrel'] }
  ];
  var LOCATION = ['plate_x', 'plate_z', 'in_zone', 'abs_plate_x', 'zone_height', 'zone_dist_z'];
  var STATE = ['balls', 'strikes', 'outs_when_up', 'on_1b', 'on_2b', 'on_3b'];
  var GRID = { x0: -1.5, x1: 1.5, z0: 0.5, z1: 4.5, step: 0.1 };   // heat-map grid (ft, catcher's view)
  var ROBUST_SD = 0.5;                                              // "realistic command" check: half-foot miss

  // ---- base64 -> Float32Array (little-endian), without atob so it also runs outside browsers ----
  var B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  function b64f32(s) {
    var lookup = new Uint8Array(128), i;
    for (i = 0; i < B64.length; i++) lookup[B64.charCodeAt(i)] = i;
    var pad = s.charAt(s.length - 1) === '=' ? (s.charAt(s.length - 2) === '=' ? 2 : 1) : 0;
    var n = (s.length / 4) * 3 - pad, bytes = new Uint8Array(n), p = 0;
    for (i = 0; i < s.length; i += 4) {
      var v = (lookup[s.charCodeAt(i)] << 18) | (lookup[s.charCodeAt(i + 1)] << 12) |
              (lookup[s.charCodeAt(i + 2)] << 6) | lookup[s.charCodeAt(i + 3)];
      if (p < n) bytes[p++] = (v >> 16) & 255;
      if (p < n) bytes[p++] = (v >> 8) & 255;
      if (p < n) bytes[p++] = v & 255;
    }
    var view = new DataView(bytes.buffer), out = new Float32Array(n / 4);
    for (i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
    return out;
  }

  // ---- The model ----
  function Model(json) {
    this.classes = json.classes;
    this.numeric = json.numeric;
    this.mean = json.scaler_mean;
    this.scale = json.scaler_scale;
    this.pitchCats = json.pitch_categories;
    this.standCats = json.stand_categories;
    this.nIn = this.numeric.length + this.pitchCats.length + this.standCats.length;
    this.layers = json.layers.map(function (l) {
      return { nIn: l.in, nOut: l.out, act: l.act, W: b64f32(l.W), b: b64f32(l.b) };
    });
    if (this.layers[0].nIn !== this.nIn) throw new Error('model input size ' + this.layers[0].nIn + ' != ' + this.nIn);
    this.rv = json.rv_table;          // [class][count][base-out state]
    this.sitAvg = json.sit_avg;       // [count][base-out state]: average run value of a pitch there
    this.locIdx = LOCATION.map(function (f) { return this.numeric.indexOf(f); }, this);
    var nOut = this.layers[this.layers.length - 1].nOut;
    // scratch buffers
    this._a = this.layers.map(function (l) { return new Float32Array(l.nOut); });
    this.nClasses = nOut;
    this.groupIdx = GROUPS.map(function (g) {
      return g.classes.map(function (c) { return this.classes.indexOf(c); }, this);
    }, this);
  }

  function silu(x) { return x / (1 + Math.exp(-x)); }

  /* Everything that doesn't depend on location, folded into layer 1's pre-activation. */
  Model.prototype.prepare = function (matchup, pitch, state) {
    var x = new Float32Array(this.nIn), i, f, v;
    for (i = 0; i < this.numeric.length; i++) {
      f = this.numeric[i];
      if (LOCATION.indexOf(f) >= 0) { x[i] = 0; continue; }          // added per point
      if (STATE.indexOf(f) >= 0) v = state[f];
      else if (f.indexOf('pitcher_') === 0) v = pitch.features[f];
      else v = matchup.context[f];
      if (v === undefined || v === null || isNaN(v)) throw new Error('missing feature ' + f);
      x[i] = (v - this.mean[i]) / this.scale[i];
    }
    var off = this.numeric.length;
    var pi = this.pitchCats.indexOf(pitch.code);
    if (pi < 0) pi = this.pitchCats.indexOf('infrequent_sklearn');    // OneHotEncoder(handle_unknown='infrequent_if_exist')
    x[off + pi] = 1;
    x[off + this.pitchCats.length + this.standCats.indexOf(matchup.stand)] = 1;
    var L = this.layers[0], h = new Float32Array(L.nOut);
    for (var j = 0; j < L.nOut; j++) h[j] = L.b[j];
    for (i = 0; i < this.nIn; i++) {
      if (x[i] === 0) continue;
      var xi = x[i], row = i * L.nOut;
      for (j = 0; j < L.nOut; j++) h[j] += xi * L.W[row + j];
    }
    return { h0: h, szBot: matchup.sz_bot, szTop: matchup.sz_top };
  };

  /* Class probabilities at (x, z) for a prepared pitch; writes into out (length nClasses). */
  Model.prototype.predictAt = function (prep, px, pz, out) {
    var zh = (pz - prep.szBot) / (prep.szTop - prep.szBot);
    var inZone = (Math.abs(px) <= 0.83 && pz >= prep.szBot - 0.121 && pz <= prep.szTop + 0.121) ? 1 : 0;
    var loc = [px, pz, inZone, Math.abs(px), zh, Math.abs(zh - 0.5)];
    var L = this.layers[0], a = this._a[0], i, j, k;
    for (j = 0; j < L.nOut; j++) a[j] = prep.h0[j];
    for (k = 0; k < loc.length; k++) {
      i = this.locIdx[k];
      var xi = (loc[k] - this.mean[i]) / this.scale[i], row = i * L.nOut;
      for (j = 0; j < L.nOut; j++) a[j] += xi * L.W[row + j];
    }
    for (j = 0; j < L.nOut; j++) a[j] = silu(a[j]);
    var prev = a;
    for (var li = 1; li < this.layers.length; li++) {
      L = this.layers[li];
      var h = this._a[li];
      for (j = 0; j < L.nOut; j++) h[j] = L.b[j];
      for (i = 0; i < L.nIn; i++) {
        var v = prev[i];
        if (v === 0) continue;
        var r = i * L.nOut;
        for (j = 0; j < L.nOut; j++) h[j] += v * L.W[r + j];
      }
      if (L.act === 'silu') for (j = 0; j < L.nOut; j++) h[j] = silu(h[j]);
      prev = h;
    }
    var mx = -Infinity, s = 0;
    for (j = 0; j < prev.length; j++) if (prev[j] > mx) mx = prev[j];
    for (j = 0; j < prev.length; j++) { out[j] = Math.exp(prev[j] - mx); s += out[j]; }
    for (j = 0; j < prev.length; j++) out[j] /= s;
    return out;
  };

  function stateCodes(state) {
    return { c: state.balls * 3 + state.strikes,
             st: (state.on_1b + 2 * state.on_2b + 4 * state.on_3b) * 3 + state.outs_when_up };
  }

  // ---- Grid helpers ----
  function makeGrid() {
    var nx = Math.round((GRID.x1 - GRID.x0) / GRID.step) + 1, nz = Math.round((GRID.z1 - GRID.z0) / GRID.step) + 1;
    var xs = new Float32Array(nx), zs = new Float32Array(nz), i;
    for (i = 0; i < nx; i++) xs[i] = GRID.x0 + i * GRID.step;
    for (i = 0; i < nz; i++) zs[i] = GRID.z0 + i * GRID.step;
    return { nx: nx, nz: nz, xs: xs, zs: zs, step: GRID.step };
  }

  /* scipy.ndimage.gaussian_filter(mode='nearest', truncate=4) on an (nz, nx) grid, sigma in cells. */
  function blur(src, nz, nx, sigma) {
    if (!(sigma > 0)) return src;
    var r = Math.floor(4 * sigma + 0.5), w = new Float32Array(2 * r + 1), s = 0, i, k;
    for (k = -r; k <= r; k++) { w[k + r] = Math.exp(-0.5 * k * k / (sigma * sigma)); s += w[k + r]; }
    for (k = 0; k < w.length; k++) w[k] /= s;
    var tmp = new Float32Array(src.length), out = new Float32Array(src.length), z, x, acc;
    for (z = 0; z < nz; z++) for (x = 0; x < nx; x++) {           // along x
      acc = 0;
      for (k = -r; k <= r; k++) acc += w[k + r] * src[z * nx + Math.min(nx - 1, Math.max(0, x + k))];
      tmp[z * nx + x] = acc;
    }
    for (z = 0; z < nz; z++) for (x = 0; x < nx; x++) {           // along z
      acc = 0;
      for (k = -r; k <= r; k++) acc += w[k + r] * tmp[Math.min(nz - 1, Math.max(0, z + k)) * nx + x];
      out[z * nx + x] = acc;
    }
    return out;
  }

  function bilinear(arr, grid, px, pz) {
    var fx = Math.min(Math.max((px - grid.xs[0]) / grid.step, 0), grid.nx - 1);
    var fz = Math.min(Math.max((pz - grid.zs[0]) / grid.step, 0), grid.nz - 1);
    var x0 = Math.min(Math.floor(fx), grid.nx - 2), z0 = Math.min(Math.floor(fz), grid.nz - 2);
    var tx = fx - x0, tz = fz - z0, n = grid.nx;
    return (1 - tz) * ((1 - tx) * arr[z0 * n + x0] + tx * arr[z0 * n + x0 + 1]) +
           tz * ((1 - tx) * arr[(z0 + 1) * n + x0] + tx * arr[(z0 + 1) * n + x0 + 1]);
  }

  // ---- Zones (Statcast-style, catcher's view; same as zone_of / zone_label in the notebook) ----
  function zoneOf(px, pz, szBot, szTop) {
    var lo = szBot - 0.121, hi = szTop + 0.121;
    if (Math.abs(px) <= 0.83 && pz >= lo && pz <= hi) {
      var col = Math.min(2, Math.max(0, Math.floor((px + 0.83) / 1.66 * 3)));
      var row = Math.min(2, Math.max(0, Math.floor((hi - pz) / (hi - lo) * 3)));
      return row * 3 + col + 1;
    }
    var up = pz >= (lo + hi) / 2;
    return up ? (px < 0 ? 11 : 12) : (px < 0 ? 13 : 14);
  }
  function is3bSide(k) { return k === 11 || k === 13 || (k <= 9 && (k - 1) % 3 === 0); }
  function zoneLabel(k, stand) {
    var side = function (on3b) { return on3b === (stand === 'R') ? 'in' : 'away'; };
    if (k <= 9) {
      var row = Math.floor((k - 1) / 3), col = (k - 1) % 3;
      return ['up', 'middle', 'down'][row] + '-' + (col === 1 ? 'middle' : side(col === 0));
    }
    return 'chase ' + (k === 11 || k === 12 ? 'up' : 'down') + '-' + side(is3bSide(k));
  }

  // ---- The analysis for one matchup and situation ----
  /* opts: { balls, strikes, outs, bases: [1B, 2B, 3B], commandSd (ft), snap (grid step to snap aim points to; validation) } */
  function analyze(model, matchup, settings, opts) {
    var state = { balls: opts.balls, strikes: opts.strikes, outs_when_up: opts.outs,
                  on_1b: opts.bases[0], on_2b: opts.bases[1], on_3b: opts.bases[2] };
    var codes = stateCodes(state), avg = model.sitAvg[codes.c][codes.st];
    var rvRow = model.rv.map(function (byCount) { return byCount[codes.c][codes.st]; });
    var grid = makeGrid(), G = grid.nx * grid.nz, K = model.nClasses;
    var sd = opts.commandSd || 0, sigma = sd / grid.step;
    var countKey = opts.balls + '-' + opts.strikes, usage = matchup.by_count[countKey];
    var probe = new Float32Array(K);
    var xrvOf = function (p) { var s = 0; for (var k = 0; k < K; k++) s += p[k] * rvRow[k]; return s; };
    var groupsOf = function (p) {
      var o = {};
      GROUPS.forEach(function (g, gi) { o[g.key] = model.groupIdx[gi].reduce(function (s, k) { return s + p[k]; }, 0); });
      return o;
    };
    var shareOf = {};
    usage.calls.forEach(function (c) { shareOf[c[0] + ':' + c[1]] = c[2]; });

    // The model's grid predictions depend only on the matchup and the situation, not on command:
    // opts.cache (any object) keeps them, so moving the command slider only re-blurs.
    var cacheKey = matchup.batter.name + '|' + countKey + '|' + codes.st;
    var cache = opts.cache && opts.cache.key === cacheKey ? opts.cache : null;
    if (opts.cache && !cache) { opts.cache.key = cacheKey; opts.cache.pitches = []; cache = opts.cache; }

    var pitches = matchup.pitches.map(function (pitch, pi) {
      var k, i, iz, ix, entry = cache && cache.pitches[pi];
      if (!entry) {
        var prep = model.prepare(matchup, pitch, state);
        // Probabilities on the grid (if the pitch lands there)
        var land = [];
        for (k = 0; k < K; k++) land.push(new Float32Array(G));
        for (iz = 0; iz < grid.nz; iz++) for (ix = 0; ix < grid.nx; ix++) {
          model.predictAt(prep, grid.xs[ix], grid.zs[iz], probe);
          i = iz * grid.nx + ix;
          for (k = 0; k < K; k++) land[k][i] = probe[k];
        }
        var robustGrid = land.map(function (g) { return blur(g, grid.nz, grid.nx, ROBUST_SD / grid.step); });
        entry = { prep: prep, land: land, robust: robustGrid, blurred: {} };
        if (cache) cache.pitches[pi] = entry;
      }
      var prep = entry.prep, land = entry.land, robust = entry.robust;
      // ...then blurred for command (if aimed there)
      var aimed = land;
      if (sigma > 0) {
        aimed = entry.blurred[sd] || land.map(function (g) { return blur(g, grid.nz, grid.nx, sigma); });
        entry.blurred = {}; entry.blurred[sd] = aimed;
      }
      var maps = { saved: new Float32Array(G) };
      GROUPS.forEach(function (g) { maps[g.key] = new Float32Array(G); });
      var pg = new Float32Array(K);
      for (i = 0; i < G; i++) {
        for (k = 0; k < K; k++) pg[k] = aimed[k][i];
        maps.saved[i] = (avg - xrvOf(pg)) * 100;
        var gr = groupsOf(pg);
        for (var key in gr) maps[key][i] = gr[key] * 100;
      }
      // Each (pitch, zone) call at his own aim point (3c)
      var calls = ZONES.map(function (zone) {
        var aim = pitch.aims[String(zone)], ax = aim.x, az = aim.z, p = new Float32Array(K), rp = new Float32Array(K);
        if (opts.snap) {                                   // notebook reads the nearest point of its 0.05 ft grid
          ax = -1.5 + Math.min(60, Math.max(0, Math.round((ax + 1.5) / opts.snap))) * opts.snap;
          az = 0.5 + Math.min(80, Math.max(0, Math.round((az - 0.5) / opts.snap))) * opts.snap;
        }
        if (sigma > 0) for (k = 0; k < K; k++) p[k] = bilinear(aimed[k], grid, ax, az);
        else model.predictAt(prep, ax, az, p);
        for (k = 0; k < K; k++) rp[k] = bilinear(robust[k], grid, ax, az);
        var xrv = xrvOf(p), g = groupsOf(p);
        return {
          pitch: pitch, code: pitch.code, name: pitch.name, zone: zone, call: zoneLabel(zone, matchup.stand),
          aim_x: aim.x, aim_z: aim.z, own: aim.own, xrv: xrv, saved: (avg - xrv) * 100,
          robustSaved: (avg - xrvOf(rp)) * 100,
          groups: g, probs: Array.prototype.slice.call(p),
          typeShare: pitch.zone_share[String(zone)] || 0,
          actualShare: shareOf[pitch.code + ':' + zone] || 0,
          callable: (pitch.zone_share[String(zone)] || 0) >= settings.MIN_ZONE_SHARE,
          hitter: pitch.xwoba[String(zone)]
        };
      });
      return { pitch: pitch, prep: prep, maps: maps, aimed: aimed, calls: calls };
    });

    // ---- The call sheet (3d) ----
    var calls = [];
    pitches.forEach(function (p) { calls = calls.concat(p.calls); });   // PITCH_TYPES x ZONES order, like zone_tbl
    var ok = calls.filter(function (c) { return c.callable; });
    var ranked = ok.slice().sort(function (a, b) { return b.saved - a.saved; });
    var top = ranked[0], usual = null;
    calls.forEach(function (c) { if (c.actualShare > 0 && (!usual || c.actualShare > usual.actualShare)) usual = c; });
    var isUsual = function (c) { return usual && c.code === usual.code && c.zone === usual.zone; };
    var edge = usual ? (top.saved - usual.saved) / 100 : null;
    var topCall = top.name + ', ' + top.call, usualCall = usual ? usual.name + ', ' + usual.call : '';
    var tier, headline, verdict;
    if (edge === null) {
      tier = 'no history'; headline = "Model's best call: " + topCall;
      verdict = "He hasn't thrown to this side in this count, so there's no usual call to compare against.";
    } else if (edge < settings.NEUTRAL_EDGE) {
      tier = 'neutral'; headline = (isUsual(top) ? 'Stay' : 'No clear edge: stay') + ' with ' + usualCall;
      verdict = isUsual(top) ? "His usual call is already the model's best call." :
        "The model's best call (" + topCall + ') beats his usual by only ' + edge.toFixed(3) +
        ' runs per pitch, under the ' + settings.NEUTRAL_EDGE + ' needed to recommend a change.';
    } else if (edge < settings.ATTACK_EDGE) {
      tier = 'recommended'; headline = 'Recommended call: ' + topCall;
      verdict = 'Beats his usual call (' + usualCall + ') by ' + edge.toFixed(3) + ' runs per pitch.';
    } else {
      tier = 'attack'; headline = 'Attack: ' + topCall;
      verdict = 'Top batter weakness. Beats his usual call (' + usualCall + ') by ' + edge.toFixed(3) +
        ' runs per pitch (at least ' + settings.ATTACK_EDGE + ').';
    }
    var recs = ranked.slice(0, 3).map(function (c, i) { return { rank: i + 1, call: c, usual: !!isUsual(c) }; });
    if (usual && !recs.some(function (r) { return r.usual; })) recs.push({ rank: 'usual', call: usual, usual: true });

    var arsenal = [];
    pitches.forEach(function (p) {
      var best = p.calls.filter(function (c) { return c.callable; }).sort(function (a, b) { return b.saved - a.saved; })[0];
      if (best) arsenal.push({ pitch: p.pitch, best: best, usage: (usage.mix[p.pitch.code] || 0) * 100 });
    });
    arsenal.sort(function (a, b) { return b.best.saved - a.best.saved; });

    var bestByZone = {};
    ok.forEach(function (c) { if (!bestByZone[c.zone] || c.saved > bestByZone[c.zone].saved) bestByZone[c.zone] = c; });

    return { state: state, avg: avg, rvRow: rvRow, grid: grid, sd: sd, pitches: pitches, calls: calls, recs: recs,
             top: top, usual: usual, edge: edge, tier: tier, headline: headline, verdict: verdict,
             arsenal: arsenal, bestByZone: bestByZone, countN: usage.n,
             xrvOf: xrvOf, groupsOf: groupsOf };
  }

  /* Outcome mix and run value if he aims at (px, pz): exact with perfect command, else from the blurred grid. */
  function pointValue(model, result, pitchIndex, px, pz) {
    var P = result.pitches[pitchIndex], K = model.nClasses, p = new Float32Array(K), k;
    if (result.sd > 0) for (k = 0; k < K; k++) p[k] = bilinear(P.aimed[k], result.grid, px, pz);
    else model.predictAt(P.prep, px, pz, p);
    var xrv = result.xrvOf(p);
    return { probs: Array.prototype.slice.call(p), groups: result.groupsOf(p), xrv: xrv, saved: (result.avg - xrv) * 100 };
  }

  /* Plain-language checks on how much to trust a call; confidence = how many of them raise a flag. */
  function trustChecks(call, result, matchup, settings) {
    var checks = [], b = matchup.batter.name.split(' ').slice(-1)[0], hx = call.hitter;
    var pitchName = call.name.replace('*', '');
    checks.push(call.pitch.thin ?
      { ok: false, text: 'Thin history: only ' + call.pitch.prior + ' earlier ' + pitchName.toLowerCase() +
        's, so the model treats it mostly like a league-average ' + pitchName.toLowerCase() + '.' } :
      { ok: true, text: 'Built on ' + call.pitch.prior.toLocaleString() + ' earlier ' + pitchName.toLowerCase() + 's.' });
    checks.push(call.typeShare < 0.10 ?
      { ok: false, text: 'He rarely puts this pitch there: ' + Math.round(call.typeShare * 100) +
        '% of his ' + pitchName.toLowerCase() + 's land in this zone, so the model has little nearby data.' } :
      { ok: true, text: Math.round(call.typeShare * 100) + '% of his ' + pitchName.toLowerCase() + 's land in this zone.' });
    checks.push(hx && hx[1] >= settings.MIN_CELL_PA ?
      { ok: true, text: b + ' has ' + hx[1] + ' PA ending on this pitch type in this zone (' + fmt3(hx[0]) +
        ' xwOBA vs. league ' + fmt3(hx[2]) + ').' } :
      { ok: false, text: b + ' has only ' + (hx ? hx[1] : 0) + ' PA ending on this pitch type in this zone, so his history there is mostly league average.' });
    var drop = call.saved - call.robustSaved;
    if (result.sd < ROBUST_SD) {
      checks.push(drop > 2.5 ?
        { ok: false, text: 'Depends on precise command: if he misses by about half a foot it\'s worth ' +
          signed(call.robustSaved) + ' runs/100 instead of ' + signed(call.saved) + '.' } :
        { ok: true, text: 'Holds up with a half-foot miss (' + signed(call.robustSaved) + ' runs/100).' });
    }
    if (!call.own) checks.push({ ok: false, text: 'He rarely throws to this zone, so the aim point is just the zone center.' });
    var flags = checks.filter(function (c) { return !c.ok; }).length;
    return { checks: checks, flags: flags, level: flags === 0 ? 'High' : flags === 1 ? 'Medium' : 'Low' };
  }

  function fmt3(x) { return x === null || x === undefined ? '–' : x.toFixed(3).replace(/^0/, '').replace(/^-0/, '-'); }
  function signed(x, d) { d = d === undefined ? 1 : d; return (x >= 0 ? '+' : '') + x.toFixed(d); }

  root.PitchEngine = { Model: Model, analyze: analyze, pointValue: pointValue, trustChecks: trustChecks,
                       zoneOf: zoneOf, zoneLabel: zoneLabel, ZONES: ZONES, GROUPS: GROUPS, GRID: GRID,
                       ROBUST_SD: ROBUST_SD, fmt3: fmt3, signed: signed, blur: blur, bilinear: bilinear };
})(typeof window !== 'undefined' ? window : this);
