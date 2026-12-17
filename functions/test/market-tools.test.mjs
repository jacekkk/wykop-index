import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveInstrument } from '../wykop-post/src/market-instruments.js';
import { getMarketData, getPriceHistory, marketReader } from '../wykop-post/src/market-data.js';
import { applyCurrentQuoteGuard, isCurrentPriceQuestion, validateMarketCall } from '../wykop-post/src/market-tools.js';
import { addMentionStats } from '../wykop-post/src/mention-tools.js';

const now = Date.parse('2026-12-17T16:00:00Z');
const time = now / 1000;
const day = 86400;
const nvda = await resolveInstrument('Nvidia');
const xtb = await resolveInstrument('szczur');
const market = (instrument, question = 0) => ({ name: 'getMarketData', args: { question, instrument } });
const history = (instrument, period) => ({ name: 'getPriceHistory', args: { question: 0, instrument, period } });

function chart(listing = nvda, times = [time - 60], close = [105], meta = {}, extra = {}) {
  return { chart: { result: [{
    meta: {
      symbol: listing.symbol, currency: listing.currency, exchangeName: listing.exchange,
      instrumentType: listing.type, previousClose: 100, dataGranularity: '1m', regularMarketVolume: 80,
      regularMarketTime: time - 60, regularMarketPrice: 105,
      currentTradingPeriod: { regular: { start: time - 3600, end: time + 3600 } }, ...meta,
    },
    timestamp: times, indicators: { quote: [{ close, ...extra }] },
  }] } };
}

test('local names resolve without a network request and slash pairs keep their currency', async () => {
  for (const [word, symbol, currency] of [
    ['szczura', 'XTB.WA', 'PLN'], ['Okniorz', 'MSFT', 'USD'], ['Olejorza', 'PKN.WA', 'PLN'],
    ['Nvidii', 'NVDA', 'USD'], ['USD/PLN', 'USDPLN=X', 'PLN'], ['WIG20', 'WIG20.WA', 'PLN'],
    ['S&P 500', '^GSPC', 'USD'], ['BTC', 'BTC-USD', 'USD'], ['BTC/USDT', 'BTCUSDT', 'USDT'],
  ]) {
    const instrument = await resolveInstrument(word);
    assert.deepEqual([instrument.symbol, instrument.currency], [symbol, currency]);
  }
});

test('resolve by exact ticker or company name, never by search rank or an unrelated listing', async () => {
  const read = async () => ({ quotes: [
    { symbol: 'OTHER', exchange: 'NMS', longname: 'Unrelated', quoteType: 'EQUITY' },
    { symbol: '0992.HK', exchange: 'HKG', longname: 'Lenovo Group Limited', quoteType: 'EQUITY' },
    { symbol: 'LNVGY', exchange: 'PNK', longname: 'Lenovo Group Limited', quoteType: 'EQUITY' },
    { symbol: 'FTAI', exchange: 'NMS', longname: 'FTAI Aviation', quoteType: 'EQUITY' },
    { symbol: 'PKN.WA', exchange: 'NYQ', longname: 'Wrong Exchange', quoteType: 'EQUITY' },
  ] });
  assert.deepEqual(await resolveInstrument('Lenovo', read), { ambiguous: true });
  assert.equal((await resolveInstrument('0992.HK', read)).currency, 'HKD');
  assert.equal((await resolveInstrument('FTAI', read)).symbol, 'FTAI');
  assert.equal(await resolveInstrument('Wrong Exchange', read), null);
  assert.equal(await resolveInstrument('Unknown', read), null);
});

