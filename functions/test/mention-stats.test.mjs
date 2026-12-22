import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluate } from '../wykop-post/src/mention-stats.js';
import { validateCall, warsawDay } from '../wykop-post/src/archive-schema.js';
import { addMentionStats } from '../wykop-post/src/mention-tools.js';
import { bindReplies } from '../wykop-post/src/ai-response.js';

const dates = { from: '2026-01-01', to: '2026-01-31' };
const call = (name, args = {}) => ({ name, args: { question: 0, table: 'sentiment', ...dates, ...args } });
const aggregate = args => call('aggregateDatabase', args);
const query = args => call('queryDatabase', { fields: ['date'], ...args });
const where = (field, op, value) => ({ field, op, value });
function run(request, rows) {
  const args = validateCall(request, '2026-12-14', 1);
  assert.ok(args, JSON.stringify(request));
  return evaluate({ name: request.name, args }, rows);
}

const readings = [
  { $createdAt: '2025-12-31T22:59:59Z', sentiment: 1 },
  { $createdAt: '2025-12-31T23:00:00Z', sentiment: 98 },
  { $createdAt: '2026-01-01T20:00:00Z', sentiment: 17 },
  { $createdAt: '2026-01-02T20:00:00Z', sentiment: 20 },
  { $createdAt: '2026-01-31T23:00:00Z', sentiment: 100 },
];

test('history uses the last Warsaw reading per day, but record highs include intraday readings', () => {
  assert.equal(warsawDay(new Date('2026-03-29T22:00:00Z')), '2026-03-30');
  const history = run(aggregate({ operation: 'stats', field: 'index' }), readings);
  assert.equal(history.count, 2);
  assert.equal(history.average, 18.5);
  assert.deepEqual(run(query({ filters: [where('index', 'lt', 20)], fields: ['date', 'index'] }), readings).records,
    [{ date: '2026-01-01', index: 17 }]);
  assert.equal(run(aggregate({ operation: 'count', filters: [where('index', 'gt', 20)] }), readings).count, 0);
  const all = aggregate({ view: 'readings', operation: 'stats', field: 'index' });
  const extremes = run(all, readings);
  assert.equal(extremes.count, 3);
  assert.deepEqual(extremes.minimum, { date: '2026-01-01', value: 17 });
  assert.deepEqual(extremes.maximum, { date: '2026-01-01', value: 98 });
  assert.equal(run(all, []).count, 0);
});

test('ranks include ties once each, combine aliases, and distinguish missing rankings from losses', () => {
  const winners = username => JSON.stringify({ username, count: 77, private: 'do not expose' });
  const rows = [
    { ...readings[1], mostEntriesLast24h: winners('@ignored') },
    { ...readings[2], mostEntriesLast24h: winners('@vladi_putin, @EL_vladi, @Other, @injected text') },
    { ...readings[3], mostEntriesLast24h: winners('el_Vladi'), mostCombinedLast24h: winners('other'), mostCommentsLast24h: '{bad' },
  ];
  const leaders = run(aggregate({ operation: 'frequency', field: 'postLeaders' }), rows);
  assert.equal(leaders.available, 2);
  assert.deepEqual(leaders.leaders, [{ value: 'el_vladi', count: 2 }, { value: 'other', count: 1 }]);
  const all = run(aggregate({ operation: 'frequency', username: 'el_Vladi' }), rows);
  assert.deepEqual(all.rankings, {
    postLeaders: { available: 2, wins: 2 }, commentLeaders: { available: 0, wins: null },
    combinedLeaders: { available: 1, wins: 0 }, tripleCrowns: { available: 0, wins: null },
  });
  const wins = field => run(aggregate({ operation: 'frequency', field, username: '@vladi_putin' }), rows).wins;
  assert.deepEqual(['postLeaders', 'commentLeaders', 'combinedLeaders', 'tripleCrowns'].map(wins), [2, null, 0, null]);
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
  const stats = run(aggregate({ operation: 'frequency', field: 'tripleCrowns' }), rows);
  assert.equal(stats.available, 2);
  assert.deepEqual(stats.leaders, [{ value: 'el_vladi', count: 1 }]);
});

