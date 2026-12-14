export const metrics = {
  index: 'sentiment',
  posts: 'entriesLast24h',
  users: 'uniqueUsersLast24h',
  followers: 'followers',
};

const dayMs = 86_400_000;
const round = n => Number(n.toFixed(3));
const average = values => values.reduce((sum, n) => sum + n, 0) / values.length;

function series(days, metric) {
  const column = metrics[metric];
  return days.filter(row => Number.isFinite(row[column]))
    .map(row => ({ date: row.date, value: row[column] }));
}

function describe(points) {
  if (!points.length) return { days: 0 };
  return {
    days: points.length,
    first: points[0], last: points.at(-1),
    change: points.at(-1).value - points[0].value,
    average: round(average(points.map(p => p.value))),
    minimum: points.reduce((a, b) => a.value < b.value ? a : b),
    maximum: points.reduce((a, b) => a.value > b.value ? a : b),
  };
}

export function activityTrends(days, metric) {
  const points = series(days, metric);
  const months = new Map();
  for (const point of points) {
    const month = point.date.slice(0, 7);
    if (!months.has(month)) months.set(month, []);
    months.get(month).push(point.value);
  }
  // Posts and users describe rolling 24-hour windows. Never sum them.
  return {
    metric, ...describe(points),
    monthly: [...months].map(([month, values]) => ({
      month, days: values.length, average: round(average(values)), last: values.at(-1),
    })),
  };
}

function correlation(days, metric, otherMetric) {
  const pairs = days.filter(d => Number.isFinite(d[metrics[metric]]) && Number.isFinite(d[metrics[otherMetric]]));
  const result = { metric, otherMetric, pairedDays: pairs.length, pearson: null };
  if (pairs.length < 3) return result;
  const x = pairs.map(d => d[metrics[metric]]);
  const y = pairs.map(d => d[metrics[otherMetric]]);
  const meanX = average(x), meanY = average(y);
  let xx = 0, yy = 0, xy = 0;
  for (let i = 0; i < pairs.length; i++) {
    const dx = x[i] - meanX, dy = y[i] - meanY;
    xx += dx * dx;
    yy += dy * dy;
    xy += dx * dy;
  }
  if (xx && yy) result.pearson = round(xy / Math.sqrt(xx * yy));
  return result;
}

function streak(points, { metric, below, above }) {
  let current = null, longest = null;
  for (const point of points) {
    if (!(below != null ? point.value < below : point.value > above)) {
      current = null;
      continue;
    }
    const contiguous = current && Date.parse(point.date) - Date.parse(current.to) === dayMs;
    current = contiguous
      ? { ...current, to: point.date, days: current.days + 1 }
      : { from: point.date, to: point.date, days: 1 };
    if (!longest || current.days >= longest.days) longest = current;
  }
  return { metric, above, below, observedDays: points.length, longest };
}

export function compareMetrics(days, args) {
  const { operation, metric, otherMetric, from, to, compareFrom, compareTo } = args;
  if (operation === 'correlation') return correlation(days, metric, otherMetric);
  const points = series(days, metric);
  if (operation === 'streak') return streak(points, args);
  const period = (start, end) => points.filter(p => p.date >= start && p.date <= end);
  const first = period(from, to), second = period(compareFrom, compareTo);
  return {
    metric,
    first: { from, to, ...describe(first) },
    second: { from: compareFrom, to: compareTo, ...describe(second) },
    secondMinusFirstMean: first.length && second.length
      ? round(average(second.map(p => p.value)) - average(first.map(p => p.value)))
      : null,
  };
}