test('market tools reject invented instruments, URLs, out-of-scope question IDs and arbitrary options', () => {
  const questions = [{ text: '@user po ile teraz AMD? https://host.invalid/MU' }, { text: 'Nvidia od ATH?' }];
  assert.deepEqual(validateMarketCall(market('AMD'), questions), { question: 0, instrument: 'AMD' });
  for (const call of [
    market('Nvidia'), market('user'), market('MU'), market('AMD', -1), market('AMD', '0'), market('AMD', 2),
    market('AM'), market('AMD&token=key'), market('https://host.invalid/MU'), market('AMD'.repeat(90)),
    { name: 'getMarketData', args: { ...market('AMD').args, url: 'https://example.org' } },
    { name: 'getPriceHistory', args: { question: 1, instrument: 'Nvidia', period: '1mo' } },
    history('AMD', 'all'), history('AMD', null), { name: 'execute', args: { question: 0 } },
  ]) assert.equal(validateMarketCall(call, questions), null);
});

test('latest usable price carries session, change, currency-checked identity and regular volume', async () => {
  const result = await getMarketData(nvda, async () => chart(nvda, [time - 60, time], [105, null]), now);
  assert.deepEqual(result, {
    price: 105, observedAt: '2026-12-17T15:59:00.000Z', session: 'regular', volume: 80, source: 'Yahoo Finance',
    changePct: 5, changeBasis: 'regularClose', delayed: false,
  });
  for (const meta of [
    { symbol: 'TSLA' }, { exchangeName: 'WSE' }, { currency: 'PLN' }, { instrumentType: 'INDEX' },
    { dataGranularity: '1d' },
  ]) {
    const read = async url => url.includes('yahoo') ? chart(nvda, [time], [99], meta) : null;
    assert.equal(await getMarketData(nvda, read, now), null);
  }
  for (const [t, value] of [[time + 120, 99], [time - 6 * day, 99], [time, -1], [time, 0], [time, NaN]]) {
    assert.equal(await getMarketData(nvda, async () => chart(nvda, [t], [value]), now), null);
  }
});

test('explicit after-hours request cannot use a newer pre-market or regular quote', async () => {
  const previous = time - day;
  const tradingPeriods = {
    regular: [[{ start: previous - 3600, end: previous }], [{ start: time - 3600, end: time + 3600 }]],
    post: [[{ start: previous, end: previous + 14400 }]],
    pre: [[{ start: time - 7200, end: time - 3600 }]],
  };
  const read = async url => {
    assert.match(url, /range=5d/);
    return chart(nvda, [previous - 60, previous + 3600, time - 5400, time], [100, 110, 95, 99], { tradingPeriods });
  };
  const result = await getMarketData(nvda, read, now, 'post');
  assert.deepEqual([result.price, result.session, result.changePct, result.delayed], [110, 'post', 10, true]);
  assert.equal((await getMarketData(nvda, read, now, 'pre')).price, 95);
  assert.equal(await getMarketData(nvda, async () => chart(), now, 'post'), null);
});

test('Finnhub uses a server-only header for US fallback and cannot replace a newer Yahoo quote', async t => {
  const key = process.env.FINNHUB_API_KEY;
  process.env.FINNHUB_API_KEY = 'private-token';
  t.after(() => {
    if (key === undefined) delete process.env.FINNHUB_API_KEY;
    else process.env.FINNHUB_API_KEY = key;
  });
  for (const [yahoo, fallbackTime, expected] of [
    [null, time, 'Finnhub'], [chart(nvda, [time - 1200]), time, 'Finnhub'],
    [chart(nvda, [time - 1200]), time - 3600, 'Yahoo Finance'],
  ]) {
    const urls = [];
    const reader = marketReader(new AbortController().signal, async (url, opts) => {
      urls.push(url);
      assert.equal(opts.redirect, 'error');
      assert.ok(opts.signal instanceof AbortSignal);
      if (url.includes('yahoo')) {
        assert.deepEqual(opts.headers, {});
        return yahoo ? Response.json(yahoo) : new Response(null, { status: 429 });
      }
      assert.equal(url, 'https://finnhub.io/api/v1/quote?symbol=NVDA');
      assert.deepEqual(opts.headers, { 'X-Finnhub-Token': 'private-token' });
      return Response.json({ c: 107, pc: 100, t: fallbackTime });
    });
    const result = await getMarketData(nvda, reader, now);
    assert.equal(result.source, expected);
    assert.equal(urls.length, 2);
    assert.doesNotMatch(JSON.stringify([urls, result]), /private-token/);
  }
});

