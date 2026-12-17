import { dayMs, leaderColumns } from './archive-schema.js';
import { handle } from './archive-text.js';

const round = n => Number(n.toFixed(3));
const average = values => values.reduce((sum, n) => sum + n, 0) / values.length;

function series(rows, field) {
  return rows.filter(row => Number.isFinite(row[field]))
    .map(row => ({ date: row.date, value: row[field], ...(row.symbol && { symbol: row.symbol }) }));
}

function describe(points) {
  if (!points.length) return { count: 0 };
  return {
    count: points.length,
    first: points[0], last: points.at(-1),
    change: round(points.at(-1).value - points[0].value),
    average: round(average(points.map(p => p.value))),
    minimum: points.reduce((a, b) => a.value < b.value ? a : b),
    maximum: points.reduce((a, b) => a.value > b.value ? a : b),
  };
}

function correlation(rows, field, otherField) {
  const pairs = rows.filter(d => Number.isFinite(d[field]) && Number.isFinite(d[otherField]));
  const result = { pairedRecords: pairs.length, pearson: null };
  if (pairs.length < 3) return result;
  const x = pairs.map(d => d[field]);
  const y = pairs.map(d => d[otherField]);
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

function streak(rows) {
  let current = null, longest = null;
  for (const { date } of rows) {
    const contiguous = current && Date.parse(date) - Date.parse(current.to) === dayMs;
    current = contiguous ? { ...current, to: date, days: current.days + 1 } : { from: date, to: date, days: 1 };
    if (!longest || current.days >= longest.days) longest = current;
  }
  return { longest };
}

function frequencies(rows, field) {
  const counts = new Map();
  let available = 0;
  for (const row of rows) {
    if (!row[field]) continue;
    available++;
    for (const value of row[field]) counts.set(value, (counts.get(value) ?? 0) + 1);
  }
  return { counts, available };
}

function frequency(rows, { field, username }) {
  if (!field && username) {
    const user = handle(username);
    const rankings = {};
    for (const key of [...Object.keys(leaderColumns), 'tripleCrowns']) {
      const { counts, available } = frequencies(rows, key);
      rankings[key] = { available, wins: available ? counts.get(user) ?? 0 : null };
    }
    return { user, rankings };
  }
  const { counts, available } = frequencies(rows, field);
  if (username) {
    const user = handle(username);
    return { available, user, wins: available ? counts.get(user) ?? 0 : null };
  }
  const ranking = [...counts].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return {
    available, leaders: ranking.slice(0, 10).map(([value, count]) => ({ value, count })),
    moreTiedAtCutoff: ranking.length > 10 && ranking[9][1] === ranking[10][1],
  };
}

// Compare leader shares using each period's own denominator. A recorded
// ranking with no triple winner is still an observation for that category.
function shareChange(rows, { field, username, from, to, compareFrom, compareTo }) {
  const period = (start, end) => {
    const { counts, available } = frequencies(rows.filter(r => start <= r.date && r.date <= end), field);
    return { coverage: { from: start, to: end, rankedDays: available }, wins: counts };
  };
  const earlier = period(from, to), later = period(compareFrom, compareTo);
  const first = earlier.coverage, second = later.coverage;
  const result = { first, second };
  if (!first.rankedDays || !second.rankedDays) return { ...result, comparable: false };

  const denominator = first.rankedDays * second.rankedDays;
  function change(user) {
    const firstWins = earlier.wins.get(user) ?? 0;
    const secondWins = later.wins.get(user) ?? 0;
    return { user, firstWins, secondWins, delta: secondWins * first.rankedDays - firstWins * second.rankedDays };
  }
  const format = ({ user, firstWins, secondWins, delta }) => ({
    user, firstWins, secondWins, changePercentagePoints: Number((100 * delta / denominator).toFixed(2)),
  });
  if (username) return { ...result, comparable: true, individual: format(change(handle(username))) };

  const users = new Set([...earlier.wins.keys(), ...later.wins.keys()]);
  const changes = [...users].map(change);
  function top(sign) {
    const sorted = changes.filter(c => sign * c.delta > 0)
      .sort((a, b) => sign * (b.delta - a.delta) || a.user.localeCompare(b.user));
    return {
      users: sorted.slice(0, 5).map(format),
      tiedForFirst: sorted.filter(c => c.delta === sorted[0].delta).length,
      moreTiedAtCutoff: sorted.length > 5 && sorted[4].delta === sorted[5].delta,
    };
  }
  return { ...result, comparable: true, declines: top(-1), gains: top(1) };
}

function compare(rows, { field, from, to, compareFrom, compareTo }) {
  const points = series(rows, field);
  const period = (start, end) => points.filter(p => p.date >= start && p.date <= end);
  const first = period(from, to), second = period(compareFrom, compareTo);
  return {
    first: { from, to, ...describe(first) },
    second: { from: compareFrom, to: compareTo, ...describe(second) },
    secondMinusFirstMean: first.length && second.length
      ? round(average(second.map(p => p.value)) - average(first.map(p => p.value))) : null,
  };
}

function measure(rows, { field, operation }) {
  if (operation === 'count') return { count: rows.length };
  if (operation === 'distinctDays') return { count: new Set(rows.map(r => r.date)).size };
  const stats = describe(series(rows, field));
  if (operation === 'stats') return stats;
  const key = { min: 'minimum', max: 'maximum', average: 'average' }[operation];
  return { count: stats.count, [key]: stats[key] ?? null };
}

function groupKey(row, field) {
  if (field === 'month') return row.date.slice(0, 7);
  if (field === 'weekday') return ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][new Date(row.date).getUTCDay()];
  return row[field];
}

export function aggregate(rows, args, available) {
  const { operation, field, otherField } = args;
  if (operation === 'correlation') return correlation(rows, field, otherField);
  if (operation === 'streak') return streak(rows);
  if (operation === 'compare') return compare(rows, args);
  if (operation === 'shareChange') return shareChange(rows, args);
  if (operation === 'frequency') return frequency(rows, args);
  const groupBy = operation === 'trend' ? 'month' : args.groupBy;
  if (!groupBy) return measure(rows, args);

  const groups = new Map();
  const calendar = groupBy === 'month' || groupBy === 'weekday';
  if (calendar) {
    for (const row of available) {
      const key = groupKey(row, groupBy);
      if (!groups.has(key)) groups.set(key, { available: 0, rows: [] });
      groups.get(key).available++;
    }
  }
  for (const row of rows) {
    const key = groupKey(row, groupBy);
    if (!groups.has(key)) groups.set(key, { rows: [] });
    groups.get(key).rows.push(row);
  }
  const results = [...groups].map(([key, group]) => ({
    key, available: group.available,
    ...measure(group.rows, operation === 'trend' ? { field, operation: 'average' } : args),
  }));
  if (!calendar) results.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
  return {
    ...(operation === 'trend' && describe(series(rows, field))),
    groupBy, groups: results.slice(0, 15), totalGroups: results.length,
    moreTiedAtCutoff: results.length > 15 && results[14].count === results[15].count,
  };
}