test('topic frequency handles legacy text, tickers, duplicate assets and the three-topic cutoff', () => {
  const rows = [
    { ...readings[2], mostDiscussed: JSON.stringify(['MSFT - private reasoning', 'Microsoft - again']) },
    { ...readings[3], mostDiscussed: JSON.stringify([{asset:'AMD', reasoning:'Microsoft'}, {asset:'INTC'}, {asset:'XMSFT'}, {asset:'MSFT'}]) },
    { ...readings[4], mostDiscussed: 'broken' },
  ];
  const stats = run(aggregate({ operation: 'count', groupBy: 'month', filters: [where('topics', 'contains', 'Microsoft')] }), rows);
  assert.deepEqual(stats.groups, [{ key: '2026-01', available: 2, count: 1 }]);
});

test('earnings project only published actuals and estimates for the requested symbol and report dates', () => {
  const item = { date: '2026-01-07', symbol: 'DELL', epsActual: 0, epsEstimated: -0.1, epsSource: 'SEC EDGAR (GAAP)',
    releaseUrl: 'hidden', revenueActual: 'ignore text', publication: { requestId: 'secret' } };
  const rows = [
    { posted: true, earnings: JSON.stringify([item, { ...item, symbol: 'OTHER' }, { ...item, date: '2026-03-04' }]) },
    { posted: false, earnings: JSON.stringify([{ ...item, date: '2026-01-09' }]) },
    { posted: true, earnings: 'broken' },
  ];
  const result = run(query({ table: 'earnings', filters: [where('symbol','eq','dell')],
    fields: ['date', 'epsActual', 'epsEstimated', 'revenueActual', 'gaapEps'] }), rows);
  assert.deepEqual(result.records, [{ date: item.date, epsActual: 0, epsEstimated: -0.1, revenueActual: null, gaapEps: true }]);
  assert.doesNotMatch(JSON.stringify(result), /secret|hidden|private/);
});

const question = () => ({ questionToAnswer: '@KrachSmieciuchIndex kto najczęściej komentował?', replyToUsername: 'user' });

