import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize } from '../wykop-post/src/mention-stats.js';
import { addMentionStats } from '../wykop-post/src/mention-tools.js';

const range = { from: '2026-01-01', to: '2026-02-28' };
const row = (date, values) => ({ $createdAt: date + 'T11:00:00Z', ...values });
const stats = (name, args, rows) => summarize(name, { ...range, ...args }, rows);

test('summaries use final Warsaw snapshots and expose only bounded public fields', () => {
  const rows = [
    row('2025-12-31', { summary: 'outside' }),
    row('2026-01-01', { summary: 'morning' }),
    {
      $createdAt: '2026-01-01T22:59:59Z',
      summary: 'evening <img src="hidden"> https://example.com/private',
      sentiment: 42,
      topQuotes: 'unrelated',
      mostDiscussed: JSON.stringify([{ asset: 'ABC', reasoning: 'CEO', url: 'hidden' }]),
    },
    { $createdAt: '2026-01-01T23:00:00Z', summary: 'a'.repeat(950), mostDiscussed: 'invalid' },
  ];
  const result = stats('getDailySummaries', {}, rows);
  assert.equal(result.availableDays, 2);
  assert.deepEqual(result.latest[0], {
    date: '2026-01-01',
    index: 42,
    summary: 'evening',
    topics: ['ABC — CEO'],
  });
  assert.equal(result.latest[1].date, '2026-01-02');
  assert.equal(result.latest[1].summary.length, 551);
  assert.doesNotMatch(JSON.stringify(result), /outside|morning|hidden|example|unrelated/);
});

test('quotes merge legacy strings and structured quotes, keeping days and mood counts separate', () => {
  const rows = [
    row('2026-01-01', {
      topQuotes: JSON.stringify(['@vladi_putin (bullish) - zysk', 'el_Vladi (BEARISH): strata']),
    }),
    row('2026-01-02', {
      topQuotes: JSON.stringify([
        { username: '@el_Vladi', sentiment: 'NEUTRALNY', quote: 'nic', url: 'hidden' },
        { username: 'other', sentiment: 'BEARISH', quote: 'spadek' },
      ]),
    }),
    row('2026-01-03', { topQuotes: JSON.stringify(['other (bearish) "krach"', 'third: bez etykiety']) }),
    row('2026-01-04', { topQuotes: '{bad' }),
  ];
  const ranking = stats('getQuoteHistory', { mood: 'bearish' }, rows);
  assert.equal(ranking.daysWithQuotes, 3);
  assert.equal(ranking.leaders[0].user, 'other');
  assert.equal(ranking.leaders[0].bearish, 2);
  const user = stats('getQuoteHistory', { username: 'vladi_putin' }, rows);
  assert.deepEqual(user.leaders, [
    { user: 'el_vladi', quotedDays: 2, bullish: 1, bearish: 1, neutral: 1, unknown: 0 },
  ]);
  assert.equal(user.examples.length, 3);
  assert.doesNotMatch(JSON.stringify(user), /hidden/);
  assert.equal(stats('getQuoteHistory', { term: 'krach' }, rows).examples.length, 1);
});

test('Tomek uses intraday analyses, deduplicates repeated videos and separates publication dates', () => {
  const video = {
    videoTitle: 'Rynek',
    videoUrl: 'https://example.com/id',
    videoPublishedAt: '2025-12-31T16:00:00Z',
  };
  const rows = [
    row('2026-01-01', { tomekAnalysis: JSON.stringify({ ...video, analysis: 'Bitcoin rośnie' }) }),
    row('2026-01-02', { tomekAnalysis: JSON.stringify({ ...video, analysis: 'Bitcoin spada' }) }),
    { $createdAt: '2026-01-02T18:00:00Z', tomekAnalysis: null },
    row('2026-01-03', { tomekAnalysis: JSON.stringify({ videoTitle: 'Inny', analysis: 'złoto' }) }),
  ];
  const result = stats('getTomekHistory', { term: 'bitcoin' }, rows);
  assert.equal(result.matchingVideos, 1);
  assert.deepEqual(result.latest[0], {
    analysisDate: '2026-01-02',
    publishedAt: '2025-12-31T16:00:00.000Z',
    excerpt: 'Rynek — Bitcoin spada',
  });
  assert.equal(stats('getTomekHistory', {}, rows).matchingVideos, 2);
  assert.equal(stats('getTomekHistory', { term: 'ropa' }, rows).matchingVideos, 0);
});

