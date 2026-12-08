import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchEarnings, formatEarningsLine } from '../wykop-post/src/earnings.js';
import { publishEarnings } from '../wykop-post/src/earnings-publishing.js';
import { parseEarningsRelease } from '../wykop-post/src/sec-results.js';

const date = '2026-11-24';
const url = 'https://www.sec.gov/Archives/edgar/data/123/release.htm';
const html = `<h2>Consolidated Statements of Operations</h2><p>(in thousands, except per share data)</p>
<table><tr><td></td><td colspan="2">Three Months Ended October 31,</td><td>Nine Months Ended</td></tr>
<tr><td></td><td>2025</td><td>2026</td><td>2026</td></tr>
<tr><td>Total revenue</td><td>10</td><td>15</td><td>45</td></tr>
<tr><td>Net earnings per share&#58;</td></tr><tr><td>Diluted</td><td>$5</td><td>($1.25)</td><td>$8</td></tr>
<tr><td>Weighted average shares:</td></tr><tr><td>Diluted</td><td>50</td><td>55</td><td>56</td></tr></table>`;

test('issuer actuals supersede calendar data and use the most recent quarter and correct scale', async () => {
  const roster = [{ symbol: 'AA', epsActual: 2, epsEstimated: 1, surprise: 100 }];
  const [entry] = await fetchEarnings(date, roster, {
    findRelease: async () => ({ url, html }), fetchImpl: async () => assert.fail('unexpected provider call'),
  });
  assert.equal(entry.epsActual, -1.25);
  assert.equal(entry.revenueActual, 15000);
  assert.equal(entry.surprise, null);
  assert.equal(entry.epsEstimated, null);
  assert.equal(entry.epsSource, 'SEC EDGAR (GAAP)');
  assert.equal(entry.releaseUrl, url);
  assert.equal(formatEarningsLine(entry), '[AA](https://finance.yahoo.com/quote/AA)\nEPS **-1.25**\nRev. **$15000.00**');
});

test('rejects outdated, annual-only or adjusted statements', () => {
  const empty = { epsActual: null, revenueActual: null };
  assert.deepEqual(parseEarningsRelease(html, '2027-11-24'), empty);
  assert.deepEqual(parseEarningsRelease(html.replace('Three Months', 'Nine Months'), date), empty);
  assert.deepEqual(parseEarningsRelease(html.replace('in thousands', 'non-GAAP, in thousands'), date), empty);
});

test('preserves preview order and filing URLs and uses dated Finnhub actuals including zero', async () => {
  const roster = ['FIRST', 'LATE', 'UNKNOWN'].map(symbol => ({ symbol, date }));
  const rows = await fetchEarnings(date, roster, {
    log() {},
    findRelease: async symbol => symbol === 'FIRST' ? { url, html: '<p>See the attachment</p>' } : null,
    fetchImpl: async url => {
      assert.equal(new URL(url).hostname, 'finnhub.io');
      return Response.json({ earningsCalendar: [
        { symbol: 'LATE', date: '2026-08-24', epsActual: 123 },
        { symbol: 'LATE', date, epsActual: 0, epsEstimate: 0 },
      ] });
    },
  });
  assert.deepEqual(rows.map(row => row.symbol), roster.map(row => row.symbol));
  assert.equal(rows[0].releaseUrl, url);
  assert.match(formatEarningsLine(rows[0]), /Oczekujemy/);
  assert.equal(rows[1].epsSource, 'Finnhub');
  assert.equal(formatEarningsLine(rows[1]), '[LATE](https://finance.yahoo.com/quote/LATE)\nEPS **0.00** ✅ (est. 0.00)');
  assert.equal(rows[1].surprise, null);
  assert.match(formatEarningsLine(rows[2]), /UNKNOWN[\s\S]*Oczekujemy/);
});

test('preview keeps the top tickers when estimates are unavailable', async () => {
  const rows = await fetchEarnings(date, null, { log() {}, fetchImpl: async url => {
    if (new URL(url).hostname === 'api.nasdaq.com') return Response.json({ data: { rows: [
      { symbol: 'SMALL', marketCap: 1234 }, { symbol: 'BIG', marketCap: '$11,000,000,000' },
    ] } });
    return new Response(null, { status: 503 });
  } });
  assert.deepEqual(rows.map(row => row.symbol), ['BIG']);
});

test('a publisher with a stale Appwrite snapshot cannot submit another Wykop entry', async () => {
  const rows = [{ symbol: 'AA', date }];
  const record = { $id: date, earnings: JSON.stringify(rows), posted: false };
  const calls = [];
  const tablesDB = {
    async createTransaction({ ttl }) {
      assert.equal(ttl, 60);
      return { $id: 'tx' };
    },
    async updateRow({ transactionId }) { assert.equal(transactionId, 'tx'); },
    async getRow() { return { ...record, posted: true }; },
    async updateTransaction({ rollback }) { calls.push(rollback); },
  };
  await assert.rejects(publishEarnings({
    tablesDB, location: {}, record, rows, kind: 'results', heading: 'Test', getBody: () => ({}),
    token: 'test', log() {}, fetchImpl: () => assert.fail('stale publication sent a request'),
  }), /Earnings record changed/);
  assert.deepEqual(calls, [true]);
});

test('a footnoted latest quarter outranks the earlier comparison period', () => {
  const release = html
    .replace('Three Months Ended October 31,', 'Three Months Ended')
    .replace('<td>2025</td><td>2026</td>', '<td>August 31, 2026</td><td>Nov. 30, 2026 (1)</td>');
  assert.deepEqual(parseEarningsRelease(release, '2026-12-08'), { epsActual: -1.25, revenueActual: 15000 });
  for (const current of ['', 'current fiscal quarter', 'November 31, 2026']) {
    assert.deepEqual(
      parseEarningsRelease(release.replace('Nov. 30, 2026 (1)', current), '2026-12-08'),
      { epsActual: null, revenueActual: null },
    );
  }
});

test('the SEC parser rejects foreign units before figures enter the dollar display', () => {
  for (const unit of ['in millions of Japanese yen', 'in CHF thousands', 'in thousands Malaysian ringgit']) {
    assert.deepEqual(parseEarningsRelease(html.replace('in thousands', unit), date),
      { epsActual: null, revenueActual: null });
  }
  assert.deepEqual(parseEarningsRelease(html.replace('in thousands', 'in thousands of U.S. dollars'), date),
    { epsActual: -1.25, revenueActual: 15000 });
});
