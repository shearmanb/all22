// Theil-Sen line fitting, shared by Pay Dirt's FD-vs-DK exchange rate (arb.js)
// and its points-above-price column (value.js). Median of pairwise slopes and
// median intercept: robust on purpose, because in both uses the players worth
// finding are the outliers a least-squares line would bend toward.
function median(xs) {
  const s = xs.slice().sort((a, b) => a - b);
  const n = s.length;
  if (!n) return null;
  return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2;
}

// Theil–Sen line through points [{x, y}]. null when every x is the same.
function theilSen(pts) {
  const slopes = [];
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      const dx = pts[j].x - pts[i].x;
      if (dx !== 0) slopes.push((pts[j].y - pts[i].y) / dx);
    }
  }
  if (!slopes.length) return null;
  const slope = median(slopes);
  const intercept = median(pts.map((p) => p.y - slope * p.x));
  return { slope, intercept, n: pts.length };
}

module.exports = { theilSen, median };