test('literal search matches Polish text across selected sources once per day', () => {
  const rows = [
    row('2026-01-01', { summary: 'ZŁOTO w górę', mostDiscussed: '["złoto"]' }),
    row('2026-01-02', { mostDiscussed: '[{"asset":"Metale","reasoning":"złoto traci","url":"hidden"}]' }),
    row('2026-01-03', {
      tomekAnalysis: JSON.stringify({ analysis: 'x'.repeat(450) + ' złoto', videoUrl: 'hidden' }),
    }),
    row('2026-01-04', { topQuotes: '["złoto"]', summary: 'brak dopasowania' }),
  ];
  const result = stats('searchHistory', { term: 'zloto' }, rows);
  assert.equal(result.availableDays, 4);
  assert.equal(result.matchingDays, 3);
  assert.deepEqual(
    result.latest.map((x) => x.source),
    ['summary', 'topic', 'tomek'],
  );
  assert.match(result.latest[2].excerpt, /złoto/);
  assert.doesNotMatch(JSON.stringify(result), /hidden/);
});

const numbers = [
  row('2026-01-28', { sentiment: 100, entriesLast24h: 80 }),
  row('2026-01-28', { sentiment: 10, entriesLast24h: 30, followers: 501 }),
  row('2026-01-29', { sentiment: 20, entriesLast24h: 20, followers: 502 }),
  row('2026-01-31', { sentiment: 30, entriesLast24h: 10 }),
  row('2026-02-01', { sentiment: 40, entriesLast24h: null, followers: 499 }),
  row('2026-02-02', { sentiment: 50, followers: 500 }),
];

test('activity uses observed days, preserving missing measurements and negative growth', () => {
  const followers = stats('getActivityTrends', { metric: 'followers' }, numbers);
  assert.equal(followers.change, -1);
  assert.equal(followers.days, 4);
  assert.deepEqual(followers.monthly[1], { month: '2026-02', days: 2, average: 499.5, last: 500 });
  assert.equal(stats('getActivityTrends', { metric: 'posts' }, numbers).average, 20);
  assert.equal(stats('getActivityTrends', { metric: 'users' }, numbers).days, 0);
});

test('correlations use complete pairs and are unavailable for constant or sparse values', () => {
  const args = { operation: 'correlation', metric: 'index', otherMetric: 'posts' };
  const result = stats('compareMetrics', args, numbers);
  assert.equal(result.pairedDays, 3);
  assert.equal(result.pearson, -1);
  assert.equal(stats('compareMetrics', args, numbers.slice(0, 3)).pearson, null);
  assert.equal(
    stats(
      'compareMetrics',
      args,
      numbers.map((r) => ({ ...r, sentiment: 50 })),
    ).pearson,
    null,
  );
});

test('streaks break on gaps and strict thresholds, comparisons cover both inclusive periods', () => {
  const result = stats('compareMetrics', { operation: 'streak', metric: 'index', below: 50 }, numbers);
  assert.deepEqual(result.longest, { days: 2, from: '2026-01-31', to: '2026-02-01' });
  const args = {
    operation: 'periods',
    metric: 'index',
    to: '2026-01-31',
    compareFrom: '2026-02-01',
    compareTo: '2026-02-02',
  };
  const comparison = stats('compareMetrics', args, numbers);
  assert.equal(comparison.first.days, 3);
  assert.equal(comparison.second.days, 2);
  assert.equal(comparison.secondMinusFirstMean, 25);
  assert.equal(stats('compareMetrics', args, numbers.slice(0, 4)).secondMinusFirstMean, null);
});

test('period comparisons round the difference only after subtracting both means', () => {
  const rows = [1, 1, 2, 1, 2, 2].map((sentiment, i) => row('2026-01-0' + (i + 1), { sentiment }));
  const result = stats(
    'compareMetrics',
    {
      operation: 'periods',
      metric: 'index',
      to: '2026-01-03',
      compareFrom: '2026-01-04',
      compareTo: '2026-01-06',
    },
    rows,
  );
  assert.equal(result.secondMinusFirstMean, 0.333);
});

test('the planner can choose comparisons and search for questions without any predefined trigger', async () => {
  const notifications = [{ questionToAnswer: 'No i jak to wypadło w porównaniu ze styczniem?' }];
  const args = { question: 0, ...range };
  await addMentionStats(notifications, {
    plan: async () => [
      {
        name: 'compareMetrics',
        args: { ...args, operation: 'correlation', metric: 'posts', otherMetric: 'index' },
      },
      { name: 'searchHistory', args: { ...args, term: 'złoto' } },
    ],
    read: async () => numbers,
    deadline: Date.now() + 5000,
    log: () => {},
  });
  const stats = notifications[0].indexStats;
  assert.equal(stats[0].facts.pearson, -1);
  assert.equal(stats[1].facts.matchingDays, 0);
});
