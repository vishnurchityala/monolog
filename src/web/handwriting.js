// Writes text the way a pen would.
//
// To find the route a pen takes through the letters, they are drawn once off screen in the thinnest weight of
// a real cursive font, thinned to their centre line, and that line is walked letter by letter: straight on
// wherever strokes cross, and up to the top of a small letter before coming down. What you see is only the pen
// following that route, so there is nothing underneath that could show too early or fill in too late.

function planHandwriting(text, family) {
  const SIZE = 200, PAD = 50, PEN = SIZE * .084;
  const ctx = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const font = `100 ${SIZE}px ${family}`;
  ctx.font = font;
  const m = ctx.measureText(text);
  const left = PAD + Math.ceil(m.actualBoundingBoxLeft), base = PAD + Math.ceil(m.actualBoundingBoxAscent);
  const w = ctx.canvas.width = left + Math.ceil(m.actualBoundingBoxRight) + PAD;
  const h = ctx.canvas.height = base + Math.ceil(m.actualBoundingBoxDescent) + PAD;
  const inkOf = (s) => {
    ctx.clearRect(0, 0, w, h);
    ctx.font = font;
    ctx.fillText(s, left, base);
    const { data } = ctx.getImageData(0, 0, w, h), ink = new Uint8Array(w * h);
    for (let i = 0; i < ink.length; i++) ink[i] = data[i * 4 + 3] > 127 ? 1 : 0;
    return ink;
  };

  // Which letter does each pixel belong to? The first one whose arrival inks it.
  const chars = [...text], ink = inkOf(text), letterAt = new Uint8Array(w * h).fill(255);
  chars.forEach((_, n) => {
    const soFar = n === chars.length - 1 ? ink : inkOf(chars.slice(0, n + 1).join(''));
    for (let i = 0; i < ink.length; i++) if (soFar[i] && letterAt[i] === 255) letterAt[i] = n;
  });

  // Thin the ink to a centre line one pixel wide (Zhang and Suen).
  const around = [-w, 1 - w, 1, w + 1, w, w - 1, -1, -w - 1], line = ink.slice();
  let area = 0, live = [];
  for (let i = 0; i < line.length; i++) if (line[i]) { area++; live.push(i); }
  for (let busy = true; busy;) {
    busy = false;
    for (const odd of [false, true]) {
      const drop = live.filter((i) => {
        let near = 0, runs = 0;
        for (let k = 0; k < 8; k++) { const a = line[i + around[k]]; near += a; if (!a && line[i + around[(k + 1) % 8]]) runs++; }
        if (near < 2 || near > 6 || runs !== 1) return false;
        const n = line[i - w], e = line[i + 1], s = line[i + w], o = line[i - 1];
        return odd ? !(n && e && o) && !(n && s && o) : !(n && e && s) && !(e && s && o);
      });
      for (const i of drop) line[i] = 0;
      if (drop.length) { busy = true; live = live.filter(i => line[i]); }
    }
  }
  const nib = area / live.length; // how thick these thin letters are
  // Places where strokes meet. The centre line bends towards the other stroke there; a hand would not.
  const joins = live.filter(i => { let runs = 0; for (let k = 0; k < 8; k++) if (!line[i + around[k]] && line[i + around[(k + 1) % 8]]) runs++; return runs > 2; });

  // Walk it.
  const X = (i) => i % w, Y = (i) => Math.floor(i / w), far = (a, b) => Math.hypot(X(a) - X(b), Y(a) - Y(b));
  const fresh = (i, letter) => line[i] === 1 && letterAt[i] <= letter;
  const angle = (from, to, head) => { const d = far(from, to) || 1; return ((X(to) - X(from)) * head[0] + (Y(to) - Y(from)) * head[1]) / d; };
  const lookAhead = (i, from, letter, next = []) => { // the places a branch leads to, a little further on
    const seen = new Set([from, i, ...next]);
    let edge = [i], last = edge;
    for (let n = 0; n < nib * 3 && edge.length; n++) {
      last = edge;
      edge = edge.flatMap(p => around.map(a => p + a)).filter(p => fresh(p, letter) && !seen.has(p) && far(p, from) > far(i, from) && seen.add(p));
    }
    return last;
  };
  const straight = (i, from, letter, head, next) => Math.max(...lookAhead(i, from, letter, next).map(p => angle(from, p, head)));
  const summit = (i, at, next, letter) => { // the highest point a branch leads up to
    const seen = new Set([at, ...next]);
    let edge = [i], top = Y(i);
    for (let n = 0; n < SIZE * 2 && edge.length; n++) {
      edge = edge.flatMap(p => around.map(a => p + a)).filter(p => fresh(p, letter) && !seen.has(p) && seen.add(p));
      for (const p of edge) top = Math.min(top, Y(p));
    }
    return top;
  };
  let small = false, climbing = false, peak = Infinity, course = null; // course is the way the pen was last heading
  const walk = (start, letter, joined) => {
    const path = [start];
    line[start] = 2;
    for (let at = start; ;) {
      const back = path[Math.max(0, path.length - 1 - Math.round(nib * 3))], d = far(back, at) || 1;
      const head = path.length > 3 ? [(X(at) - X(back)) / d, (Y(at) - Y(back)) / d] : joined ? course : null;
      peak = Math.min(peak, Y(at));
      if (Y(at) > peak + nib) climbing = false;
      if (small && head && head[1] < -.35) { climbing = true; peak = Y(at); } // turned upwards again
      if (path.length > 3) course = head;
      let next = around.map(a => at + a).filter(p => fresh(p, letter));
      if (next.length > 1 && climbing) { // up first; round a loop, that is the branch on the right
        const way = new Map(next.map(p => [p, { top: summit(p, at, next, letter), x: Math.max(...lookAhead(p, at, letter, next).map(X)) }]));
        next.sort((a, b) => { const A = way.get(a), B = way.get(b); return Math.abs(A.top - B.top) > nib * .8 ? A.top - B.top : B.x - A.x; });
      } else if (next.length > 1 && head) {
        const score = new Map(next.map(p => [p, straight(p, at, letter, head, next)]));
        next.sort((a, b) => score.get(b) - score.get(a));
      }
      if (!next.length && path.length > 3) { // carry on straight across a stroke that is already written
        const r = Math.ceil(nib * 1.7);
        let best = .82;
        for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) {
          const p = at + y * w + x;
          if (Math.hypot(x, y) > r || !fresh(p, letter)) continue;
          const s = angle(at, p, head) - Math.hypot(x, y) / r * .12;
          if (s > best && straight(p, p, letter, head) > .5) { best = s; next = [p]; }
        }
      }
      if (!next.length) return path;
      for (const a of around) if (line[at + a] === 1 && far(at + a, next[0]) <= 1.01) line[at + a] = 2; // stair-step leftovers
      line[next[0]] = 2;
      path.push(at = next[0]);
    }
  };

  const strokes = [];
  let pen = null, last = null, drawn = null;
  chars.forEach((c, letter) => {
    small = climbing = /\p{Ll}/u.test(c);
    peak = Infinity;
    const dots = []; // the i gets its dot as soon as it is written
    for (;;) {
      const left = live.filter(i => fresh(i, letter));
      if (!left.length) break;
      const ends = left.filter(i => around.reduce((n, a) => n + (line[i + a] === 1), 0) <= 1);
      const touching = left.filter(i => around.some(a => line[i + a] === 2 || line[i + 2 * a] === 2));
      const near = pen === null ? [] : touching.filter(i => far(i, pen) < SIZE);
      // carry on from a written spot nearby, straight on if possible and working left to right, or start a new shape at its top left
      const hop = (i) => far(i, pen) + (small ? 2 * X(i) : 0) - (small && course && far(i, pen) < PEN * 2 ? SIZE * .3 * straight(i, i, letter, course) : 0);
      let start = near.length ? near.reduce((a, b) => hop(b) < hop(a) ? b : a)
        : (ends.length ? ends : left).reduce((a, b) => X(b) + .6 * Y(b) < X(a) + .6 * Y(a) ? b : a);
      // capitals: put the pen down at the top of the next stem before filling in the middle
      if (near.length && /\p{Lu}/u.test(c) && far(start, pen) > nib * 1.5) {
        const tops = ends.filter(i => Y(i) < base - SIZE * .62);
        if (tops.length) start = tops.reduce((a, b) => X(b) < X(a) ? b : a);
      }
      const joined = touching.includes(start), apart = !live.some(i => line[i] === 2 && far(i, start) < PEN), path = walk(start, letter, joined);
      let len = 0;
      for (let i = 1; i < path.length; i++) len += far(path[i], path[i - 1]);
      if (!apart && len < PEN) continue; // a crumb, narrower than the pen itself
      const dot = len < PEN;
      const stroke = { points: path.map(i => [X(i) + .5, Y(i) + .5]), dot };
      // does the pen simply carry on from where the last stroke stopped?
      const q = last && !dot && far(last.at(-1), start) < nib * 1.5 && last, some = Math.round(nib * 2);
      if (q && q.length > some && path.length > some) {
        const a = q.at(-1 - some), b = q.at(-1), c = path[some], d = far(a, b) * far(start, c) || 1;
        if (((X(b) - X(a)) * (X(c) - X(start)) + (Y(b) - Y(a)) * (Y(c) - Y(start))) / d > -.3) stroke.after = drawn;
      }
      if (!dot) { last = path; drawn = stroke; }
      if (dot && /\p{L}/u.test(c) && strokes.length) dots.push(stroke);
      else { strokes.push(stroke); pen = path.at(-1); }
    }
    strokes.push(...dots);
  });

  // Go straight through the joins, smooth out the pixel steps and measure.
  const mean = (p, k) => p.map((_, i) => { const r = Math.min(k, i, p.length - 1 - i), part = p.slice(i - r, i + r + 1); return [0, 1].map(a => part.reduce((n, q) => n + q[a], 0) / part.length); });
  const runs = [];
  for (const s of strokes) if (s.after) runs.find(r => r.includes(s.after)).push(s); else runs.push([s]);
  for (const run of runs) { // strokes that carry on from each other are smoothed as one
    const p = run.flatMap(s => s.points), bent = p.map(([x, y]) => joins.some(j => Math.hypot(X(j) + .5 - x, Y(j) + .5 - y) < nib * 1.1));
    for (let i = 0; i < p.length; i++) {
      if (!bent[i]) continue;
      let e = i;
      while (e < p.length && bent[e]) e++;
      const a = i - 1, reach = Math.round(nib);
      if (a >= reach && e + reach < p.length) { // a curve that leaves and arrives in the direction of the stroke
        const n = e - a, A = p[a], B = p[e], d = Math.hypot(B[0] - A[0], B[1] - A[1]);
        const way = (from, to) => { const l = Math.hypot(to[0] - from[0], to[1] - from[1]) || 1; return [0, 1].map(k => (to[k] - from[k]) / l * d); };
        const u = way(p[a - reach], A), v = way(B, p[e + reach]);
        if (u[0] * v[0] + u[1] * v[1] > 0) for (let k = 1; k < n; k++) {
          const t = k / n, t2 = t * t, t3 = t2 * t;
          p[a + k] = [0, 1].map(c => (2 * t3 - 3 * t2 + 1) * A[c] + (t3 - 2 * t2 + t) * u[c] + (3 * t2 - 2 * t3) * B[c] + (t3 - t2) * v[c]);
        }
      }
      i = e;
    }
    const smooth = mean(mean(p, Math.round(nib)), Math.round(nib * .6));
    let from = 0;
    for (const s of run) { const n = s.points.length; s.points = smooth.slice(Math.max(0, from - 1), from + n); from += n; }
  }
  // Where a stroke starts or stops against another one, let it run on into that line. A hand traces back along
  // what it has just written, and a pen set down right beside it would leave a bump.
  const gap = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  const runOn = (from, inner, others, most) => {
    if (!others.some(q => gap(q, from) < nib * 1.6)) return [];
    const l = gap(from, inner) || 1, vx = (from[0] - inner[0]) / l, vy = (from[1] - inner[1]) / l;
    let best = 0, to = null;
    for (const q of others) {
      const x = q[0] - from[0], y = q[1] - from[1], along = x * vx + y * vy, off = Math.abs(x * vy - y * vx);
      if (along > 1 && along < most && off < PEN * .4 && along * .2 - off > best) { best = along * .2 - off; to = q; }
    }
    if (!to) return [];
    const n = Math.ceil(gap(from, to));
    return Array.from({ length: n }, (_, i) => [0, 1].map(k => from[k] + (to[k] - from[k]) * (i + 1) / n));
  };
  const inked = [];
  for (const s of strokes) {
    const p = s.points, some = Math.round(nib * 2);
    if (!s.dot && p.length > some * 2) {
      const own = p.slice(0, Math.max(0, p.length - Math.round(PEN * 3)));
      const lead = s.after ? [] : runOn(p[0], p[some], inked, PEN * 3.5).reverse();
      const tail = strokes.some(o => o.after === s) ? [] : runOn(p.at(-1), p.at(-1 - some), [...inked, ...own], PEN * 2);
      if (lead.length || tail.length) s.points = mean([...lead, ...p, ...tail], Math.round(nib * .8));
    }
    inked.push(...p);
  }
  let total = 0, tip = null;
  for (const s of strokes) {
    const [x0, y0] = s.points[0];
    if (tip) total += Math.min(SIZE * .5, .35 * Math.hypot(tip[0] - x0, tip[1] - y0)); // a short hop through the air
    s.at = s.points.map((q, i) => total += i ? Math.hypot(q[0] - s.points[i - 1][0], q[1] - s.points[i - 1][1]) : 0);
    if (s.dot) total += PEN; // a dot takes a moment too
    s.end = total;
    tip = s.points.at(-1);
  }
  return { w, h, strokes, total, pen: PEN };
}

