import { leaderColumns, validDate, warsawDay } from './archive-schema.js';

function parse(text) {
  try { return JSON.parse(text); } catch { return null; }
}

export function handle(value) {
  if (typeof value !== 'string') return null;
  const name = value.trim().replace(/^@/, '').toLowerCase();
  if (!/^[a-z0-9_-]{1,40}$/.test(name)) return null;
  return name === 'vladi_putin' ? 'el_vladi' : name;
}

// Public text is untrusted evidence. Never forward stored links, markup or
// metadata. These excerpts enter the final answer turn only.
function clean(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/(?:https?:\/\/|www\.)\S+|<[^>]*>|[\p{Cc}\p{Cf}@]/giu, ' ')
    .replace(/\s+/g, ' ').trim();
}

export function fold(text) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ł', 'l');
}

export function excerpt(text, term, limit) {
  if (!text) return null;
  const index = term ? fold(text).indexOf(fold(term)) : 0;
  if (index < 0) return null;
  const start = Math.max(0, index - Math.floor(limit / 3));
  return (start ? '…' : '') + text.slice(start, start + limit) + (text.length > start + limit ? '…' : '');
}

function selectedTopics(row) {
  const topics = parse(row.mostDiscussed);
  const assets = new Set(), explanations = [];
  if (Array.isArray(topics)) {
    for (const item of topics.slice(0, 3)) {
      const legacy = typeof item === 'string';
      const asset = legacy ? clean(item).split(/\s+[-–—]\s+|:\s+/, 1)[0].trim() : clean(item?.asset);
      if (asset) assets.add(asset.slice(0, 80));
      const explanation = legacy ? clean(item) : [asset, clean(item?.reasoning)].filter(Boolean).join(' — ');
      if (explanation) explanations.push(explanation);
    }
  }
  return { topics: assets.size ? [...assets] : null, explanations };
}

function video(row) {
  const item = parse(row.tomekAnalysis);
  const analysis = clean(item?.analysis);
  if (!analysis) return null;
  const title = clean(item.videoTitle);
  const published = typeof item.videoPublishedAt === 'string' ? Date.parse(item.videoPublishedAt) : NaN;
  // One video can appear in multiple index updates during the 48-hour window.
  const key = typeof item.videoUrl === 'string' && item.videoUrl ? item.videoUrl : title || analysis;
  return { key, title, analysis, publishedAt: Number.isFinite(published) ? new Date(published).toISOString() : null };
}

function quote(item) {
  if (typeof item === 'string') {
    const match = item.match(/^@?([\w-]+)\s*(?:\((\w+)\)\s*[:–-]?|:)\s*(.*)$/s);
    if (!match) return null;
    item = { username: match[1], sentiment: match[2], quote: match[3] };
  }
  const user = handle(item?.username);
  const text = clean(item?.quote);
  if (!user || !text) return null;
  const label = clean(item.sentiment).toLowerCase().replace(/^neutralny$/, 'neutral');
  const mood = ['bullish', 'bearish', 'neutral'].includes(label) ? label : 'unknown';
  return { user, mood, quote: text };
}

function leaders(value) {
  const names = parse(value)?.username;
  if (typeof names !== 'string') return null;
  const unique = new Set(names.split(',').map(handle).filter(Boolean));
  return unique.size ? [...unique] : null;
}

function snapshot(row, date) {
  const winners = Object.fromEntries(Object.entries(leaderColumns).map(([key, column]) => [key, leaders(row[column])]));
  const { postLeaders, commentLeaders, combinedLeaders } = winners;
  const tripleCrowns = postLeaders && commentLeaders && combinedLeaders
    ? combinedLeaders.filter(user => postLeaders.includes(user) && commentLeaders.includes(user)) : null;
  const summary = clean(row.summary);
  const { topics, explanations } = selectedTopics(row);
  const item = video(row);
  const commentary = [summary, ...explanations, item?.title, item?.analysis].filter(Boolean).join('\n');
  return {
    date, index: Number.isInteger(row.sentiment) && row.sentiment >= 0 && row.sentiment <= 100 ? row.sentiment : null,
    posts: number(row.entriesLast24h), users: number(row.uniqueUsersLast24h), followers: number(row.followers),
    ...winners, tripleCrowns, summary: summary || null, commentary: commentary || null,
    topics,
  };
}

const number = value => Number.isFinite(value) ? value : null;

function reports(rows, inRange) {
  const bySymbolDate = new Map();
  for (const row of rows) {
    if (row.posted !== true) continue;
    const items = parse(row.earnings);
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (!validDate(item?.date) || !inRange(item.date) || typeof item.symbol !== 'string' ||
          !/^[A-Za-z][A-Za-z0-9.-]{0,9}$/.test(item.symbol)) continue;
      const symbol = item.symbol.toUpperCase();
      const report = { date: item.date, symbol, gaapEps: item.epsSource === 'SEC EDGAR (GAAP)' };
      for (const key of ['epsActual', 'epsEstimated', 'revenueActual', 'revenueEstimate', 'surprise']) {
        report[key] = number(item[key]);
      }
      if (report.epsActual !== null || report.revenueActual !== null) {
        bySymbolDate.set(`${symbol}/${item.date}`, report);
      }
    }
  }
  return [...bySymbolDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

// Appwrite orders by creation time. Materialize known fields into fresh
// records, even when another request in this batch selected more columns.
export function recordsFor(rows, { table, view, from, to, compareFrom, compareTo }) {
  const inRange = date => (date >= from && date <= to) || (compareFrom && date >= compareFrom && date <= compareTo);
  if (table === 'earnings') return reports(rows, inRange);
  const records = [], daily = new Map(), videos = new Map();
  for (const row of rows) {
    const date = warsawDay(new Date(row.$createdAt));
    if (!inRange(date)) continue;
    if (view === 'videos') {
      const item = video(row);
      if (item) videos.set(item.key, { date, title: item.title, analysis: item.analysis, publishedAt: item.publishedAt });
    } else if (view === 'readings') records.push(snapshot(row, date));
    else daily.set(date, row);
  }
  if (view === 'videos') return [...videos.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const [date, row] of daily) {
    if (view === 'quotes') {
      const items = parse(row.topQuotes);
      if (Array.isArray(items)) {
        for (const item of items.slice(0, 3).map(quote).filter(Boolean)) records.push({ date, ...item });
      }
    } else records.push(snapshot(row, date));
  }
  return records;
}