test('GPW and crypto failover validate the symbol and never conflate USD with USDT', async () => {
  const tv = { name: 'XTB', exchange: 'GPW', currency: 'PLN', last_bar_update_time: time,
    current_session: 'market', update_mode: 'delayed_streaming_900', close: 112, change: 2 };
  const read = async url => url.includes('tradingview') ? tv : null;
  const quote = await getMarketData(xtb, read, now);
  assert.equal(quote.price, 112);
  assert.equal(quote.delayed, true);
  tv.name = 'PKN';
  assert.equal(await getMarketData(xtb, read, now), null);
  const crypto = async url => url.includes('coingecko')
    ? { bitcoin: { usd: 12345, last_updated_at: time, usd_24h_change: -5 } } : null;
  const coin = await getMarketData(await resolveInstrument('BTC'), crypto, now);
  assert.deepEqual([coin.price, coin.source, coin.changeBasis], [12345, 'CoinGecko', '24h']);
  const pair = await resolveInstrument('BTCUSDT');
  assert.equal(await getMarketData(pair, crypto, now), null);
  const binance = await getMarketData(pair, async () => ({
    symbol: 'BTCUSDT', closeTime: now, lastPrice: '40000', priceChangePercent: '2', volume: '45',
  }), now);
  assert.deepEqual([binance.price, binance.volume, binance.changePct], [40000, 45, 2]);
});

function daily(meta = {}) {
  return chart(nvda, [time - 7 * day, time - 6 * day, time - day], [100, 130, 120],
    { firstTradeDate: time - 7 * day, dataGranularity: '1d', ...meta },
    { high: [110, 150, 135], low: [80, 90, 100] });
}

test('returns and drawdowns are computed from daily bars and ATH requires listing coverage', async () => {
  const result = await getPriceHistory(nvda, 'max', async url => {
    assert.match(url, /period1=0.*interval=1d$/);
    return daily();
  }, now);
  assert.equal(result.fromHighPct, -20);
  assert.equal(result.returnPct, 20);
  assert.equal(result.observations, 3);
  assert.deepEqual(result.high, { date: '2026-12-11', price: 150 });
  assert.deepEqual(result.low, { date: '2026-12-10', price: 80 });
  assert.equal((await getPriceHistory(nvda, '1w', async () => daily(), now)).returnPct, 20);
  const broken = daily();
  broken.chart.result[0].indicators.quote[0].high[1] = null;
  for (const payload of [broken, daily({ firstTradeDate: time - 44 * day }),
    daily({ dataGranularity: '3mo' }), daily({ firstTradeDate: null })]) {
    assert.equal(await getPriceHistory(nvda, 'max', async () => payload, now), null);
  }
  assert.equal(await getPriceHistory(nvda, '1mo', async () => daily(), now), null);
});

test('aborted, malformed, oversized or redirected reads cannot produce numbers', async () => {
  const controller = new AbortController();
  let count = 0;
  const read = marketReader(controller.signal, async url => {
    count++;
    if (url === 'oversized') return new Response(' '.repeat(5_000_001) + '{}');
    if (url === 'redirect') return new Response(null, { status: 302 });
    return new Response('not JSON');
  });
  for (const url of ['oversized', 'redirect', 'malformed', 'malformed']) assert.equal(await read(url), null);
  controller.abort();
  assert.equal(await read('no-read'), null);
  assert.equal(count, 3);
});

