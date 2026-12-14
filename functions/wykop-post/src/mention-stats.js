import { activityTrends, compareMetrics } from './archive-metrics.js';
import { dailySummaries, handle, parse, quoteHistory, searchHistory, tomekHistory } from './archive-text.js';

const warsaw = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Warsaw' });
export const warsawDay = date => warsaw.format(date);

export const activityColumns = {
  posts: 'mostEntriesLast24h',
  comments: 'mostCommentsLast24h',
  combined: 'mostCombinedLast24h',
};

export const categories = [...Object.keys(activityColumns), 'tripleCrowns'];

export function validDate(value) {
  if (typeof value !== 'string' || !/^20\d\d-\d\d-\d\d$/.test(value)) return false;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
}

function leaders(text) {
  const name = parse(text)?.username;
  if (typeof name !== 'string') return new Set();
  return new Set(name.split(',').map(handle).filter(Boolean));
}

function countLeaders(days) {
  const totals = Object.fromEntries(categories.map(key => [key, 0]));
  const counts = Object.fromEntries(categories.map(key => [key, new Map()]));
  for (const row of days) {
    const winners = Object.fromEntries(Object.entries(activityColumns)
      .map(([key, field]) => [key, leaders(row[field])]));
    // A day can have all three rankings without anyone winning all three.
    if (Object.values(winners).every(names => names.size)) {
      winners.tripleCrowns = new Set([...winners.combined].filter(user =>
        winners.posts.has(user) && winners.comments.has(user)));
    }
    for (const [key, names] of Object.entries(winners)) {
      if (!names.size && key !== 'tripleCrowns') continue;
      totals[key]++;
      for (const user of names) counts[key].set(user, (counts[key].get(user) ?? 0) + 1);
    }
  }
  return { totals, counts };
}

function activity(days, { username, category }) {
  const { totals, counts } = countLeaders(days);
  if (username) {
    const user = handle(username);
    return {
      user, rankedDays: totals,
      daysInFirstPlace: Object.fromEntries(Object.entries(counts).map(([key, map]) => [key, totals[key] ? map.get(user) ?? 0 : null])),
    };
  }
  const ranking = [...counts[category]].sort(([a, x], [b, y]) => y - x || a.localeCompare(b));
  return {
    category, rankedDays: totals[category],
    leaders: ranking.slice(0, 10).map(([user, daysInFirstPlace]) => ({ user, daysInFirstPlace })),
    moreTiedAtCutoff: ranking.length > 10 && ranking[9][1] === ranking[10][1],
  };
}

