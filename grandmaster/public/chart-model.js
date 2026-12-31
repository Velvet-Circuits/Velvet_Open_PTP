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
