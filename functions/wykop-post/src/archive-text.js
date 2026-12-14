export function parse(text) {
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

function fold(text) {
  return text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().replaceAll('ł', 'l');
}

function excerpt(text, term, limit) {
  if (!text) return null;
  const index = term ? fold(text).indexOf(fold(term)) : 0;
  if (index < 0) return null;
  const start = Math.max(0, index - Math.floor(limit / 3));
  return (start ? '…' : '') + text.slice(start, start + limit) + (text.length > start + limit ? '…' : '');
}

function selectedTopics(row) {
  const topics = parse(row.mostDiscussed);
  if (!Array.isArray(topics)) return [];
  return topics.slice(0, 3).map(item => typeof item === 'string'
    ? clean(item) : [clean(item?.asset), clean(item?.reasoning)].filter(Boolean).join(' — ')).filter(Boolean);
}

export function dailySummaries(days) {
  const available = days.filter(row => clean(row.summary));
  return {
    availableDays: available.length,
    latest: available.slice(-3).map(row => ({
      date: row.date, index: Number.isFinite(row.sentiment) ? row.sentiment : null,
      summary: excerpt(clean(row.summary), null, 550),
      topics: selectedTopics(row).map(text => excerpt(text, null, 95)),
    })),
  };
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

export function tomekHistory(readings, term) {
  const videos = new Map();
  for (const row of readings) {
    const item = video(row);
    if (!item) continue;
    const text = excerpt([item.title, item.analysis].filter(Boolean).join(' — '), term, 550);
    if (text) videos.set(item.key, { analysisDate: row.date, publishedAt: item.publishedAt, excerpt: text });
  }
  return { term, matchingVideos: videos.size, latest: [...videos.values()].sort((a, b) =>
    b.analysisDate.localeCompare(a.analysisDate)).slice(0, 4) };
}

export function searchHistory(days, term) {
  const matches = [];
  let availableDays = 0;
  for (const row of days) {
    const item = video(row);
    const sources = [
      ['summary', clean(row.summary)],
      ...selectedTopics(row).map(text => ['topic', text]),
      ['tomek', item ? item.title + ' — ' + item.analysis : ''],
    ];
    if (sources.some(([, text]) => text)) availableDays++;
    for (const [source, text] of sources) {
      const found = excerpt(text, term, 300);
      if (found) {
        matches.push({ date: row.date, source, excerpt: found });
        break;
      }
    }
  }
  return { term, availableDays, matchingDays: matches.length, first: matches[0]?.date ?? null, latest: matches.slice(-5) };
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
  return { user, mood, text };
}

export function quoteHistory(days, { username, mood, term }) {
  const user = handle(username);
  const counts = new Map();
  const examples = [];
  let daysWithQuotes = 0;
  for (const row of days) {
    const items = parse(row.topQuotes);
    if (!Array.isArray(items)) continue;
    const quotes = items.slice(0, 3).map(quote).filter(Boolean);
    if (quotes.length) daysWithQuotes++;
    const seen = new Set();
    for (const q of quotes) {
      if (user && user !== q.user) continue;
      const text = excerpt(q.text, term, 220);
      if (!text) continue;
      if (!counts.has(q.user)) counts.set(q.user, {
        user: q.user, quotedDays: 0, bullish: 0, bearish: 0, neutral: 0, unknown: 0,
      });
      const record = counts.get(q.user);
      if (!seen.has(q.user)) record.quotedDays++;
      seen.add(q.user);
      record[q.mood]++;
      if (!mood || q.mood === mood) examples.push({ date: row.date, user: q.user, mood: q.mood, excerpt: text });
    }
  }
  const sortBy = mood ?? 'quotedDays';
  const ranking = [...counts.values()].filter(c => c[sortBy] || user)
    .sort((a, b) => b[sortBy] - a[sortBy] || a.user.localeCompare(b.user));
  return {
    user, term, sortBy, daysWithQuotes, leaders: ranking.slice(0, 10),
    examples: user || term ? examples.slice(-4) : [],
  };
}
