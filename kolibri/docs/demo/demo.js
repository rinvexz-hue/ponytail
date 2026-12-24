// Stand-in for the desk's API, so the real dashboard runs without a server. Invented data, no orders, no network.
{
  const MIN = 6e4, Q = 15 * MIN, now = Date.now(), S = DEMO.state, M = DEMO.market, P = DEMO.progress;
  // Move every captured timestamp to today; candles move by whole quarters so they stay on the grid.
  const shift = now - S.now, onGrid = Math.floor(now / Q) * Q;
  const move = (x, by) => Array.isArray(x) ? x.map(v => move(v, by)) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, move(v, by)])) : typeof x === "number" && x > 1.7e12 && x < 2.2e12 ? x + by : x;
  S.curve = move(S.curve, shift); S.alerts.forEach(a => a.ts += shift / 1000); P.paper = move(P.paper, shift);
  for (const d of Object.values(M.data)) {
    d.tape = move(d.tape, now - d.tape.at(-1)[0]); d.bars = move(d.bars, onGrid - d.bars.at(-1)[0]);
    const close = d.bars.at(-1)[4], tapeBy = close / d.tape.at(-1)[1], bookBy = close / ((d.book.bids[0][0] + d.book.asks[0][0]) / 2);
    d.tape.forEach(t => t[1] *= tapeBy); [...d.book.bids, ...d.book.asks].forEach(l => l[0] *= bookBy);
    d.size = d.tape.map(t => t[2]).sort((a, b) => a - b)[d.tape.length >> 1];  // a usual trade in this coin
  }

  const px = (k) => M.data[k].bars.at(-1)[4], p = S.positions[0], RISK = 25;  // one trade risks about 25 euro
  const entry = px(p.symbol) * .9955, dist = entry * .012;
  Object.assign(p, { entry: entry.toFixed(2), stop: (entry - dist).toFixed(2), qty: (RISK / dist).toFixed(4) });
  let realised = S.today.pnl;
  const base = 10050, r = () => (px(p.symbol) - entry) / dist;
  const alert = (sev, text) => { S.alerts.push({ sev, text, ts: Date.now() / 1000 }); if (sev === "CRITICAL") S.unacked++; };

  function walk() {  // one small step of every price, and everything that follows from it
    const t = Date.now();
    S.now = t;
    for (const [k, d] of Object.entries(M.data)) {
      const f = 1 + (Math.random() - .5) * .0003, size = +(d.size * (Math.random() < .04 ? 8 : .3 + Math.random() * 1.6)).toFixed(6);
      let b = d.bars.at(-1);
      while (t >= b[0] + Q) { d.bars.push(b = [b[0] + Q, b[4], b[4], b[4], b[4], 0, 0]); d.bars.shift(); }
      b[4] *= f; b[2] = Math.max(b[2], b[4]); b[3] = Math.min(b[3], b[4]); b[5] += size; b[6] += f > 1 ? size : -size;
      for (const side of [d.book.bids, d.book.asks]) side.forEach(l => { l[0] *= f; l[1] *= .95 + Math.random() * .1; });
      d.tape.push([t, b[4], size, f > 1]); d.tape.shift();
      if (S.context[k]) S.context[k].close = b[4];
      S.health[k].tick_age_s = Math.random() * 1.5;
    }
    if (S.positions.length) { p.mark = px(p.symbol).toFixed(2); p.r = r(); p.age_s = 3240 + Math.floor((t - now) / 1000); }
    S.equity = base + realised + (S.positions.length ? p.r * RISK : 0);
    S.peak = Math.max(S.equity, base + 45);
    S.drawdown_pct = (1 - S.equity / S.peak) * 100; S.day_pnl_pct = (S.equity / base - 1) * 100;
    if (t - S.curve.at(-1)[0] >= MIN) { S.curve.push([t, S.equity]); S.curve.shift(); }
  }
  const gap = base + realised + r() * RISK - S.curve.at(-1)[1];  // let the curve end at today's equity
  S.curve.forEach((c, i) => c[1] += gap * i / (S.curve.length - 1));

  function close() {
    if (!S.positions.length) return;
    const got = r(), t = S.today;
    realised += got * RISK; S.positions = [];
    t.trades++; t.wins += got > 0 ? 1 : 0; t.sum_r += got; t.avg_r = t.sum_r / t.trades; t.pnl = realised;
    S.gates[p.symbol] = "no_setup";
  }
  const actions = {
    "/api/kill"() { close(); S.halted = "handmatige noodstop"; S.today.kills.push("handmatige noodstop"); alert("CRITICAL", "NOODSTOP: alles gesloten, handel gestopt"); },
    "/api/flatten"() { close(); alert("WARN", "Alle posities handmatig gesloten"); },
    "/api/rearm"() { S.halted = null; alert("INFO", "Handel handmatig hervat"); },
    "/api/ack"() { S.unacked = 0; },
  };
  window.fetch = async (path) => {
    if (actions[path]) actions[path](); else if (path !== "/api/progress") walk();
    const body = path.startsWith("/api/state") ? S : path === "/api/market" ? M : path === "/api/progress" ? P : {};
    return { ok: true, status: 200, json: async () => structuredClone(body) };
  };
}
