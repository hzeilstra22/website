/* Pregame pitch-calling dashboard: controls, strike-zone heat maps, call sheet, hitter card.
 * The numbers come from engine.js (the model, run in the browser); this file only draws them. */
(function () {
  'use strict';
  var E = window.PitchEngine, DATA = window.PITCH_DATA;
  var model = new E.Model(window.PITCH_MODEL);
  var S = DATA.settings;
  var $ = function (id) { return document.getElementById(id); };
  var esc = function (s) { return String(s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); };
  var pct = function (x, d) { return (x).toFixed(d === undefined ? 0 : d) + '%'; };
  var signed = E.signed, fmt3 = E.fmt3;
  var theme = document.documentElement.dataset.theme;
  var dark = theme === 'dark' || (theme !== 'light' && !!window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);

  // Fixed pitch-type colors: the categorical slots in order, so a pitch keeps its color everywhere
  var PITCH_SLOT = { FF: 1, SL: 2, CU: 3, FC: 4, CH: 5, SI: 6, ST: 7, FS: 8, KC: 3, SV: 2 };
  var pitchColor = function (code) { return 'var(--p' + (PITCH_SLOT[code] || 1) + ')'; };
  var OUTCOMES = [   // segment order matches the validated palette order
    { key: 'whiff', label: 'Whiff', color: 'var(--o-whiff)' },
    { key: 'called', label: 'Called strike', color: 'var(--o-called)' },
    { key: 'foul', label: 'Foul', color: 'var(--o-foul)' },
    { key: 'weak', label: 'Weak contact', color: 'var(--o-weak)' },
    { key: 'ball', label: 'Ball', color: 'var(--o-ball)' },
    { key: 'damage', label: 'Damaging contact', color: 'var(--o-damage)' }
  ];
  var METRICS = {
    saved: { label: 'Runs saved / 100', short: 'Runs saved', kind: 'div', unit: '' },
    whiff: { label: 'Whiff chance', short: 'Whiff %', kind: 'blue', unit: '%' },
    damage: { label: 'Damaging-contact chance', short: 'Damage %', kind: 'red', unit: '%' },
    called: { label: 'Called-strike chance', short: 'Called strike %', kind: 'blue', unit: '%' }
  };
  var PRESETS = [
    { label: '0-0, empty', b: 0, s: 0, o: 0, r: [0, 0, 0] },
    { label: '0-2, empty', b: 0, s: 2, o: 0, r: [0, 0, 0] },
    { label: '3-1, empty', b: 3, s: 1, o: 0, r: [0, 0, 0] },
    { label: '3-2, 1B, 1 out', b: 3, s: 2, o: 1, r: [1, 0, 0] },
    { label: '2-1, 2B & 3B, 1 out', b: 2, s: 1, o: 1, r: [0, 1, 1] }
  ];

  /* Batter history map: his actual xwOBA by zone, read as [value, PA, league] for a (pitch type, zone) cell.
   * Colors use the same blue = good for the pitcher scale as the call map, measured from the league average for that cell. */
  var BM = { short: 'xwOBA', unit: 'PA', dom: 0.150, minN: S.MIN_CELL_PA, pitcherGood: -1,
             fmt: function (v) { return fmt3(v); }, diff: function (d) { return (d >= 0 ? '+' : '') + fmt3(d); },
             cell: function (P, k) { return P.xwoba && P.xwoba[String(k)]; },
             all: function (b, z) { return z && z.xwoba !== undefined ? [z.xwoba, z.pa, b.league_xwoba] : null; } };

  var state = { batter: 0, balls: 0, strikes: 0, outs: 0, bases: [0, 0, 0], sd: 0, view: 'catcher',
                tab: 'zones', metric: 'saved', rec: 0, custom: null, bTab: 'all' };
  var result = null, cache = {};

  // ---------- color scales ----------
  function hex(h) { h = h.replace('#', ''); return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)]; }
  function ramp(stops) {
    var c = stops.map(hex);
    return function (t) {
      t = Math.min(1, Math.max(0, t)) * (c.length - 1);
      var i = Math.min(c.length - 2, Math.floor(t)), f = t - i;
      return [0, 1, 2].map(function (k) { return Math.round(c[i][k] + (c[i + 1][k] - c[i][k]) * f); });
    };
  }
  var MID = dark ? '#383838' : '#efefef';
  var BLUE = dark ? ['#1d2633', '#0f4a96', '#1b64be', '#338ced', '#84b9f3', '#cce3fd'] : ['#f2f7fd', '#cce3fd', '#84b9f3', '#338ced', '#1b64be', '#0e3d7e'];
  var RED = dark ? ['#2a1a1a', '#7a1213', '#b42324', '#ec4647', '#f19a93', '#f9d0cc'] : ['#fdf1f0', '#f9d0cc', '#f19a93', '#ec4647', '#b42324', '#7a1213'];
  var POS = ramp([MID, '#9dc8f7', '#519ced', '#2370cd', '#0f4a96']);       // saves runs: blue
  var NEG = ramp([MID, '#f6b7b1', '#ee7d76', '#d03a3b', '#8f1d20']);       // costs runs: red
  var SEQ = { blue: ramp(BLUE), red: ramp(RED) };
  function colorFor(kind, v, dom) {
    if (kind === 'div') return v >= 0 ? POS(v / dom) : NEG(-v / dom);
    return SEQ[kind](v / dom);
  }
  var css = function (rgb) { return 'rgb(' + rgb.join(',') + ')'; };
  var inkOn = function (rgb) { var L = (0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2]) / 255; return L > 0.55 ? '#191919' : '#ffffff'; };

  // ---------- geometry: feet (catcher's view, +x toward 1B) -> SVG (300 x 400, 100 px per foot) ----------
  var gx = function (x) { return (state.view === 'catcher' ? x + 1.5 : 1.5 - x) * 100; };
  var gz = function (z) { return (4.5 - z) * 100; };
  function zoneRect(k, m) {
    var ZX = S.ZX, OUT = S.OUT, LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL, MIDZ = (LO + HI) / 2;
    if (k <= 9) {
      var row = Math.floor((k - 1) / 3), col = (k - 1) % 3, w = 2 * ZX / 3, h = (HI - LO) / 3;
      return { x0: -ZX + col * w, z0: HI - (row + 1) * h, w: w, h: h };
    }
    var third = k === 11 || k === 13, up = k === 11 || k === 12;
    return { x0: third ? -ZX - OUT : 0, z0: up ? MIDZ : LO - OUT, w: ZX + OUT, h: up ? HI + OUT - MIDZ : MIDZ - LO + OUT };
  }
  function rectSvg(r) {   // -> {x, y, w, h} in SVG units, honoring the view
    var xa = gx(r.x0), xb = gx(r.x0 + r.w);
    return { x: Math.min(xa, xb), y: gz(r.z0 + r.h), w: Math.abs(xb - xa), h: r.h * 100 };
  }
  function labelPos(k, m) {
    var ZX = S.ZX, OUT = S.OUT, LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL;
    if (k <= 9) { var r = zoneRect(k, m); return [r.x0 + r.w / 2, r.z0 + r.h / 2]; }
    var third = k === 11 || k === 13;
    return [(third ? -1 : 1) * (ZX + OUT / 2), (k === 11 || k === 12) ? HI + OUT / 2 : LO - OUT / 2];
  }

  // ---------- controls ----------
  function seg(el, values, current, fmt, onPick) {
    el.innerHTML = values.map(function (v) {
      return '<button type="button" data-v="' + v + '" aria-pressed="' + (v === current) + '">' + esc(fmt ? fmt(v) : v) + '</button>';
    }).join('');
    el.onclick = function (e) {
      var b = e.target.closest('button'); if (!b) return;
      var v = b.dataset.v; onPick(isNaN(+v) ? v : +v);
    };
  }
  function renderControls() {
    var m = DATA.matchups;
    $('batters').innerHTML = m.map(function (x, i) {
      return '<button type="button" class="chip" data-i="' + i + '" aria-pressed="' + (i === state.batter) + '">' +
        esc(x.batter.name) + '<span class="hand">' + x.batter.bats + 'HB</span></button>';
    }).join('');
    $('batters').onclick = function (e) { var b = e.target.closest('button'); if (b) set({ batter: +b.dataset.i }); };
    seg($('balls'), [0, 1, 2, 3], state.balls, null, function (v) { set({ balls: v }); });
    seg($('strikes'), [0, 1, 2], state.strikes, null, function (v) { set({ strikes: v }); });
    seg($('outs'), [0, 1, 2], state.outs, null, function (v) { set({ outs: v }); });
    seg($('view'), ['catcher', 'pitcher'], state.view, function (v) { return v === 'catcher' ? "Catcher's" : "Pitcher's"; },
        function (v) { set({ view: v }, true); });
    Array.prototype.forEach.call(document.querySelectorAll('#diamond .base'), function (g) {
      g.setAttribute('aria-pressed', state.bases[+g.dataset.base - 1] === 1);
    });
    $('command').value = state.sd;
    $('command-out').textContent = state.sd === 0 ? 'Perfect (notebook default)' : 'Misses by ~' + state.sd.toFixed(2) + ' ft';
    $('presets').innerHTML = PRESETS.map(function (p, i) {
      var on = p.b === state.balls && p.s === state.strikes && p.o === state.outs && p.r.join() === state.bases.join();
      return '<button type="button" class="chip" data-i="' + i + '" aria-pressed="' + on + '">' + esc(p.label) + '</button>';
    }).join('');
  }
  function wireStatic() {
    var toggleBase = function (g) {
      var b = state.bases.slice(); b[+g.dataset.base - 1] ^= 1; set({ bases: b });
    };
    Array.prototype.forEach.call(document.querySelectorAll('#diamond .base'), function (g) {
      g.addEventListener('click', function () { toggleBase(g); });
      g.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleBase(g); } });
    });
    var pending = null;
    $('command').addEventListener('input', function (e) {
      state.sd = +e.target.value;
      $('command-out').textContent = state.sd === 0 ? 'Perfect (notebook default)' : 'Misses by ~' + state.sd.toFixed(2) + ' ft';
      if (pending) cancelAnimationFrame(pending);
      pending = requestAnimationFrame(function () { pending = null; set({}); });
    });
    $('presets').onclick = function (e) {
      var b = e.target.closest('button'); if (!b) return;
      var p = PRESETS[+b.dataset.i]; set({ balls: p.b, strikes: p.s, outs: p.o, bases: p.r.slice() });
    };
  }

  // ---------- state ----------
  function set(patch, drawOnly) {
    var situational = ['batter', 'balls', 'strikes', 'outs', 'bases', 'sd'].some(function (k) { return k in patch; });
    Object.keys(patch).forEach(function (k) { state[k] = patch[k]; });
    if (situational && !('rec' in patch)) { state.rec = 0; state.custom = null; }
    if ('batter' in patch) state.tab = 'zones';
    if (!drawOnly) compute();
    render();
    writeHash();
  }
  function compute() {
    var m = DATA.matchups[state.batter];
    result = E.analyze(model, m, S, { balls: state.balls, strikes: state.strikes, outs: state.outs,
                                      bases: state.bases, commandSd: state.sd, cache: cache });
    // shared color domains for this situation, so every pitch type is on the same scale
    var vals = { saved: [], whiff: [], damage: [], called: [] };
    result.pitches.forEach(function (p) { Object.keys(vals).forEach(function (k) { vals[k].push.apply(vals[k], p.maps[k]); }); });
    var q = function (arr, f) { var a = arr.slice().sort(function (x, y) { return x - y; }); return a[Math.min(a.length - 1, Math.floor(f * a.length))]; };
    result.dom = {
      saved: Math.max(1.5, q(vals.saved.map(Math.abs), 0.98)),
      whiff: Math.max(5, q(vals.whiff, 0.995)), damage: Math.max(5, q(vals.damage, 0.995)), called: Math.max(5, q(vals.called, 0.995))
    };
    result.zoneDom = Math.max(1, Math.max.apply(null, Object.keys(result.bestByZone).map(function (k) { return Math.abs(result.bestByZone[k].saved); })));
  }
  function writeHash() {
    var h = 'b=' + state.batter + '&c=' + state.balls + '-' + state.strikes + '&o=' + state.outs + '&r=' + state.bases.join('') +
            '&cmd=' + state.sd + '&v=' + state.view + '&t=' + state.tab + '&m=' + state.metric + '&bt=' + state.bTab;
    history.replaceState(null, '', '#' + h);
  }
  function readHash() {
    var h = {}; location.hash.replace(/^#/, '').split('&').forEach(function (kv) { var p = kv.split('='); if (p[0]) h[p[0]] = decodeURIComponent(p[1] || ''); });
    var n = DATA.matchups.length;
    if (h.b !== undefined && +h.b >= 0 && +h.b < n) state.batter = +h.b;
    if (/^[0-3]-[0-2]$/.test(h.c || '')) { state.balls = +h.c[0]; state.strikes = +h.c[2]; }
    if (/^[0-2]$/.test(h.o || '')) state.outs = +h.o;
    if (/^[01]{3}$/.test(h.r || '')) state.bases = h.r.split('').map(Number);
    if (h.cmd !== undefined && +h.cmd >= 0 && +h.cmd <= 0.8) state.sd = Math.round(+h.cmd * 20) / 20;
    if (h.v === 'pitcher' || h.v === 'catcher') state.view = h.v;
    if (h.m && METRICS[h.m]) state.metric = h.m;
    if (h.t) state.tab = h.t;
    if (h.bt) state.bTab = h.bt;  }

  // ---------- layout ----------
  function scaffold() {
    $('app').className = '';
    $('app').innerHTML =
      '<section class="verdict" id="verdict" aria-live="polite"></section>' +
      '<main class="grid">' +
      '  <div class="col-a"><section class="card" aria-labelledby="zone-title">' +
      '    <div class="card-head"><h3 id="zone-title">Strike zone</h3><span class="hint" id="zone-view"></span></div>' +
      '    <p class="hint" id="zone-hint"></p>' +
      '    <div class="tabs" id="tabs" role="tablist" aria-label="Map"></div>' +
      '    <div class="metric-row" id="metric-row"><div class="seg" id="metric" role="group" aria-label="Measure"></div><span class="hint" id="metric-note" style="margin:0"></span></div>' +
      '    <div class="zone-wrap" id="zone-wrap"><canvas id="heat" width="300" height="400"></canvas>' +
      '      <svg id="zone" viewBox="0 0 300 400" role="img" aria-labelledby="zone-title zone-hint"></svg><div class="tooltip" id="tip"></div></div>' +
      '    <div class="legend" id="legend"></div>' +
      '    <details class="table-view"><summary>Show every call as a table</summary><div id="all-calls"></div></details>' +
      '  </section></div>' +
      '  <div class="col-b"><section class="card" aria-labelledby="calls-title"><h3 id="calls-title">Top calls</h3>' +
      '    <p class="hint">Ranked by runs saved; pick one to see why. "Usual" = what he throws most in this count.</p>' +
      '    <div class="recs" id="recs"></div></section>' +
      '    <section class="card" id="detail" aria-live="polite"></section></div>' +
      '  <div class="col-c"><section class="card" aria-labelledby="ars-title"><h3 id="ars-title">Arsenal in this situation</h3>' +
      '    <p class="hint">Each pitch at its best viable call. Click a row to see its heat map.</p><div id="arsenal"></div></section>' +
      '    <section class="card" aria-labelledby="bmap-title"><div class="card-head"><h3 id="bmap-title">Batter history by zone</h3><span class="hint" id="bmap-view"></span></div>' +
      '    <p class="hint" id="bmap-hint"></p>' +
      '    <div class="tabs" id="btabs" role="tablist" aria-label="Pitch type"></div>' +      '    <div class="zone-wrap bmap" id="bmap-wrap"><svg id="bmap" viewBox="0 0 300 400" role="img" aria-labelledby="bmap-title bmap-hint"></svg><div class="tooltip" id="btip"></div></div>' +
      '    <div class="legend" id="blegend"></div></section>' +
      '    <section class="card" id="hitter"></section></div>' +
      '</main>';
    var svg = $('zone');
    svg.addEventListener('pointermove', onHover);
    svg.addEventListener('pointerleave', function () { $('tip').style.display = 'none'; });
    svg.addEventListener('click', onClick);
    $('bmap').addEventListener('pointermove', onBatterHover);
    $('bmap').addEventListener('pointerleave', function () { $('btip').style.display = 'none'; });
  }

  function render() {
    renderControls();
    var m = DATA.matchups[state.batter];
    $('meta').innerHTML = esc(DATA.model_version) + '<br>' + esc(DATA.date) + ' · profiles as of ' + esc(m.as_of);
    renderVerdict(m); renderTabs(m); renderZone(m); renderLegend(); renderRecs(m); renderDetail(m); renderArsenal(); renderBatterMap(m); renderHitter(m); renderAllCalls();
  }

  // ---------- verdict ----------
  function tierLabel(t) { return { attack: 'Attack: batter weakness', recommended: 'Recommended change', neutral: 'Stay with his usual', 'no history': 'No usual call' }[t]; }
  function tierIcon(t) { return { attack: '▲', recommended: '●', neutral: '=', 'no history': '?' }[t]; }
  function renderVerdict(m) {
    var r = result, trust = E.trustChecks(r.top, r, m, S);
    var runners = ['1st', '2nd', '3rd'].filter(function (b, i) { return state.bases[i]; });
    var sit = state.balls + '-' + state.strikes + ' count · ' + state.outs + ' out · ' + (runners.length ? 'runner' + (runners.length > 1 ? 's' : '') + ' on ' + runners.join(' & ') : 'bases empty');
    $('verdict').innerHTML =
      '<div><span class="tier ' + r.tier.replace(' ', '-') + '"><span aria-hidden="true">' + tierIcon(r.tier) + '</span>' + tierLabel(r.tier) + '</span>' +
      '<h2>' + esc(r.headline) + '</h2>' +
      '<p>' + esc(r.verdict) + '</p>' +
      '<p style="margin-top:4px">' + esc(m.pitcher.name) + ' (' + m.pitcher.throws + ') vs. ' + esc(m.batter.name) + ' (' + m.stand + 'HB) · ' + sit + '</p></div>' +
      '<div class="verdict-side"><strong class="num">' + signed(r.top.saved) + '</strong>runs saved / 100 for the top call<br>' +
      (r.edge === null ? '' : 'Edge over his usual: <b class="num">' + r.edge.toFixed(3) + '</b> runs/pitch<br>') +
      'Average pitch here: <span class="num">' + signed(r.avg, 3) + '</span> runs<br>' +
      'Usual call from ' + r.countN + ' pitches in ' + state.balls + '-' + state.strikes + ' to ' + m.stand + 'HB<br>' +
      '<span class="conf ' + trust.level + '" title="' + trust.flags + ' warning sign(s)">' + (trust.level === 'High' ? '✓' : '!') + ' ' + trust.level + ' confidence</span></div>';
  }

  // ---------- tabs + heat map ----------
  function renderTabs(m) {
    var tabs = [{ id: 'zones', label: 'Best pitch by zone' }].concat(result.pitches.map(function (p) { return { id: p.pitch.code, label: p.pitch.name, code: p.pitch.code }; }));
    if (!tabs.some(function (t) { return t.id === state.tab; })) state.tab = 'zones';
    $('tabs').innerHTML = tabs.map(function (t) {
      return '<button type="button" class="tab" role="tab" data-t="' + t.id + '" aria-selected="' + (t.id === state.tab) + '">' +
        (t.code ? '<span class="dot" style="background:' + pitchColor(t.code) + '"></span>' : '') + esc(t.label) + '</button>';
    }).join('');
    $('tabs').onclick = function (e) { var b = e.target.closest('button'); if (b) set({ tab: b.dataset.t, custom: null }, true); };
    var isZones = state.tab === 'zones';
    $('metric-row').style.display = isZones ? 'none' : '';
    seg($('metric'), Object.keys(METRICS), state.metric, function (k) { return METRICS[k].short; }, function (v) { set({ metric: v }, true); });
    $('metric-note').textContent = isZones ? '' : (state.sd > 0 ? 'if aimed here (±' + state.sd.toFixed(2) + ' ft)' : 'if it lands here');
    $('zone-view').textContent = (state.view === 'catcher' ? "Catcher's view" : "Pitcher's view") + ' · ' + m.stand + 'HB';
    $('zone-hint').textContent = isZones ?
      'Each zone shows the pitch that saves the most runs there. Grey = no viable pitch (he rarely throws there). Hover for details.' :
      'Hover anywhere to see the model\'s prediction for that spot; click to pin it. Dashed outline = where he throws half his ' + pitchName(state.tab) + 's to ' + m.stand + 'HB.';
  }
  function pitchName(code) { var p = result.pitches.filter(function (x) { return x.pitch.code === code; })[0]; return p ? p.pitch.name.replace('*', '').toLowerCase() : code; }
  function pitchIndex(code) { for (var i = 0; i < result.pitches.length; i++) if (result.pitches[i].pitch.code === code) return i; return -1; }

  function renderZone(m) {
    var canvas = $('heat'), ctx = canvas.getContext('2d'), svg = $('zone'), g = result.grid;
    var dpr = Math.min(2, window.devicePixelRatio || 1), cw = canvas.clientWidth || 300, ch = canvas.clientHeight || 400;
    canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    var parts = [];
    var LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL;
    var zoneBox = rectSvg({ x0: -S.ZX, z0: LO, w: 2 * S.ZX, h: HI - LO });
    if (state.tab === 'zones') {
      ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--surface-2');
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      [11, 12, 13, 14, 1, 2, 3, 4, 5, 6, 7, 8, 9].forEach(function (k) {
        var r = rectSvg(zoneRect(k, m)), best = result.bestByZone[k];
        var fill = best ? colorFor('div', best.saved, result.zoneDom) : null;
        parts.push('<rect class="zr" data-z="' + k + '" x="' + r.x + '" y="' + r.y + '" width="' + r.w + '" height="' + r.h + '" fill="' + (fill ? css(fill) : 'var(--surface-2)') +
                   '" stroke="var(--surface)" stroke-width="2" />');
        var lp = labelPos(k, m), tx = gx(lp[0]), ty = gz(lp[1]), ink = fill ? inkOn(fill) : 'var(--ink-3)';
        if (best) {
          parts.push('<text x="' + tx + '" y="' + (ty - 3) + '" text-anchor="middle" font-size="12" font-weight="700" fill="' + ink + '" pointer-events="none">' + esc(best.name.replace('Changeup', 'Change')) + '</text>' +
                     '<text x="' + tx + '" y="' + (ty + 12) + '" text-anchor="middle" font-size="11" fill="' + ink + '" pointer-events="none">' + signed(best.saved) + '</text>');
        } else {
          parts.push('<text x="' + tx + '" y="' + (ty + 4) + '" text-anchor="middle" font-size="10" fill="' + ink + '" pointer-events="none">no call</text>');
        }
      });
      if (result.tier !== 'neutral') {   // outline the model's top call zone
        var tz = result.top.zone, rr;
        if (tz <= 9) rr = rectSvg(zoneRect(tz, m));
        else { var lp2 = labelPos(tz, m); rr = { x: gx(lp2[0]) - 26, y: gz(lp2[1]) - 26, w: 52, h: 52 }; }
        parts.push('<rect x="' + rr.x + '" y="' + rr.y + '" width="' + rr.w + '" height="' + rr.h + '" fill="none" stroke="var(--ink)" stroke-width="3" rx="2" pointer-events="none" />');
      }
      parts.push('<rect x="' + zoneBox.x + '" y="' + zoneBox.y + '" width="' + zoneBox.w + '" height="' + zoneBox.h + '" fill="none" stroke="var(--ink)" stroke-width="1.5" pointer-events="none" />');
    } else {
      var P = result.pitches[pitchIndex(state.tab)], grid = P.maps[state.metric], met = METRICS[state.metric], dom = result.dom[state.metric];
      var off = document.createElement('canvas'); off.width = g.nx; off.height = g.nz;
      var octx = off.getContext('2d'), img = octx.createImageData(g.nx, g.nz);
      for (var iz = 0; iz < g.nz; iz++) for (var ix = 0; ix < g.nx; ix++) {
        var c = colorFor(met.kind, grid[iz * g.nx + ix], dom), row = g.nz - 1 - iz, o = (row * g.nx + ix) * 4;
        img.data[o] = c[0]; img.data[o + 1] = c[1]; img.data[o + 2] = c[2]; img.data[o + 3] = 255;
      }
      octx.putImageData(img, 0, 0);
      ctx.imageSmoothingEnabled = true;
      var sx = canvas.width / 300, sy = canvas.height / 400;    // cell centers at grid points: image spans +-half a cell
      ctx.save();
      if (state.view === 'pitcher') { ctx.translate(canvas.width, 0); ctx.scale(-1, 1); }
      ctx.drawImage(off, -5 * sx, -5 * sy, 310 * sx, 410 * sy);
      ctx.restore();
      // zone grid
      for (var k = 1; k <= 9; k++) {
        var zr = rectSvg(zoneRect(k, m));
        parts.push('<rect x="' + zr.x + '" y="' + zr.y + '" width="' + zr.w + '" height="' + zr.h + '" fill="none" stroke="var(--ink)" stroke-opacity="0.35" stroke-width="1" stroke-dasharray="3 3" pointer-events="none" />');
      }
      parts.push('<rect x="' + zoneBox.x + '" y="' + zoneBox.y + '" width="' + zoneBox.w + '" height="' + zoneBox.h + '" fill="none" stroke="var(--ink)" stroke-width="1.6" pointer-events="none" />');
      parts.push(densityPath(P.pitch.density, g));
    }
    // batter side and in/away labels
    var lhbRight = (m.stand === 'L') === (state.view === 'catcher');
    parts.push('<text x="' + (lhbRight ? 292 : 8) + '" y="16" text-anchor="' + (lhbRight ? 'end' : 'start') + '" font-size="11" font-weight="700" fill="var(--ink)" class="halo" pointer-events="none">' +
               (lhbRight ? m.stand + 'HB stands on this side →' : '← ' + m.stand + 'HB stands on this side') + '</text>');
    var inLeft = lhbRight;   // inside is the hitter's side
    parts.push('<text x="8" y="392" font-size="11" font-weight="600" fill="var(--ink)" class="halo" pointer-events="none">← ' + (inLeft ? 'away' : 'in') + '</text>' +
               '<text x="292" y="392" text-anchor="end" font-size="11" font-weight="600" fill="var(--ink)" class="halo" pointer-events="none">' + (inLeft ? 'in' : 'away') + ' →</text>');
    // call markers
    if (state.tab === 'zones') {
      var perZone = {};
      result.recs.forEach(function (rec, i) {
        var k = rec.call.zone, n = perZone[k] = (perZone[k] || 0) + 1, lp = labelPos(k, m);
        var r0 = k <= 9 ? rectSvg(zoneRect(k, m)) : { x: gx(lp[0]) - 34, y: gz(lp[1]) - 30, w: 68, h: 60 };
        var cx = r0.x + 10 + (n - 1) * 17, cy = r0.y + 10, sel = state.custom === null && state.rec === i;
        parts.push('<g class="marker" data-rec="' + i + '" style="cursor:pointer">' +
          '<circle cx="' + cx + '" cy="' + cy + '" r="8" fill="' + pitchColor(rec.call.code) + '" stroke="' + (sel ? 'var(--ink)' : 'var(--surface)') + '" stroke-width="2" />' +
          '<text x="' + cx + '" y="' + (cy + 3.5) + '" text-anchor="middle" font-size="' + (rec.rank === 'usual' ? 7.5 : 10) + '" font-weight="800" fill="#fff" pointer-events="none">' +
          (rec.rank === 'usual' ? 'U' : rec.rank) + '</text><title>' + (rec.rank === 'usual' ? 'His usual' : '#' + rec.rank) + ': ' + esc(rec.call.name + ', ' + rec.call.call) +
          ' (' + signed(rec.call.saved) + ' runs/100)</title></g>');
      });
    }
    result.recs.forEach(function (rec, i) {
      if (state.tab === 'zones' || rec.call.code !== state.tab) return;
      var cx = gx(rec.call.aim_x), cy = gz(rec.call.aim_z), sel = state.custom === null && state.rec === i, rad = sel ? 13 : 11;
      cx = Math.min(Math.max(cx, 14), 286); cy = Math.min(Math.max(cy, 14), 386);
      parts.push('<g class="marker" data-rec="' + i + '" style="cursor:pointer">' +
        (sel ? '<circle cx="' + cx + '" cy="' + cy + '" r="' + (rad + 5) + '" fill="none" stroke="var(--ink)" stroke-width="2" />' : '') +
        '<circle cx="' + cx + '" cy="' + cy + '" r="' + rad + '" fill="' + pitchColor(rec.call.code) + '" stroke="var(--surface)" stroke-width="2" />' +
        '<text x="' + cx + '" y="' + (cy + 4) + '" text-anchor="middle" font-size="' + (rec.rank === 'usual' ? 8 : 11) + '" font-weight="800" fill="#fff" pointer-events="none">' +
        (rec.rank === 'usual' ? 'U' : rec.rank) + '</text>' +
        '<title>' + (rec.rank === 'usual' ? 'His usual' : '#' + rec.rank) + ': ' + esc(rec.call.name + ', ' + rec.call.call) + ' (' + signed(rec.call.saved) + ' runs/100)</title></g>');
    });
    if (state.custom) {
      var px = gx(state.custom.x), pz = gz(state.custom.z);
      parts.push('<g pointer-events="none"><circle cx="' + px + '" cy="' + pz + '" r="9" fill="none" stroke="var(--ink)" stroke-width="2.5" />' +
                 '<path d="M' + (px - 15) + ' ' + pz + 'h8M' + (px + 7) + ' ' + pz + 'h8M' + px + ' ' + (pz - 15) + 'v8M' + px + ' ' + (pz + 7) + 'v8" stroke="var(--ink)" stroke-width="2" /></g>');
    }
    svg.innerHTML = parts.join('');
  }

  /* Dashed outline of the 50% region of his pitch locations (marching squares on the density grid). */
  function densityPath(d, g) {
    if (!d) return '';
    var lv = d.level * 100, n = g.nx, segs = [], v = d.grid;
    var P = function (ix, iz) { return [gx(g.xs[0] + ix * g.step), gz(g.zs[0] + iz * g.step)]; };
    var lerp = function (a, b, va, vb) { var t = (lv - va) / (vb - va); return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; };
    var best = 0, bi = 0;
    for (var i = 0; i < v.length; i++) if (v[i] > best) { best = v[i]; bi = i; }
    for (var iz = 0; iz < g.nz - 1; iz++) for (var ix = 0; ix < n - 1; ix++) {
      var a = v[iz * n + ix], b = v[iz * n + ix + 1], c = v[(iz + 1) * n + ix + 1], e = v[(iz + 1) * n + ix];
      var pa = P(ix, iz), pb = P(ix + 1, iz), pc = P(ix + 1, iz + 1), pe = P(ix, iz + 1), pts = [];
      if ((a >= lv) !== (b >= lv)) pts.push(lerp(pa, pb, a, b));
      if ((b >= lv) !== (c >= lv)) pts.push(lerp(pb, pc, b, c));
      if ((c >= lv) !== (e >= lv)) pts.push(lerp(pc, pe, c, e));
      if ((e >= lv) !== (a >= lv)) pts.push(lerp(pe, pa, e, a));
      for (var k = 0; k + 1 < pts.length; k += 2) segs.push('M' + pts[k][0].toFixed(1) + ' ' + pts[k][1].toFixed(1) + 'L' + pts[k + 1][0].toFixed(1) + ' ' + pts[k + 1][1].toFixed(1));
    }
    var mp = P(bi % n, Math.floor(bi / n));
    return '<path d="' + segs.join('') + '" fill="none" stroke="var(--ink)" stroke-width="1.8" stroke-dasharray="5 4" pointer-events="none" />' +
           '<path d="M' + (mp[0] - 6) + ' ' + mp[1] + 'h12M' + mp[0] + ' ' + (mp[1] - 6) + 'v12" stroke="var(--ink)" stroke-width="2" pointer-events="none" />';
  }

  function renderLegend() {
    var el = $('legend');
    if (state.tab === 'zones') {
      var D = result.zoneDom;
      el.innerHTML = 'Runs saved per 100 pitches vs. an average pitch here (blue = good for the pitcher)' +
        '<div class="bar" style="background:linear-gradient(90deg,' + [-1, -0.5, 0, 0.5, 1].map(function (t) { return css(colorFor('div', t * D, D)); }).join(',') + ')"></div>' +
        '<div class="ticks num"><span>' + signed(-D) + '</span><span>0</span><span>' + signed(D) + '</span></div>' +
        '<div class="keys"><span><svg width="16" height="16"><rect x="2" y="2" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5"/></svg>Model\'s top call</span>' +
        '<span><svg width="16" height="16"><circle cx="8" cy="8" r="7" fill="var(--p1)"/></svg>Numbered badge = ranked call in that zone, U = his usual</span></div>';
      return;
    }
    var met = METRICS[state.metric], dom = result.dom[state.metric];
    var stops = met.kind === 'div' ? [-1, -0.5, 0, 0.5, 1].map(function (t) { return css(colorFor('div', t * dom, dom)); }) :
      [0, 0.25, 0.5, 0.75, 1].map(function (t) { return css(colorFor(met.kind, t * dom, dom)); });
    el.innerHTML = esc(met.label) + (met.kind === 'div' ? ' vs. an average pitch here (blue = good for the pitcher)' : '') +
      '<div class="bar" style="background:linear-gradient(90deg,' + stops.join(',') + ')"></div>' +
      '<div class="ticks num">' + (met.kind === 'div' ? '<span>' + signed(-dom) + '</span><span>0</span><span>' + signed(dom) + '</span>' :
        '<span>0%</span><span>' + (dom / 2).toFixed(0) + '%</span><span>' + dom.toFixed(0) + '%+</span>') + '</div>' +
      '<div class="keys"><span><svg width="22" height="10"><path d="M1 5h20" stroke="currentColor" stroke-width="2" stroke-dasharray="5 4"/></svg>Half his ' + pitchName(state.tab) + 's land inside</span>' +
      '<span><svg width="14" height="14"><path d="M1 7h12M7 1v12" stroke="currentColor" stroke-width="2"/></svg>His most common spot</span></div>';
  }

  // ---------- hover / click ----------
  function toFeet(evt) {
    var svg = $('zone'), pt = svg.createSVGPoint(); pt.x = evt.clientX; pt.y = evt.clientY;
    var p = pt.matrixTransform(svg.getScreenCTM().inverse());
    return { sx: p.x, sy: p.y, x: state.view === 'catcher' ? p.x / 100 - 1.5 : 1.5 - p.x / 100, z: 4.5 - p.y / 100 };
  }
  function onHover(evt) {
    var m = DATA.matchups[state.batter], f = toFeet(evt), tip = $('tip'), zone = E.zoneOf(f.x, f.z, m.sz_bot, m.sz_top), html;
    var LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL, inChart = Math.abs(f.x) <= S.ZX + S.OUT && f.z >= LO - S.OUT && f.z <= HI + S.OUT;
    if (state.tab === 'zones') {
      if (!inChart) { tip.style.display = 'none'; return; }
      var b = result.bestByZone[zone], hz = m.batter.zones.filter(function (z) { return z.id === zone; })[0];
      html = '<b>' + esc(E.zoneLabel(zone, m.stand)) + '</b>' + (b ?
        row('Best pitch', b.name) + row('Runs saved / 100', signed(b.saved)) + row('Whiff', pct(b.groups.whiff * 100)) + row('Damaging contact', pct(b.groups.damage * 100)) :
        row('Best pitch', 'none viable')) +
        (hz ? row('His xwOBA here', fmt3(hz.xwoba) + ' (' + hz.pa + ' PA)') : '');
    } else {
      var pi = pitchIndex(state.tab), v = E.pointValue(model, result, pi, f.x, f.z), P = result.pitches[pi];
      html = '<b>' + esc(P.pitch.name) + ' · ' + esc(E.zoneLabel(zone, m.stand)) + '</b>' +
        row('Runs saved / 100', signed(v.saved)) + row('Whiff', pct(v.groups.whiff * 100)) + row('Called strike', pct(v.groups.called * 100)) +
        row('Ball', pct(v.groups.ball * 100)) + row('Damaging contact', pct(v.groups.damage * 100)) +
        row('His ' + pitchName(state.tab) + 's in this zone', pct((P.pitch.zone_share[String(zone)] || 0) * 100));
    }
    tip.innerHTML = html;
    var wrap = $('zone-wrap').getBoundingClientRect(), left = evt.clientX - wrap.left + 14, top = evt.clientY - wrap.top + 14;
    tip.style.display = 'block';
    if (left + tip.offsetWidth > wrap.width) left = evt.clientX - wrap.left - tip.offsetWidth - 14;
    if (top + tip.offsetHeight > wrap.height) top = evt.clientY - wrap.top - tip.offsetHeight - 14;
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }
  function row(a, b) { return '<div class="row"><span>' + esc(a) + '</span><span>' + esc(b) + '</span></div>'; }
  function onClick(evt) {
    var mk = evt.target.closest('.marker');
    if (mk) { set({ rec: +mk.dataset.rec, custom: null }, true); return; }
    var zr = evt.target.closest('.zr');
    if (state.tab === 'zones') {
      if (!zr) return;
      var best = result.bestByZone[+zr.dataset.z];
      if (best) set({ tab: best.code, custom: { code: best.code, x: best.aim_x, z: best.aim_z } }, true);
      return;
    }
    var f = toFeet(evt);
    set({ custom: { code: state.tab, x: f.x, z: f.z } }, true);
  }

  // ---------- call list + detail ----------
  function renderRecs(m) {
    $('recs').innerHTML = result.recs.map(function (rec, i) {
      var c = rec.call, t = E.trustChecks(c, result, m, S), sel = state.custom === null && state.rec === i;
      return '<button type="button" class="rec" data-i="' + i + '" aria-pressed="' + sel + '">' +
        '<span class="rank' + (rec.rank === 'usual' ? ' u' : '') + '" style="background:' + pitchColor(c.code) + '">' + (rec.rank === 'usual' ? 'Usual' : '#' + rec.rank) + '</span>' +
        '<span><span class="what">' + esc(c.name) + '</span>' + (rec.usual && rec.rank !== 'usual' ? '<span class="tag">his usual</span>' : '') +
        '<span class="where" style="display:block">' + esc(c.call) + ' · <span class="conf ' + t.level + '">' + (t.level === 'High' ? '✓' : '!') + ' ' + t.level + '</span></span></span>' +
        '<span class="val num ' + (c.saved >= 0 ? 'pos' : 'neg') + '">' + signed(c.saved) + '<small>runs / 100</small></span></button>';
    }).join('');
    $('recs').onclick = function (e) {
      var b = e.target.closest('button'); if (!b) return;
      var rec = result.recs[+b.dataset.i];
      set({ rec: +b.dataset.i, custom: null, tab: state.tab === 'zones' ? 'zones' : rec.call.code }, true);
    };
  }
  function outcomeBlock(groups) {
    return '<div class="stack" role="img" aria-label="Outcome mix">' + OUTCOMES.map(function (o) {
      return '<div style="width:' + (groups[o.key] * 100).toFixed(2) + '%;background:' + o.color + '" title="' + o.label + ': ' + pct(groups[o.key] * 100, 1) + '"></div>';
    }).join('') + '</div><table class="out">' + OUTCOMES.map(function (o) {
      return '<tr><td><span class="sw" style="background:' + o.color + '"></span>' + o.label + '</td><td>' + pct(groups[o.key] * 100, 1) + '</td></tr>';
    }).join('') + '</table>';
  }
  function renderDetail(m) {
    var el = $('detail'), r = result;
    if (state.custom) {
      var pi = pitchIndex(state.custom.code), v = E.pointValue(model, r, pi, state.custom.x, state.custom.z), P = r.pitches[pi];
      var zone = E.zoneOf(state.custom.x, state.custom.z, m.sz_bot, m.sz_top);
      el.innerHTML = '<div class="card-head"><h3>Your target: ' + esc(P.pitch.name) + ', ' + esc(E.zoneLabel(zone, m.stand)) + '</h3>' +
        '<span class="num ' + (v.saved >= 0 ? 'pos' : 'neg') + '"><b>' + signed(v.saved) + '</b> runs/100</span></div>' +
        '<p class="hint">' + state.custom.x.toFixed(2) + ' ft across, ' + state.custom.z.toFixed(2) + ' ft high (catcher\'s view). ' +
        (r.sd > 0 ? 'Averaged over a ' + r.sd.toFixed(2) + ' ft miss.' : 'Assumes he hits the spot exactly.') + '</p>' +
        outcomeBlock(v.groups) +
        '<div class="sect">Compared with the top call</div><ul class="why"><li>' + esc(r.top.name + ', ' + r.top.call) + ': ' + signed(r.top.saved) +
        ' runs/100, so this target is ' + Math.abs(v.saved - r.top.saved).toFixed(1) + (v.saved >= r.top.saved ? ' better' : ' worse') + '.</li>' +
        '<li>' + Math.round((P.pitch.zone_share[String(zone)] || 0) * 100) + '% of his ' + pitchName(state.custom.code) + 's land in this zone' +
        ((P.pitch.zone_share[String(zone)] || 0) < S.MIN_ZONE_SHARE ? ', so it isn\'t a viable call: the model has little data on him throwing it here.' : '.') + '</li></ul>' +
        '<p class="hint" style="margin-top:10px"><a href="#" id="clear-pin">Back to the ranked call</a></p>';
      $('clear-pin').onclick = function (e) { e.preventDefault(); set({ custom: null }, true); };
      return;
    }
    var rec = r.recs[Math.min(state.rec, r.recs.length - 1)], c = rec.call, t = E.trustChecks(c, r, m, S), hx = c.hitter;
    var last = m.batter.name.split(' ').slice(-1)[0];
    var why = [];
    if (rec.rank === 1) why.push(['Verdict', r.verdict]);
    why.push(['Hitter history', last + ': ' + fmt3(hx[0]) + ' xwOBA on this pitch type in this zone vs. ' + m.pitcher.throws + ' (' + hx[1] + ' PA; league ' + fmt3(hx[2]) + ').']);
    why.push(['His usage', m.pitcher.name.split(' ').slice(-1)[0] + ' throws this call ' + pct(c.actualShare * 100) + ' of the time in ' + state.balls + '-' + state.strikes +
              ' counts to ' + m.stand + 'HB (' + r.countN + ' pitches).']);
    why.push(['Aim point', (c.own ? 'His usual spot in this zone' : 'Zone center (he rarely throws here)') + ': ' + (c.aim_x >= 0 ? '+' : '') + c.aim_x.toFixed(2) + ' ft across, ' + c.aim_z.toFixed(2) + ' ft high.']);
    el.innerHTML = '<div class="card-head"><h3>' + (rec.rank === 'usual' ? 'His usual: ' : '#' + rec.rank + ' ') + esc(c.name) + ', ' + esc(c.call) + '</h3>' +
      '<span class="num ' + (c.saved >= 0 ? 'pos' : 'neg') + '"><b>' + signed(c.saved) + '</b> runs/100</span></div>' +
      '<p class="hint">Expected run value ' + signed(c.xrv, 3) + ' per pitch (lower is better for the pitcher). What happens if he throws it:</p>' +
      outcomeBlock(c.groups) +
      '<div class="sect">Why this call</div><ul class="why">' + why.map(function (w) { return '<li><b>' + esc(w[0]) + '</b>' + esc(w[1]) + '</li>'; }).join('') + '</ul>' +
      '<div class="sect">How much to trust it · <span class="conf ' + t.level + '">' + (t.level === 'High' ? '✓' : '!') + ' ' + t.level + '</span></div>' +
      '<ul class="checks">' + t.checks.map(function (k) {
        return '<li class="' + (k.ok ? 'ok' : 'flag') + '"><span class="ic" aria-label="' + (k.ok ? 'OK' : 'Warning') + '">' + (k.ok ? '✓' : '!') + '</span><span>' + esc(k.text) + '</span></li>';
      }).join('') + '</ul>';
  }

  // ---------- arsenal + full table ----------
  function renderArsenal() {
    $('arsenal').innerHTML = '<div class="scroll-x"><table class="data"><thead><tr><th>Pitch</th><th class="r" title="Share of his pitches in this count to this side">Use</th><th>Best call</th>' +
      '<th class="r">Whiff</th><th class="r" title="Damaging contact: flares, solid contact and barrels">Dmg</th><th class="r" title="Runs saved per 100 pitches">Runs</th></tr></thead><tbody>' +
      result.arsenal.map(function (a) {
        return '<tr data-code="' + a.pitch.code + '"><td><span class="dot" style="background:' + pitchColor(a.pitch.code) + ';margin-right:6px"></span>' + esc(a.pitch.name) + '</td>' +
          '<td class="r">' + pct(a.usage) + '</td><td>' + esc(a.best.call) + '</td><td class="r">' + pct(a.best.groups.whiff * 100) + '</td>' +
          '<td class="r">' + pct(a.best.groups.damage * 100) + '</td><td class="r ' + (a.best.saved >= 0 ? 'pos' : 'neg') + '"><b>' + signed(a.best.saved) + '</b></td></tr>';
      }).join('') + '</tbody></table></div>' +
      (result.pitches.some(function (p) { return p.pitch.thin; }) ? '<p class="hint" style="margin:8px 0 0">* thin history (under ' + S.THIN_PRIOR + ' earlier pitches): behaves mostly like a league-average pitch of that type.</p>' : '');
    $('arsenal').onclick = function (e) { var tr = e.target.closest('tr[data-code]'); if (tr) set({ tab: tr.dataset.code, custom: null }, true); };
  }
  function renderAllCalls() {
    var ok = result.calls.filter(function (c) { return c.callable; }).sort(function (a, b) { return b.saved - a.saved; });
    $('all-calls').innerHTML = '<table class="data" style="margin-top:8px"><thead><tr><th>Pitch</th><th>Zone</th><th class="r">Runs/100</th><th class="r">Whiff</th><th class="r">Ball</th><th class="r">Damage</th><th class="r">His share</th></tr></thead><tbody>' +
      ok.map(function (c) {
        return '<tr><td>' + esc(c.name) + '</td><td>' + esc(c.call) + '</td><td class="r">' + signed(c.saved) + '</td><td class="r">' + pct(c.groups.whiff * 100) +
          '</td><td class="r">' + pct(c.groups.ball * 100) + '</td><td class="r">' + pct(c.groups.damage * 100) + '</td><td class="r">' + pct(c.typeShare * 100) + '</td></tr>';
      }).join('') + '</tbody></table>';
  }

  // ---------- batter history map ----------
  function bPitch(m, code) { return m.pitches.filter(function (p) { return p.code === code; })[0]; }
  function bCell(m, k) {   // -> [value, PA, league] or null
    if (state.bTab === 'all') return BM.all(m.batter, m.batter.zones.filter(function (z) { return z.id === k; })[0]) || null;
    var P = bPitch(m, state.bTab);
    return (P && BM.cell(P, k)) || null;
  }
  function renderBatterMap(m) {
    var b = m.batter, last = b.name.split(' ').slice(-1)[0];
    if (state.bTab !== 'all' && !bPitch(m, state.bTab)) state.bTab = 'all';
    // tabs: all pitches + each pitch in his arsenal
    var tabs = [{ id: 'all', label: 'All pitches' }].concat(m.pitches.map(function (p) { return { id: p.code, label: p.name, code: p.code }; }));
    $('btabs').innerHTML = tabs.map(function (t) {
      return '<button type="button" class="tab" role="tab" data-t="' + t.id + '" aria-selected="' + (t.id === state.bTab) + '">' +
        (t.code ? '<span class="dot" style="background:' + pitchColor(t.code) + '"></span>' : '') + esc(t.label) + '</button>';
    }).join('');
    $('btabs').onclick = function (e) { var x = e.target.closest('button'); if (x) set({ bTab: x.dataset.t }, true); };
    $('bmap-view').textContent = (state.view === 'catcher' ? "Catcher's view" : "Pitcher's view") + ' · ' + m.stand + 'HB';
    $('bmap-hint').textContent = last + '\'s actual results vs. ' + m.pitcher.throws + ' (2024–26), by where the pitch crossed the plate. ' +
      (state.bTab === 'all' ? 'Compared with the league average overall.' : 'Compared with the league average for this pitch type in each zone.') +
      ' Faded = under ' + BM.minN + ' ' + BM.unit + '.';
    // zones
    var parts = [], LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL;
    [11, 12, 13, 14, 1, 2, 3, 4, 5, 6, 7, 8, 9].forEach(function (k) {
      var r = rectSvg(zoneRect(k, m)), c = bCell(m, k), has = c && c[1] > 0;
      var fill = has ? colorFor('div', (c[0] - c[2]) * BM.pitcherGood, BM.dom) : null, thin = has && c[1] < BM.minN;
      parts.push('<rect x="' + r.x + '" y="' + r.y + '" width="' + r.w + '" height="' + r.h + '" fill="' + (fill ? css(fill) : 'var(--surface-2)') + '"' +
                 (thin ? ' fill-opacity="0.4"' : '') + ' stroke="var(--surface)" stroke-width="2" />');
      var lp = labelPos(k, m), tx = gx(lp[0]), ty = gz(lp[1]), ink = fill && !thin ? inkOn(fill) : 'var(--ink-2)';
      parts.push(has ?
        '<text x="' + tx + '" y="' + (ty - 1) + '" text-anchor="middle" font-size="14" font-weight="700" fill="' + ink + '" pointer-events="none">' + BM.fmt(c[0]) + '</text>' +
        '<text x="' + tx + '" y="' + (ty + 13) + '" text-anchor="middle" font-size="10" fill="' + ink + '" pointer-events="none">' + c[1] + ' ' + BM.unit + '</text>' :
        '<text x="' + tx + '" y="' + (ty + 4) + '" text-anchor="middle" font-size="10" fill="var(--ink-3)" pointer-events="none">no data</text>');
    });
    var zb = rectSvg({ x0: -S.ZX, z0: LO, w: 2 * S.ZX, h: HI - LO });
    parts.push('<rect x="' + zb.x + '" y="' + zb.y + '" width="' + zb.w + '" height="' + zb.h + '" fill="none" stroke="var(--ink)" stroke-width="1.5" pointer-events="none" />');
    var lhbRight = (m.stand === 'L') === (state.view === 'catcher');
    parts.push('<text x="8" y="392" font-size="11" font-weight="600" fill="var(--ink)" class="halo" pointer-events="none">← ' + (lhbRight ? 'away' : 'in') + '</text>' +
               '<text x="292" y="392" text-anchor="end" font-size="11" font-weight="600" fill="var(--ink)" class="halo" pointer-events="none">' + (lhbRight ? 'in' : 'away') + ' →</text>');
    $('bmap').innerHTML = parts.join('');
    // legend: left = hitter better than league (red), right = hitter worse (blue)
    var D = BM.dom;
    $('blegend').innerHTML = BM.short + ' vs. league average (blue = good for the pitcher)' +
      '<div class="bar" style="background:linear-gradient(90deg,' + [-1, -0.5, 0, 0.5, 1].map(function (t) { return css(colorFor('div', t * D, D)); }).join(',') + ')"></div>' +
      '<div class="ticks num"><span>Hitter ' + BM.diff(-D * BM.pitcherGood) + '</span><span>League</span><span>' + BM.diff(D * BM.pitcherGood) + '</span></div>';
  }
  function onBatterHover(evt) {
    var m = DATA.matchups[state.batter], svg = $('bmap'), tip = $('btip');
    var pt = svg.createSVGPoint(); pt.x = evt.clientX; pt.y = evt.clientY;
    var p = pt.matrixTransform(svg.getScreenCTM().inverse());
    var x = state.view === 'catcher' ? p.x / 100 - 1.5 : 1.5 - p.x / 100, z = 4.5 - p.y / 100;
    var LO = m.sz_bot - S.BALL, HI = m.sz_top + S.BALL;
    if (!(Math.abs(x) <= S.ZX + S.OUT && z >= LO - S.OUT && z <= HI + S.OUT)) { tip.style.display = 'none'; return; }
    var k = E.zoneOf(x, z, m.sz_bot, m.sz_top), c = bCell(m, k);
    var what = state.bTab === 'all' ? 'All pitches' : bPitch(m, state.bTab).name;
    tip.innerHTML = '<b>' + esc(what) + ' · ' + esc(E.zoneLabel(k, m.stand)) + '</b>' + (c && c[1] > 0 ?
      row(m.batter.name.split(' ').slice(-1)[0], BM.fmt(c[0])) + row('League', BM.fmt(c[2])) + row('Difference', BM.diff(c[0] - c[2])) +
      row('Sample', c[1] + ' ' + BM.unit + (c[1] < BM.minN ? ' (small)' : '')) : row(BM.short, 'no data'));
    var wrap = $('bmap-wrap').getBoundingClientRect(), left = evt.clientX - wrap.left + 14, top = evt.clientY - wrap.top + 14;
    tip.style.display = 'block';
    if (left + tip.offsetWidth > wrap.width) left = evt.clientX - wrap.left - tip.offsetWidth - 14;
    if (top + tip.offsetHeight > wrap.height) top = evt.clientY - wrap.top - tip.offsetHeight - 14;
    tip.style.left = left + 'px'; tip.style.top = top + 'px';
  }

  // ---------- hitter ----------
  var KEY_STATS = ['Chase rate (swings out of the zone)', 'Swing rate, in zone', 'Whiffs per swing, in zone', 'Whiffs per swing, out of the zone',
                   'Bat speed (mph)', 'Barrels per ball in play', 'Solid contact per ball in play', 'Topped (grounders) per ball in play'];
  var SHORT = { 'Chase rate (swings out of the zone)': 'Chase rate', 'Swing rate, in zone': 'Zone swing', 'Whiffs per swing, in zone': 'Zone whiff',
                'Whiffs per swing, out of the zone': 'Chase whiff', 'Bat speed (mph)': 'Bat speed', 'Barrels per ball in play': 'Barrel / BIP',
                'Solid contact per ball in play': 'Solid / BIP', 'Topped (grounders) per ball in play': 'Topped / BIP' };
  function renderHitter(m) {
    var b = m.batter, slash = b.slash.split('/');
    var prof = b.profile.filter(function (p) { return KEY_STATS.indexOf(p.stat) >= 0; });
    $('hitter').innerHTML = '<div class="hitter-head"><h3>' + esc(b.name) + '</h3><span class="hint" style="margin:0">Bats ' + b.bats + ' · ' + b.pa + ' PA vs. ' + m.pitcher.throws + ' (2024–26)</span></div>' +
      '<div class="stats">' +
      [['AVG / OBP', slash[0] + ' / ' + slash[1]], ['SLG', slash[2]], ['xwOBA', b.xwoba], ['K%', b.k_pct], ['Chase', b.chase_pct], ['Barrel / BIP', b.barrel_rate]]
        .map(function (s) { return '<div class="stat"><span>' + s[0] + '</span><strong>' + esc(s[1]) + '</strong></div>'; }).join('') + '</div>' +
      '<div class="sect" style="margin-top:4px">Model profile: percentile among regulars</div>' +
      prof.map(function (p) {
        return '<div class="pct"><span>' + esc(SHORT[p.stat] || p.stat) + '</span><span class="v">' + esc(p.value) + '</span>' +
          '<span class="track" title="' + p.pct + 'th percentile (median ' + esc(p.median) + ')"><span class="fill" style="width:' + p.pct + '%"></span><span class="mid"></span></span></div>';
      }).join('') +
      '<p class="hint" style="margin:4px 0 0">Bar = percentile (line = median). High means more of that stat, not necessarily better.</p>' +
      '<div class="sect">Scouting notes</div><ul class="notes">' + b.notes.map(function (n) { return '<li>' + esc(n) + '</li>'; }).join('') + '</ul>' +
      (m.template.indexOf('never faced') === 0 ? '<p class="hint" style="margin:8px 0 0">He hasn\'t faced ' + esc(m.pitcher.name) + ' in 2024–26, so game context comes from the pitcher\'s latest outing.</p>' : '');
  }

  // ---------- go ----------
  try {
    readHash();
    scaffold();
    wireStatic();
    compute();
    render();
    var resizeT = null;
    window.addEventListener('resize', function () { clearTimeout(resizeT); resizeT = setTimeout(function () { renderZone(DATA.matchups[state.batter]); }, 120); });
  } catch (err) {
    $('app').className = 'loading';
    $('app').textContent = 'Something went wrong loading the dashboard: ' + err.message;
    throw err;
  }
})();