// Draws the text as written up to t, from 0 to 1.
function drawHandwriting(canvas, { w, strokes, total, pen }, t) {
  const now = total * (t - .7 * Math.sin(2 * Math.PI * t) / (2 * Math.PI)); // eases in and out, like a hand
  const ctx = canvas.getContext('2d'), scale = canvas.width / w;
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  ctx.clearRect(0, 0, w, canvas.height / scale);
  ctx.strokeStyle = ctx.fillStyle = '#fff';
  ctx.lineWidth = pen;
  ctx.lineCap = ctx.lineJoin = 'round';
  for (const { points, at, dot, end } of strokes) {
    if (t < 1 && now <= at[0]) break;
    ctx.beginPath();
    if (dot) {
      ctx.arc(...points[points.length >> 1], pen * .68 * (t < 1 ? Math.min(1, (now - at[0]) / (end - at[0])) : 1), 0, 7);
      ctx.fill();
      continue;
    }
    ctx.moveTo(...points[0]);
    for (let i = 1; i < points.length; i++) {
      if (t < 1 && at[i] > now) { // the pen is somewhere between two points
        const [x, y] = points[i - 1], k = (now - at[i - 1]) / (at[i] - at[i - 1]);
        ctx.lineTo(x + (points[i][0] - x) * k, y + (points[i][1] - y) * k);
        break;
      }
      ctx.lineTo(...points[i]);
    }
    ctx.stroke();
  }
}
