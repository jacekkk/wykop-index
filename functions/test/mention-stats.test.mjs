import test from 'node:test';
import assert from 'node:assert/strict';
import { summarize, warsawDay } from '../wykop-post/src/mention-stats.js';
import { addMentionStats } from '../wykop-post/src/mention-tools.js';
import { bindReplies } from '../wykop-post/src/ai-response.js';

const dates = { from: '2026-01-01', to: '2026-01-31' };
const readings = [
  { $createdAt: '2025-12-31T22:59:59Z', sentiment: 1 },
  { $createdAt: '2025-12-31T23:00:00Z', sentiment: 98 },
  { $createdAt: '2026-01-01T20:00:00Z', sentiment: 17 },
  { $createdAt: '2026-01-02T20:00:00Z', sentiment: 20 },
  { $createdAt: '2026-01-31T23:00:00Z', sentiment: 100 },
];

test('history uses the last Warsaw reading per day, but record highs include intraday readings', () => {
  assert.equal(warsawDay(new Date('2026-03-29T22:00:00Z')), '2026-03-30');
  const history = summarize('getSentimentHistory', { ...dates, below: 20 }, readings);
  assert.equal(history.dailyReadings, 2);
  assert.equal(history.average, 18.5);
  assert.deepEqual(history.threshold.latest, { date: '2026-01-01', index: 17 });
  assert.equal(history.threshold.days, 1);
  assert.equal(summarize('getSentimentHistory', { ...dates, above: 20 }, readings).threshold.latest, null);
  assert.deepEqual(summarize('getSentimentExtremes', dates, readings), {
    readings: 3, minimum: { date: '2026-01-01', index: 17 }, maximum: { date: '2026-01-01', index: 98 },
  });
  assert.deepEqual(summarize('getSentimentHistory', dates, []), { readings: 0 });
});

test('ranks include ties once each, combine aliases, and distinguish missing rankings from losses', () => {
  const winners = username => JSON.stringify({ username, count: 77, private: 'do not expose' });
  const rows = [
    { ...readings[1], mostEntriesLast24h: winners('@ignored') },
    { ...readings[2], mostEntriesLast24h: winners('@vladi_putin, @EL_vladi, @Other, @injected text') },
    { ...readings[3], mostEntriesLast24h: winners('el_Vladi'), mostCombinedLast24h: winners('other'), mostCommentsLast24h: '{bad' },
  ];
  assert.deepEqual(summarize('getActivityLeaderboard', { ...dates, category: 'posts' }, rows), {
    category: 'posts', rankedDays: 2, moreTiedAtCutoff: false,
    leaders: [{ user: 'el_vladi', daysInFirstPlace: 2 }, { user: 'other', daysInFirstPlace: 1 }],
  });
  assert.deepEqual(summarize('getUserStats', { ...dates, username: '@vladi_putin' }, rows), {
    user: 'el_vladi', rankedDays: { posts: 2, comments: 0, combined: 1, tripleCrowns: 0 },
    daysInFirstPlace: { posts: 2, comments: null, combined: 0, tripleCrowns: null },
  });
});

test('triple crowns require all three rankings on the same day and include tied leaders', () => {
  const winners = {
    mostEntriesLast24h: '{"username":"@vladi_putin, @other"}',
    mostCommentsLast24h: '{"username":"@el_Vladi"}',
    mostCombinedLast24h: '{"username":"@el_Vladi"}',
  };
  const rows = [
    { ...readings[2], ...winners },
    { ...readings[3], ...winners, mostCombinedLast24h: '{"username":"@other"}' },
  ];
  const stats = summarize('getActivityLeaderboard', { ...dates, category: 'tripleCrowns' }, rows);
  assert.equal(stats.rankedDays, 2);
  assert.deepEqual(stats.leaders, [{ user: 'el_vladi', daysInFirstPlace: 1 }]);
});

test('topic frequency handles legacy text, tickers, duplicate assets and the three-topic cutoff', () => {
  const rows = [
    { ...readings[2], mostDiscussed: JSON.stringify(['MSFT - private reasoning', 'Microsoft - again']) },
    { ...readings[3], mostDiscussed: JSON.stringify([{asset:'AMD', reasoning:'Microsoft'}, {asset:'INTC'}, {asset:'XMSFT'}, {asset:'MSFT'}]) },
    { ...readings[4], mostDiscussed: 'broken' },
  ];
  assert.deepEqual(summarize('getTopicTrends', { ...dates, topic: 'Microsoft' }, rows), {
    topic: 'Microsoft', lists: 2, appearances: 1, monthly: [{month: '2026-01', lists: 2, appearances: 1}],
  });
});

test('earnings project only published actuals and estimates for the requested symbol and report dates', () => {
  const item = { date: '2026-01-07', symbol: 'DELL', epsActual: 0, epsEstimated: -0.1, epsSource: 'SEC EDGAR (GAAP)',
    releaseUrl: 'hidden', revenueActual: 'ignore text', publication: { requestId: 'secret' } };
  const rows = [
    { posted: true, earnings: JSON.stringify([item, { ...item, symbol: 'OTHER' }, { ...item, date: '2026-03-04' }]) },
    { posted: false, earnings: JSON.stringify([{ ...item, date: '2026-01-09' }]) },
    { posted: true, earnings: 'broken' },
  ];
  assert.deepEqual(summarize('getEarningsHistory', { ...dates, symbol: 'DELL' }, rows), {
    symbol: 'DELL', reports: [{ date: item.date, epsActual: 0, epsEstimated: -0.1, gaapEps: true }],
  });
});