test('threads share reads per execution but only their own verified results reach each reply', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push([url, options.headers]);
    return Response.json(chart(xtb, [Math.floor(Date.now() / 1000)], [111]));
  });
  const notifications = ['Po ile teraz szczur?', 'Jaki kurs XTB?', 'Ile kosztuje Lenovo?', 'Pytanie o wyniki']
    .map(questionToAnswer => ({ questionToAnswer }));
  const logs = [];
  await addMentionStats(notifications, {
    plan: async () => [market('szczur'), market('XTB', 1), market('XTB', 2)],
    deadline: Date.now() + 5000, log: message => logs.push(message),
  });
  assert.equal(requests.length, 1);
  const replies = notifications.map(n => applyCurrentQuoteGuard({ reply: '999 USD' }, n).reply);
  assert.match(replies[0], /XTB.WA: 111,00 PLN/);
  assert.equal(replies[0], replies[1]);
  assert.match(replies[2], /ticker i giełdę/);
  assert.equal(replies[3], '999 USD');
  assert.doesNotMatch(logs.join(' '), /szczur|XTB|Lenovo/);
});

test('a failed plan still permits an explicit quote lookup, errors never reach Wykop', async t => {
  assert.equal(isCurrentPriceQuestion('Po ile teraz NVIDIA?'), true);
  assert.equal(isCurrentPriceQuestion('Jaka będzie cena docelowa?'), false);
  const n = { questionToAnswer: 'Po ile teraz szczur?' };
  const logs = [];
  t.mock.method(globalThis, 'fetch', async () => { throw Error('private token'); });
  await addMentionStats([n], {
    plan: async () => { throw Error('private diagnostic'); },
    deadline: Date.now() + 5000, log: message => logs.push(message),
  });
  assert.equal(n.marketData[0].status, 'unavailable');
  assert.doesNotMatch(JSON.stringify([logs, n]), /private/);
  assert.match(applyCurrentQuoteGuard({ reply: '999 USD' }, n).reply, /Nie udało mi się/);
});

test('a bare follow-up can use a single direct parent instrument, never one from a sibling', async t => {
  const sample = {
    questionToAnswer: '@KrachSmieciuchIndex a po ile teraz?', ancestorIds: [3, 4],
    post: { content: 'NVDA' },
    comments: [{ id: 3, content: 'MSFT' }, { id: 4, content: 'szczur' }, { id: 7, content: 'AMD' }],
  };
  const other = { ...sample, comments: [{ id: 4, content: 'XTB czy AMD?' }] };
  const requests = [];
  t.mock.method(globalThis, 'fetch', async url => {
    requests.push(url);
    return Response.json(chart(xtb, [Math.floor(Date.now() / 1000)], [92]));
  });
  await addMentionStats([sample, other], {
    plan: async () => [], log: () => {}, deadline: Date.now() + 5000,
  });
  assert.equal(requests.length, 1);
  assert.match(requests[0], /chart\/XTB.WA\?/);
  assert.match(applyCurrentQuoteGuard({}, sample).reply, /XTB.WA: 92,00 PLN/);
  assert.match(applyCurrentQuoteGuard({}, other).reply, /ticker i giełdę/);
});

test('a return comparison uses matching dates, suppresses model guesses and leaves ordinary news questions alone', async () => {
  const facts = await getPriceHistory(nvda, '1w', async () => daily(), now);
  const a = { ...nvda, ...facts, name: 'getPriceHistory', status: 'verified' };
  const b = { ...a, symbol: 'AMD', returnPct: 15, latest: { ...a.latest, price: 115 } };
  const n = { questionToAnswer: 'Co bardziej urosło przez tydzień AMD czy Nvidia?', marketData: [a, b] };
  const guessed = { reply: '999 USD' };
  const reply = applyCurrentQuoteGuard(guessed, n).reply;
  assert.match(reply, /^NVDA wypada lepiej o 5,00 pkt proc/);
  assert.doesNotMatch(reply, /999/);
  b.latest.date = '2026-12-14';
  assert.doesNotMatch(applyCurrentQuoteGuard(guessed, n).reply, /wypada lepiej/);
  for (const text of ['Co oznacza ATH?', 'Kto publikuje wyniki po sesji?', 'Jaka jest cena docelowa XTB?']) {
    assert.equal(applyCurrentQuoteGuard(guessed, { questionToAnswer: text }), guessed);
  }
});
