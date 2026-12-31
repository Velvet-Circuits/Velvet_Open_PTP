// Real measurement timestamps, not dashboard poll slots, define PHC geometry.
// The managed engine produces ten-second summaries (one-second measurements
// for individual mode). A missing interval is shown as a break, not a zero.
export function phcPlotPoints(rows, field, maxGapMs) {
  const unique = new Map();
  for (const row of rows) {
    const time = Date.parse(row.timestamp);
    if (Number.isFinite(time) && Number.isFinite(row[field])) unique.set(time, row[field]);
  }
  return [...unique].sort((a,b) => a[0]-b[0]).map(([time,value],i,all) => ({
    time, value, connect: i > 0 && time - all[i-1][0] <= maxGapMs
  }));
}

// Both charts share a fixed time window ending at the latest server sample.
export function rollingWindow(statusRows, phcRows, minutes = 10) {
  const times = [...statusRows, ...phcRows].map(row => Date.parse(row.timestamp)).filter(Number.isFinite);
  const end = times.length ? Math.max(...times) : Date.now();
  return { start: end - (minutes === 20 ? 20 : 10) * 60000, end };
}

export function windowedPoints(rows, field, maxGapMs, window, breakOnMissing = false) {
  const unique = new Map();
  for (const row of rows) {
    const time = Date.parse(row.timestamp);
    if (Number.isFinite(time) && time >= window.start && time <= window.end &&
        (breakOnMissing || Number.isFinite(row[field]))) unique.set(time, row[field]);
  }
  const result = [];
  let previous = null;
  for (const [time, value] of [...unique].sort((a,b) => a[0]-b[0])) {
    if (!Number.isFinite(value)) { previous = null; continue; }
    result.push({ time, value, connect: previous !== null && time - previous <= maxGapMs });
    previous = time;
  }
  return result;
}

// Preserve the full visible range, changing only display units (not samples).
export function axisScale(points, baseUnit) {
  const peak = Math.max(0, ...points.map(p => Math.abs(p.value)));
  const units = baseUnit === 'ns' ? [['s', 1e9], ['ms', 1e6], ['µs', 1e3], ['ns', 1]] :
    [['s', 1e6], ['ms', 1e3], ['µs', 1]];
  const [unit, factor] = units.find(([,factor]) => peak >= factor) || units.at(-1);
  return { bound: Math.max(1, peak) * 1.15, unit, factor };
}

export function axisLabel(value, factor) {
  const scaled = value / factor;
  if (Math.abs(scaled) >= 10000) return scaled.toExponential(2);
  return String(Number(scaled.toPrecision(3)));
}
