import { Query } from 'node-appwrite';
import { metrics } from './archive-metrics.js';
import { activityColumns } from './mention-stats.js';

// Use the same public access as the charts. Never attach the bot's API key,
// accept an arbitrary URL or fall back to privileged reads on access errors.
// The SDK supplies query encoding. REST allows a single abort signal across pages.
export async function readPublicHistory(group, earnings, signal) {
  const table = earnings ? 'earnings' : 'sentiment';
  const columns = new Set(['$id', '$createdAt']);
  for (const { name, args } of group) {
    switch (name) {
      case 'compareUserActivity':
      case 'getActivityLeaderboard':
      case 'getUserStats':
        if (name !== 'getUserStats' && args.category !== 'tripleCrowns') {
          columns.add(activityColumns[args.category]);
          break;
        }
        for (const column of Object.values(activityColumns)) columns.add(column);
        break;
      case 'getDailySummaries':
        columns.add('summary');
        columns.add('sentiment');
        columns.add('mostDiscussed');
        break;
      case 'getQuoteHistory': columns.add('topQuotes'); break;
      case 'getTomekHistory': columns.add('tomekAnalysis'); break;
      case 'searchHistory':
        columns.add('summary');
        columns.add('mostDiscussed');
        columns.add('tomekAnalysis');
        break;
      case 'getActivityTrends':
      case 'compareMetrics':
        columns.add(metrics[args.metric]);
        if (args.otherMetric) columns.add(metrics[args.otherMetric]);
        break;
      case 'getTopicTrends': columns.add('mostDiscussed'); break;
      case 'getEarningsHistory': columns.add('earnings'); columns.add('posted'); break;
      case 'getSentimentHistory':
      case 'getSentimentExtremes': columns.add('sentiment'); break;
      default: throw new Error('Unknown statistic');
    }
  }
  // Pad both sides for Warsaw time and US earnings dates, then filter
  // precisely by the local date of the reading or the report itself.
  const start = Math.min(...group.flatMap(({ args }) => [Date.parse(args.from), Date.parse(args.compareFrom ?? args.from)]));
  const end = Math.max(...group.flatMap(({ args }) => [Date.parse(args.to), Date.parse(args.compareTo ?? args.to)]));
  if (end - start >= 366 * 86_400_000) throw new Error('Combined time range too wide');
  const queries = [
    Query.select([...columns]),
    Query.greaterThanEqual('$createdAt', new Date(start - 86_400_000).toISOString()),
    Query.lessThan('$createdAt', new Date(end + 2 * 86_400_000).toISOString()),
    Query.orderAsc('$createdAt'), Query.limit(100),
  ];
  if (earnings) queries.push(Query.equal('posted', true));
  const rows = [];
  const maxPages = earnings ? 4 : 8;
  for (let page = 0; page < maxPages; page++) {
    const url = new URL(`https://fra.cloud.appwrite.io/v1/tablesdb/69617178003ac8ef4fba/tables/${table}/rows`);
    for (const query of queries) url.searchParams.append('queries[]', query);
    if (page) url.searchParams.append('queries[]', Query.cursorAfter(rows.at(-1).$id));
    const response = await fetch(url.href, {
      headers: { 'X-Appwrite-Project': 'wykopindex' }, signal, redirect: 'error',
    });
    if (!response.ok) throw new Error('Public statistics read failed');
    const result = await response.json();
    if (!Array.isArray(result.rows) || result.rows.length > 100) throw new Error('Invalid results');
    rows.push(...result.rows);
    if (result.rows.length < 100) return rows;
  }
  // Never present partial statistics as a complete date range.
  throw new Error('Public statistics page limit exceeded');
}
