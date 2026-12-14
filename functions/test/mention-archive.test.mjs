import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../wykop-post/src/mention-stats.js';
import { validateCall } from '../wykop-post/src/archive-schema.js';
import { addMentionStats } from '../wykop-post/src/mention-tools.js';

const range = { from: '2026-01-01', to: '2026-02-28' };
const row = (date, values) => ({ $createdAt: date + 'T11:00:00Z', ...values });
function run(name, args, rows) {
  const input = { table: 'sentiment', question: 0, ...range, ...args };
  const valid = validateCall({ name, args: input }, '2026-12-14', 1);
  assert.ok(valid, JSON.stringify(input));
  return evaluate({ name, args: valid }, rows);
}
const where = (field, op, value) => ({ field, op, value });
const query = (args, rows) => run('queryDatabase', args, rows);
const stats = (args, rows) => run('aggregateDatabase', args, rows);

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
  const result = query({ fields: ['date', 'index', 'summary', 'topics'], order: 'asc' }, rows);
  assert.equal(result.coverage.available, 2);
  assert.deepEqual(result.records[0], {
    date: '2026-01-01',
    index: 42,
    summary: 'evening',
    topics: ['ABC'],
  });
  assert.equal(result.records[1].date, '2026-01-02');
  assert.equal(result.records[1].summary.length, 551);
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
  const ranking = stats({ view: 'quotes', filters: [where('mood', 'eq', 'bearish')], operation: 'count', groupBy: 'user' }, rows);
  assert.equal(ranking.coverage.matched, 3);
  assert.equal(ranking.groups[0].key, 'other');
  assert.equal(ranking.groups[0].count, 2);
  const person = { view: 'quotes', filters: [where('user', 'eq', 'vladi_putin')] };
  const user = stats({ ...person, operation: 'count', groupBy: 'mood' }, rows);
  assert.deepEqual(user.groups.map(g => [g.key, g.count]), [['bearish', 1], ['bullish', 1], ['neutral', 1]]);
  assert.equal(stats({ ...person, operation: 'distinctDays' }, rows).count, 2);
  const quotes = query({ ...person, fields: ['date', 'quote', 'user'] }, rows);
  assert.equal(quotes.records.length, 3);
  assert.doesNotMatch(JSON.stringify(quotes), /hidden/);
  assert.equal(query({ view: 'quotes', fields: ['quote'], filters: [where('quote', 'contains', 'krach')] }, rows).records.length, 1);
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
  const videos = { view: 'videos', fields: ['date', 'publishedAt', 'title', 'analysis'] };
  const result = query({ ...videos, filters: [where('analysis', 'contains', 'bitcoin')] }, rows);
  assert.equal(result.coverage.matched, 1);
  assert.deepEqual(result.records[0], {
    date: '2026-01-02', publishedAt: '2025-12-31T16:00:00.000Z', title: 'Rynek', analysis: 'Bitcoin spada',
  });
  assert.equal(query(videos, rows).records.length, 2);
  assert.equal(query({ ...videos, filters: [where('analysis', 'contains', 'ropa')] }, rows).records.length, 0);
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
  const result = query({ fields: ['date', 'commentary'], filters: [where('commentary','contains','zloto')], order: 'asc' }, rows);
  assert.equal(result.coverage.available, 4);
  assert.equal(result.coverage.matched, 3);
  assert.deepEqual(
    result.records.map((x) => x.date),
    ['2026-01-01', '2026-01-02', '2026-01-03'],
  );
  assert.match(result.records[2].commentary, /złoto/);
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
  const followers = stats({ operation: 'trend', field: 'followers' }, numbers);
  assert.equal(followers.change, -1);
  assert.equal(followers.count, 4);
  assert.deepEqual(followers.groups[1], { key: '2026-02', available: 2, count: 2, average: 499.5 });
  assert.equal(stats({ operation: 'trend', field: 'posts' }, numbers).average, 20);
  assert.equal(stats({ operation: 'trend', field: 'users' }, numbers).count, 0);
});

test('correlations use complete pairs and are unavailable for constant or sparse values', () => {
  const args = { operation: 'correlation', field: 'index', otherField: 'posts' };
  const result = stats(args, numbers);
  assert.equal(result.pairedRecords, 3);
  assert.equal(result.pearson, -1);
  assert.equal(stats(args, numbers.slice(0, 3)).pearson, null);
  assert.equal(
    stats(
      args,
      numbers.map((r) => ({ ...r, sentiment: 50 })),
    ).pearson,
    null,
  );
});

test('streaks break on gaps and strict thresholds, comparisons cover both inclusive periods', () => {
  const result = stats({ operation: 'streak', filters: [where('index', 'lt', '50')] }, numbers);
  assert.deepEqual(result.longest, { days: 2, from: '2026-01-31', to: '2026-02-01' });
  const args = {
    operation: 'compare',
    field: 'index',
    to: '2026-01-31',
    compareFrom: '2026-02-01',
    compareTo: '2026-02-02',
  };
  const comparison = stats(args, numbers);
  assert.equal(comparison.first.count, 3);
  assert.equal(comparison.second.count, 2);
  assert.equal(comparison.secondMinusFirstMean, 25);
  assert.equal(stats(args, numbers.slice(0, 4)).secondMinusFirstMean, null);
});

test('period comparisons round the difference only after subtracting both means', () => {
  const rows = [1, 1, 2, 1, 2, 2].map((sentiment, i) => row('2026-01-0' + (i + 1), { sentiment }));
  const result = stats(
    {
      operation: 'compare',
      field: 'index',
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
  const args = { table: 'sentiment', question: 0, ...range };
  await addMentionStats(notifications, {
    plan: async () => [
      {
        name: 'aggregateDatabase',
        args: { ...args, operation: 'correlation', field: 'posts', otherField: 'index' },
      },
      { name: 'queryDatabase', args: { ...args, fields: ['summary'], filters: [where('summary', 'contains', 'złoto')] } },
    ],
    read: async () => numbers,
    deadline: Date.now() + 5000,
    log: () => {},
  });
  const stats = notifications[0].indexStats;
  assert.equal(stats[0].facts.pearson, -1);
  assert.equal(stats[1].facts.coverage.matched, 0);
});