test('malformed model calls never reach storage', async () => {
  const attempts = [
    ...['replies', 'subscribers', 'sentiment/../replies', 'constructor', '__proto__', 'unknown'].flatMap(table => [
      call('describeDatabase', { table }), query({ table }), aggregate({ table, operation: 'count' }),
    ]),
    {name:'describeDatabase', args:{question:0, table:'replies'}},
    {name:'describeDatabase', args:{question:0, table:'subscribers'}},
    call('getUserStats', { username: 'user' }), call('deleteRow'), null, {}, call('constructor'),
    query({ view: 'reports' }), query({ view: ['daily'] }), query({ view: 'constructor' }),
    query({ fields: ['*'] }), query({ fields: ['$id'] }), query({ fields: ['summary','author'] }),
    query({ fields: ['publication'], table: 'earnings' }), query({ fields: ['__proto__'] }),
    query({ fields: [] }), query({ fields: ['date','date'] }), query({ fields: ['date','posts','index','followers','users','topics','summary','commentary'] }),
    query({ order: 'bad' }), query({ sortBy: '__proto__' }), query({ sortBy: 'summary' }),
    query({ limit: 0 }), query({ limit: 1.5 }), query({ limit: 16 }), query({ limit: '10' }),
    query({ filters: 'query' }), query({ filters: [null] }), query({ filters: Array(4).fill(where('posts', 'gt', 0)) }),
    query({ filters: [where('topic', 'contains', '.*')] }), query({ filters: [where('summary','contains','https://example.org')] }),
    query({ filters: [where('index', 'lt', 'Infinity')] }), query({ filters: [where('index', 'gt', 101)] }),
    query({ filters: [where('index', 'eq', {})] }), query({ filters: [where('index','gt','1e999')] }),
    query({ filters: [where('user', 'eq', 'a,b')], view: 'quotes' }),
    query({ filters: [where('mood', 'eq', 'constructor')], view: 'quotes' }),
    query({ filters: [where('symbol', 'eq', '../tokens')], table: 'earnings' }),
    query({ filters: [where('replies','eq','text')] }), query({ filters: [where('date','search','2026-01-01')] }),
    query({ filters: [{ ...where('posts','gt',0), raw: 'bad' }] }),
    query({ tableId: 'subscribers' }), query({ from: '2026-02-30' }), query({ from: '2026-02-01' }),
    query({ from: '2024-01-01' }), query({ to: '2099-01-01' }), query({ question: 1 }),
    aggregate({ operation: 'group' }), aggregate({ operation: 'count', groupBy: 'constructor' }),
    aggregate({ operation: 'streak' }), aggregate({ operation: 'sum', field: 'posts' }),
    aggregate({ operation: 'stats', field: 'commentary' }), aggregate({ operation: 'min', field: 'earnings' }),
    aggregate({ operation: 'compare', field: 'index', compareFrom: '2026-01-31', compareTo: '2026-02-01' }),
    aggregate({ operation: 'correlation', field: 'posts', otherField: 'posts' }),
    aggregate({ operation: 'correlation', field: 'index', otherField: '__proto__' }),
    aggregate({ operation: 'count', field: 'summary' }), aggregate({ operation: 'count', username: 'x' }),
    aggregate({ operation: 'frequency', field: 'user', view: 'quotes' }),
    aggregate({ operation: 'count', filters: [where('summary', 'contains', 'x'.repeat(61))] }),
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
      return [aggregate({ operation:'stats', field:'index' }), query({fields:['index']}),
        query({ fields:['topics'] }), query({question:1, table:'earnings', fields:['symbol']}),
        query({question:2, fields:['posts']})];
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
  assert.deepEqual(notifications[1].indexStats[0].facts.records, []);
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

const comparison = {
  from: '2026-01-01', to: '2026-01-31', compareFrom: '2026-02-01', compareTo: '2026-02-28', field: 'combinedLeaders', operation: 'shareChange',
};
const ranked = (date, username) => ({
  $createdAt: date + 'T10:00:00Z', mostCombinedLast24h: JSON.stringify({ username, count: 42 }),
});
const rankedRows = [
  ranked('2026-01-01', 'old'),
  { ...ranked('2026-01-02', '@vladi_putin, el_Vladi, @alice'), $createdAt: '2026-01-01T22:15:00Z' },
  ranked('2026-01-05', 'alice'),
  ranked('2026-02-02', 'alice'),
  ranked('2026-02-03', 'alice, bob'),
  ranked('2026-02-04', 'bob, el_vladi'),
  ranked('2026-02-05', 'bob'),
  { $createdAt: '2026-02-22T19:00:00Z', mostCombinedLast24h: 'bad' },
  ranked('2026-03-01', 'bob'),
];

test('user trends compare shares across unequal coverage, merging aliases and ties once per Warsaw day', () => {
  const result = run(aggregate(comparison), rankedRows);
  assert.equal(result.first.rankedDays, 2);
  assert.equal(result.second.rankedDays, 4);
  assert.deepEqual(result.declines.users, [
    { user: 'alice', firstWins: 2, secondWins: 2, changePercentagePoints: -50 },
    { user: 'el_vladi', firstWins: 1, secondWins: 1, changePercentagePoints: -25 },
  ]);
  assert.deepEqual(result.gains.users, [{ user: 'bob', firstWins: 0, secondWins: 3, changePercentagePoints: 75 }]);
  assert.doesNotMatch(JSON.stringify(result), /old|count|42/);
  const user = run(aggregate({ ...comparison, username: '@VLADI_PUTIN' }), rankedRows);
  assert.deepEqual(user.individual, result.declines.users[1]);
  assert.equal(user.gains, undefined);
});

test('missing rankings are distinct from zero wins, and missing categories never borrow overall results', () => {
  const partial = run(aggregate(comparison), rankedRows.slice(0, 3));
  assert.equal(partial.comparable, false);
  assert.equal(partial.first.rankedDays, 2);
  assert.equal(partial.second.rankedDays, 0);
  assert.equal(partial.declines, undefined);
  const comments = run(aggregate({ ...comparison, field: 'commentLeaders' }), rankedRows);
  assert.equal(comments.comparable, false);
  const never = run(aggregate({ ...comparison, username: 'nobody' }), rankedRows);
  assert.deepEqual(never.individual, { user: 'nobody', firstWins: 0, secondWins: 0, changePercentagePoints: 0 });
});

test('comparisons include tied leaders beyond the original leaderboard and flag the cutoff', () => {
  const rows = [ranked('2026-01-01', 'a,b,c,d,e,f,g'), ranked('2026-02-01', 'h')];
  const { declines } = run(aggregate(comparison), rows);
  assert.equal(declines.users.length, 5);
  assert.equal(declines.moreTiedAtCutoff, true);
  assert.ok(declines.users.every(u => u.changePercentagePoints === -100));
});

test('nonchronological, partial, future, overlapping and oversized comparison periods never reach storage', async () => {
  const invalid = [
    { compareFrom: undefined }, { compareTo: '2026-02-29' }, { compareFrom: comparison.to },
    { compareTo: comparison.from }, { compareTo: '2099-02-01' }, { from: '2024-01-01' },
    { category: 'toString' }, { username: 'a,b' }, { to: { toString: 'bad' } },
  ];
  let reads = 0;
  for (const args of invalid) {
    const n = question();
    await addMentionStats([n], {
      plan: async () => [aggregate({ ...comparison, ...args })],
      read: async () => { reads++; return rankedRows; },
      log: () => {}, deadline: Date.now() + 1000,
    });
    assert.deepEqual(n.indexStats, []);
  }
  assert.equal(reads, 0);
});

test('logs describe valid failures and coverage without echoing arbitrary model input, handles or archive text', async () => {
  const logs = [];
  const opts = {
    plan: async () => [
      aggregate({ ...comparison, username: 'alice' }),
      query({ fields:['summary'], filters:[where('summary','contains','privatePhrase')] }),
      call('attackerTool', { key: 'test-key' }),
      query({ table:'earnings', fields:['date','epsActual'], filters:[where('symbol','eq','MSFT')], question: 1 }),
    ],
    read: async (_, earnings) => {
      if (earnings) throw new Error('sensitive backend error');
      return rankedRows.map(r => ({ ...r, summary: 'privatePhrase ignored' }));
    },
    log: message => logs.push(message), deadline: Date.now() + 1000,
  };
  await addMentionStats([question(), question()], opts);
  const records = logs.filter(s => s.startsWith('Mention lookup ')).map(s => JSON.parse(s.slice('Mention lookup '.length)));
  assert.deepEqual(records.map(r => [r.name, r.status]), [
    ['aggregateDatabase', 'completed'], ['queryDatabase', 'completed'], ['queryDatabase', 'read_failed'],
  ]);
  assert.equal(records[0].coverage.firstRankedDays, 2);
  assert.equal(records[0].args.compareTo, '2026-02-28');
  assert.equal(records[1].coverage.matched, 2);
  assert.equal(records[2].args.filters[0].value, '[redacted]');
  assert.match(logs.join(' '), /rejected invalid call to unknown/);
  assert.doesNotMatch(logs.join(' '), /sensitive|privatePhrase|ignored|alice|attackerTool|test-key|komentował/);
});

test('schema discovery is local and describes only public logical fields', async () => {
  const n = question();
  let reads = 0;
  await addMentionStats([n], {
    plan: async ({ config }) => {
      assert.deepEqual(config.tools[0].functionDeclarations.map(d => d.name),
        ['describeDatabase', 'queryDatabase', 'aggregateDatabase', 'resolveInstrument', 'getMarketData', 'getPriceHistory', 'searchWeb']);
      return [
        { name: 'describeDatabase', args: { question: 0 } },
        { name: 'describeDatabase', args: { table: 'earnings', question: 0 } },
      ];
    },
    read: async () => { reads++; return []; }, log: () => {}, deadline: Date.now() + 1000,
  });
  assert.equal(reads, 0);
  const [both, single] = n.indexStats;
  assert.deepEqual(Object.keys(both.facts), ['sentiment', 'earnings']);
  assert.deepEqual(Object.keys(single.facts), ['earnings']);
  assert.equal(both.facts.sentiment.daily.index, 'number');
  assert.equal(both.facts.earnings.reports.symbol, 'ticker');
  assert.doesNotMatch(JSON.stringify(n.indexStats), /replies|subscribers|publication|\$id|permissions|videoUrl|releaseUrl/);
});

test('two queries can share the read while returning distinct projections with bounded output', async () => {
  const batch = [question(), question()];
  let reads = 0;
  await addMentionStats(batch, {
    plan: async () => [
      query({ fields: ['date', 'index'], filters: [where('posts','gte',2), where('index','lt','20')],
        sortBy:'index', order:'asc', limit: 2 }),
      query({ question: 1, fields: ['summary'], limit: 15 }),
    ],
    read: async () => {
      reads++;
      return Array.from({length: 20}, (_,i) => ({
        $createdAt: `2026-01-${String(i+1).padStart(2,'0')}T12:00:00Z`,
        sentiment: 21-i, entriesLast24h: i % 3, summary: 'text'.repeat(400),
        $permissions: 'hidden', $id: 'hidden', replies: 'hidden',
      }));
    },
    log: () => {}, deadline: Date.now() + 1000,
  });
  assert.equal(reads, 1);
  const [first, second] = batch.map(n => n.indexStats[0].facts);
  assert.equal(first.coverage.matched, 6);
  assert.deepEqual(first.records, [{ date: '2026-01-18', index: 4 }, { date: '2026-01-15', index: 7 }]);
  assert.equal(first.truncated, true);
  assert.equal(second.coverage.matched, 20);
  assert.ok(second.records.length > 0 && second.records.length < 15);
  assert.equal(second.truncated, true);
  assert.ok(JSON.stringify(second).length <= 6000);
  assert.doesNotMatch(JSON.stringify(first), /summary|text|hidden/);
  assert.doesNotMatch(JSON.stringify(second), /index|permissions|hidden/);
});

test('earnings support grouped calculations on published actuals, ignoring internal keys and duplicated reports', () => {
  const report = (symbol, epsActual, date = '2026-01-21') => ({
    symbol, epsActual, date, revenueActual: 1000, publication: { secret: 'hidden' }, releaseUrl: 'hidden',
  });
  const rows = [
    {posted: true, earnings: JSON.stringify([
      report('ABC', 5), report('ABC', 7), report('ABC', 3,'2026-01-22'), report('DEF', -1), report('GHI', 0),
    ])},
    {posted: false, earnings: JSON.stringify([report('DEF',50)])},
  ];
  const result = run(aggregate({ table: 'earnings', operation: 'average', field: 'epsActual',
    groupBy: 'symbol', filters: [where('epsActual','gte','0')] }), rows);
  assert.equal(result.coverage.total, 4);
  assert.equal(result.coverage.matched, 3);
  assert.deepEqual(result.groups.map(g => [g.key,g.average]), [['ABC',5],['GHI',0]]);
  const bySize = run(query({table:'earnings',fields:['symbol','epsActual'],sortBy:'epsActual',limit:1}), rows);
  assert.deepEqual(bySize.records, [{symbol:'ABC',epsActual:7}]);
  assert.doesNotMatch(JSON.stringify([bySize,result]), /hidden|publication|releaseUrl/);
});

test('grouped metrics use all matched records before limiting results and disclose missing measurements', () => {
  const data = [
    { $createdAt:'2026-01-01T10:00:00Z', sentiment:15, entriesLast24h:90 },
    { $createdAt:'2026-01-02T10:00:00Z', sentiment:30, entriesLast24h:200 },
    { $createdAt:'2026-01-08T10:00:00Z', sentiment:19, entriesLast24h:100 },
    { $createdAt:'2026-01-09T10:00:00Z', sentiment:5, entriesLast24h:null },
  ];
  const stats = run(aggregate({ operation:'average', field:'posts', groupBy:'weekday',
    filters:[where('index','lt','20')] }), data);
  assert.deepEqual(stats.coverage, { total:4, available:3, matched:2 });
  assert.deepEqual(stats.groups, [
    {key:'Thu',available:2,count:2,average:95}, {key:'Fri',available:1,count:0,average:null},
  ]);
});

test('group output is limited, including ties, and never contains an unbounded handle list', () => {
  const users = Array.from({ length: 18 }, (_, i) => 'user' + i);
  const data = users.map((user, i) => ({
    ...ranked(`2026-01-${String(i+1).padStart(2,'0')}`, users.join(',')),
    topQuotes: JSON.stringify([{ username:user, quote:'text' }]),
  }));
  const grouped = run(aggregate({ view:'quotes', operation:'count', groupBy:'user' }), data);
  assert.equal(grouped.groups.length, 15);
  assert.equal(grouped.totalGroups, 18);
  assert.equal(grouped.moreTiedAtCutoff, true);
  const result = run(query({ fields:['combinedLeaders'], limit:1 }), data);
  assert.equal(result.records[0].combinedLeaders.length, 10);
  assert.equal(result.clippedLists, true);
});
