import test from 'node:test';
import assert from 'node:assert/strict';
import { findEarningsRelease } from '../wykop-post/src/sec-filings.js';

const userAgent = 'Wykop earnings test test@example.org';
const date = '2026-11-24';
const acc = '0001571996-26-000050';
const directory = `https://www.sec.gov/Archives/edgar/data/1571996/${acc.replaceAll('-', '')}/`;
const exhibit = `${directory}exhibit991earnings8kq3fy27.htm`;

function secMock(recent, html = '') {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push(url);
    assert.equal(options.headers['User-Agent'], userAgent);
    assert.equal(options.redirect, 'error');
    if (url === 'https://www.sec.gov/files/company_tickers.json') {
      return Response.json({ 0: { cik_str: 1571996, ticker: 'DELL' } });
    }
    if (url === 'https://data.sec.gov/submissions/CIK0001571996.json') {
      return Response.json({ filings: { recent } });
    }
    if (url === directory + acc + '-index.htm') return new Response(html);
    if (url === exhibit) return new Response('<p>Earnings release</p>');
    throw new Error(`Unexpected URL ${url}`);
  };
  return { urls, options: { fetchImpl, userAgent } };
}

test('finds the SEC earnings exhibit on its ET acceptance day and caches the ticker map', async () => {
  const { options, urls } = secMock({
    form: ['8-K', '6-K', '8-K', '8-K'], items: ['2.02', '', '5.02', '2.02,9.01'],
    acceptanceDateTime: ['2026-11-25T06:00:00Z', '2026-11-24T12:00:00Z', '2026-11-24T15:00:00Z', '2026-11-25T00:02:00Z'],
    accessionNumber: ['other', 'foreign', 'unrelated', acc],
  }, `<table>
    <tr><td>1</td><td>Cover</td><td><a href="dell.htm">dell.htm</a></td><td>8-K</td></tr>
    <tr><td>2</td><td>EX-99.1</td><td><a href="${new URL(exhibit).pathname}">Exhibit</a></td><td>EX-99.1</td></tr>
  </table>`);
  assert.deepEqual(await findEarningsRelease('dell', date, options), { url: exhibit, html: '<p>Earnings release</p>' });
  assert.equal(await findEarningsRelease('FAKETICKER', date, options), null);
  assert.equal(urls.length, 4);
});

test('skips exhibit links outside the filing directory', async () => {
  const { options, urls } = secMock({
    form: ['8-K'], items: ['2.02'], acceptanceDateTime: ['2026-11-24T21:09:13Z'], accessionNumber: [acc],
  }, '<tr><td>2</td><td>EX-99.1</td><td><a href="https://example.org/data.htm">data</a></td><td>EX-99.1</td></tr>');
  const logs = [];
  assert.equal(await findEarningsRelease('DELL', date, { ...options, log: message => logs.push(message) }), null);
  assert.match(logs[0], /filing lacks a supported HTML exhibit/);
  assert.equal(urls.length, 3);
});

test('reports access errors separately from absence of a release', async () => {
  await assert.rejects(findEarningsRelease('DELL', date, { fetchImpl: () => assert.fail(), userAgent: '' }), /User-Agent/);
  await assert.rejects(findEarningsRelease('DELL', date, {
    fetchImpl: async () => new Response(null, { status: 503 }), userAgent,
  }), /HTTP 503/);
});

test('backfill can read a release accepted the next New York day', async () => {
  const { options } = secMock({
    form: ['8-K'], items: ['2.02'],
    acceptanceDateTime: ['2026-11-25T12:30:00Z'], accessionNumber: [acc],
  }, `<tr><td>2</td><td>Release</td><td><a href="${exhibit}">Exhibit</a></td><td>EX-99.1</td></tr>`);
  const logs = [];
  assert.equal(await findEarningsRelease('DELL', date, { ...options, log: message => logs.push(message) }), null);
  assert.match(logs[0], /no earnings filing yet/);
  assert.equal((await findEarningsRelease('DELL', date, { ...options, throughDate: '2026-11-25' })).url, exhibit);
});
