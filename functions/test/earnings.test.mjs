import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchEarnings, formatEarningsLine } from '../wykop-post/src/earnings.js';

const date = '2026-11-24';

test('evening refresh preserves the preview when the calendar changes or only partial results arrive', async () => {
  const roster = [
    { symbol: 'DELL', date, epsEstimated: 2.5, time: 'time-after-hours' },
    { symbol: 'ADI', date, epsActual: 4.06, epsEstimated: 3.92 },
    { symbol: 'WDAY', date, revenueActual: 500 },
    { symbol: 'NTNX', date },
  ];
  const result = await fetchEarnings(date, roster, { fetchImpl: async url => {
    if (url.startsWith('https://api.nasdaq.com/')) return Response.json({ data: { rows: [
      { symbol: 'DELL', eps: '($1.00)', epsForecast: '($2.00)' },
      { symbol: 'OTHER', eps: '$8.00' },
    ] } });
    const symbol = new URL(url).searchParams.get('symbol');
    assert.ok(['DELL', 'WDAY', 'NTNX'].includes(symbol));
    if (symbol === 'NTNX') return Response.json({ earningsCalendar: [
      { symbol, date: '2026-08-24', epsActual: 123 },
      { symbol, date, epsActual: 0, epsEstimate: 0 },
    ] });
    return new Response(null, { status: 503 });
  } });
  assert.deepEqual(result.map(e => e.symbol), roster.map(e => e.symbol));
  assert.deepEqual(result[1], roster[1]);
  assert.equal(result[0].epsActual, -1);
  assert.equal(result[0].epsEstimated, -2);
  assert.equal(result[0].surprise, 50);
  assert.match(formatEarningsLine(result[0]), /Nasdaq/);
  assert.match(formatEarningsLine(result[2]), /Oczekujemy na dane EPS\.[\s\S]*Rev\./);
  assert.equal(result[3].epsActual, 0);
  assert.equal(result[3].surprise, null);
});

test('fetched actuals survive a calendar outage and unavailable tickers stay visible', async () => {
  const rows = await fetchEarnings(date, [{ symbol: 'FIRST', date }, { symbol: 'LATE', date }], {
    log() {},
    fetchImpl: async url => {
      if (url.includes('nasdaq.com')) return new Response(null, { status: 503 });
      return Response.json({ earningsCalendar: [{ symbol: 'FIRST', date, epsActual: 1.5 }] });
    },
  });
  assert.match(formatEarningsLine(rows[0]), /1\.50.*Finnhub/);
  assert.match(formatEarningsLine(rows[1]), /LATE[\s\S]*Oczekujemy/);
});