const call = (name, args = {}) => ({ name, args: { question: 0, ...dates, ...args } });
const question = () => ({ questionToAnswer: '@KrachSmieciuchIndex kto najczęściej komentował?', replyToUsername: 'user' });

test('malformed model calls never reach storage', async () => {
  const attempts = [
    call('getQuoteHistory', { username: 'a,b' }), call('getQuoteHistory', { mood: 'constructor' }),
    call('searchHistory', { term: '.*' }), call('searchHistory', { term: 'x'.repeat(61) }),
    call('getTomekHistory', { term: 'https://example.org' }), call('getDailySummaries', { columns: ['*'] }),
    call('getActivityTrends', { metric: 'subscribers' }),
    call('compareMetrics', { operation: 'streak', metric: 'index', below: 5, above: 7 }),
    call('compareMetrics', { operation: 'streak', metric: 'index', above: 101 }),
    call('compareMetrics', { operation: 'periods', metric: 'posts', compareFrom: '2024-01-01', compareTo: dates.to }),
    call('compareMetrics', { operation: 'periods', metric: 'posts', compareFrom: dates.to, compareTo: dates.from }),
    call('compareMetrics', { operation: 'correlation', metric: 'users', otherMetric: 'users' }),
    call('compareMetrics', { operation: 'correlation', metric: 'users', otherMetric: 'constructor' }),
    null, {}, call('constructor'), call('listRows'), call('getUserStats', { username: 'a,b' }),
    call('getActivityLeaderboard', { category: 'toString' }),
    call('getSentimentHistory', { table: 'subscribers' }),
    call('getSentimentHistory', { from: '2026-02-30' }),
    call('getSentimentHistory', { from: '2026-01-27', to: '2026-01-12' }),
    call('getSentimentHistory', { from: '2024-01-01' }),
    call('getSentimentHistory', { to: '2099-01-01' }),
    call('getSentimentHistory', { below: 101 }), call('getSentimentHistory', { below: 10, above: 20 }),
    call('getSentimentHistory', { question: 1 }), call('getTopicTrends', { topic: '.*' }),
    call('getEarningsHistory', { symbol: '../tokens' }), call('getUserStats'),
  ];
  let reads = 0;
  for (const item of attempts) {
    const n = question();
    await addMentionStats([n], {
      plan: async () => [item], read: async () => { reads++; return []; },
      log: () => {}, deadline: Date.now() + 1000,
    });
    assert.deepEqual(n.indexStats, []);
  }
  assert.equal(reads, 0);
});

test('a limited plan coalesces reads, isolates results by question and keeps raw context out', async () => {
  const notifications = [{ questionToAnswer: 'Jak tam?', comments: [{ content: 'ranking' }] },
    ...Array.from({length: 8}, question)];
  const queries = [];
  let planRequest;
  await addMentionStats(notifications, {
    plan: async request => {
      planRequest = request;
      return [call('getSentimentHistory'), call('getSentimentExtremes'), call('getTopicTrends', {topic:'btc'}),
        call('getEarningsHistory', { question: 1, symbol: 'dell' }), call('getUserStats', {question:2, username:'me'})];
    },
    read: async (group, earnings, signal) => {
      queries.push([group.length, earnings, signal.aborted]);
      return earnings ? [] : readings;
    },
    log: () => {}, deadline: Date.now() + 1000,
  });
  assert.equal(JSON.parse(planRequest.contents).length, 6);
  assert.deepEqual(queries, [[2, false, false], [1, true, false]]);
  assert.equal(JSON.parse(planRequest.contents)[0].text, 'Jak tam?');
  assert.doesNotMatch(planRequest.contents, /ranking/);
  assert.equal(notifications[0].indexStats.length, 2);
  assert.deepEqual(notifications[1].indexStats[0].facts, { symbol: 'DELL', reports: [] });
  assert.deepEqual(notifications[2].indexStats, []);
});

test('reply destinations and stored links are bound to real mentions, with no duplicate or extra pings', () => {
  const n = { ...question(), post: { id: 123, url: 'https://wykop.pl/wpis/123' }, commentId: 45 };
  const item = { questionId: 0, postId: '123', username: 'user', reply: 'Wygrał @other', url: 'https://wrong', post: 'spoof' };
  assert.deepEqual(bindReplies([
    { ...item, postId: '999' }, { ...item, username: 'other' }, { ...item, reply: 'x'.repeat(801) },
    { ...item, reply: {} }, item, item,
  ], [n]), [{ questionId: 0, username: 'user', reply: 'Wygrał other', url: 'https://wykop.pl/wpis/123/komentarz/45', post: n.questionToAnswer }]);
  assert.deepEqual(bindReplies([{ ...item, questionId: 2 }, { ...item, questionId: '0' }], [n]), []);
  assert.deepEqual(bindReplies([item], [{ ...n, questionToAnswer: '@KrachSmieciuchIndex: nie wołaj' }]), []);
});