// Only the daily winners are archived. Compare their frequency using each
// period's own denominator, including people present in just one period.
function compareUserActivity(days, { category, username, from, to, compareFrom, compareTo }) {
  const period = (start, end) => {
    const { totals, counts } = countLeaders(days.filter(d => start <= d.date && d.date <= end));
    return {
      coverage: { from: start, to: end, rankedDays: totals[category] },
      wins: counts[category],
    };
  };
  const earlier = period(from, to);
  const later = period(compareFrom, compareTo);
  const first = earlier.coverage, second = later.coverage;
  const result = { category, measure: 'shareOfRankedDaysInFirstPlace', first, second };
  if (!first.rankedDays || !second.rankedDays) return { ...result, comparable: false };

  const denominator = first.rankedDays * second.rankedDays;
  function change(user) {
    const firstWins = earlier.wins.get(user) ?? 0;
    const secondWins = later.wins.get(user) ?? 0;
    // Keep a common denominator until after sorting and checking ties.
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

function sentiment(rows, { below, above }, extremes) {
  const points = rows.filter(row => Number.isInteger(row.sentiment) && row.sentiment >= 0 && row.sentiment <= 100)
    .map(row => ({ date: row.date, index: row.sentiment }));
  if (!points.length) return { readings: 0 };
  const minimum = points.reduce((a, b) => a.index < b.index ? a : b);
  const maximum = points.reduce((a, b) => a.index > b.index ? a : b);
  if (extremes) return { readings: points.length, minimum, maximum };
  const result = {
    dailyReadings: points.length,
    average: Number((points.reduce((sum, p) => sum + p.index, 0) / points.length).toFixed(2)),
    minimum, maximum, recent: points.slice(-14),
  };
  if (below != null || above != null) {
    const matches = points.filter(p => below != null ? p.index < below : p.index > above);
    result.threshold = { below, above, days: matches.length, latest: matches.at(-1) ?? null };
  }
  return result;
}

const normalize = value => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const aliases = [
  ['nvidia', 'nvda'], ['microsoft', 'msft', 'okniorz'], ['micron', 'mu'],
  ['xtb', 'szczur'], ['orlen', 'olejorz'], ['bitcoin', 'btc'],
];

function topics(days, topic) {
  const key = normalize(topic);
  const terms = aliases.find(group => group.includes(key)) ?? [key];
  const months = new Map();
  let lists = 0, appearances = 0;
  for (const row of days) {
    const items = parse(row.mostDiscussed);
    if (!Array.isArray(items)) continue;
    // January's legacy lists were strings like "Microsoft - explanation".
    const assets = items.slice(0, 3).map(item => typeof item === 'string'
      ? item.split(/\s+[-–—]\s+|:\s+/, 1)[0] : item?.asset)
      .filter(asset => typeof asset === 'string' && asset.trim()).map(normalize);
    if (!assets.length) continue;
    const month = row.date.slice(0, 7);
    if (!months.has(month)) months.set(month, { month, lists: 0, appearances: 0 });
    lists++;
    months.get(month).lists++;
    if (assets.some(asset => terms.some(term => ` ${asset} `.includes(` ${term} `)))) {
      appearances++;
      months.get(month).appearances++;
    }
  }
  return { topic, lists, appearances, monthly: [...months.values()] };
}

function earnings(rows, { symbol, from, to }) {
  const reports = new Map();
  for (const row of rows) {
    if (row.posted !== true) continue;
    const items = parse(row.earnings);
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (item?.symbol !== symbol || !validDate(item.date) || item.date < from || item.date > to) continue;
      const report = { date: item.date };
      for (const field of ['epsActual', 'epsEstimated', 'revenueActual', 'revenueEstimate']) {
        if (Number.isFinite(item[field])) report[field] = item[field];
      }
      if (report.epsActual == null && report.revenueActual == null) continue;
      if (item.epsSource === 'SEC EDGAR (GAAP)') report.gaapEps = true;
      reports.set(item.date, report);
    }
  }
  return { symbol, reports: [...reports.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 8) };
}

export function summarize(name, args, rows) {
  if (name === 'getEarningsHistory') return earnings(rows, args);
  // Input is ordered by creation time. Keep the final snapshot for each Warsaw day.
  const from = args.compareFrom && args.compareFrom < args.from ? args.compareFrom : args.from;
  const to = args.compareTo && args.compareTo > args.to ? args.compareTo : args.to;
  const readings = rows.map(row => ({ ...row, date: warsawDay(new Date(row.$createdAt)) }))
    .filter(row => row.date >= from && row.date <= to);
  if (name === 'getSentimentExtremes') return sentiment(readings, args, true);
  if (name === 'getTomekHistory') return tomekHistory(readings, args.term);
  const daily = [...new Map(readings.map(row => [row.date, row])).values()];
  switch (name) {
    case 'getDailySummaries': return dailySummaries(daily);
    case 'getQuoteHistory': return quoteHistory(daily, args);
    case 'searchHistory': return searchHistory(daily, args.term);
    case 'getActivityTrends': return activityTrends(daily, args.metric);
    case 'compareMetrics': return compareMetrics(daily, args);
    case 'getSentimentHistory': return sentiment(daily, args, false);
    case 'compareUserActivity': return compareUserActivity(daily, args);
    case 'getUserStats':
    case 'getActivityLeaderboard': return activity(daily, args);
    case 'getTopicTrends': return topics(daily, args.topic);
    default: throw new Error('Unknown statistic');
  }
}
