import { setTimeout as delay } from 'node:timers/promises';

const tickerUrl = 'https://www.sec.gov/files/company_tickers.json';
const cacheDuration = 24 * 60 * 60 * 1000;
const tickerCache = new WeakMap();
const easternDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
});
let nextRequestAt = 0;
let backoffUntil = 0;

async function readSec(url, { fetchImpl, signal, userAgent }, format) {
  if (Date.now() < backoffUntil) throw new Error('EDGAR requests are temporarily paused');
  // Share one budget across all tickers in this function instance.
  const startAt = Math.max(Date.now(), nextRequestAt);
  nextRequestAt = startAt + 250;
  if (startAt > Date.now()) await delay(startAt - Date.now(), undefined, { signal });
  if (Date.now() < backoffUntil) throw new Error('EDGAR requests are temporarily paused');

  const timeout = AbortSignal.timeout(10000);
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': userAgent, Accept: format === 'json' ? 'application/json' : 'text/html' },
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!res.ok) {
    if (res.status === 429 || res.status === 403) {
      const retry = res.headers.get('Retry-After');
      const retryAt = retry && !/^\d+$/.test(retry) ? Date.parse(retry) : Date.now() + Number(retry) * 1000;
      backoffUntil = Math.max(Date.now() + 600000, retryAt || 0);
    }
    await res.body?.cancel();
    throw new Error(`EDGAR returned HTTP ${res.status}`);
  }
  const limit = 5 * 1024 * 1024;
  const chunks = [];
  let length = 0;
  for await (const chunk of res.body) {
    length += chunk.length;
    if (length > limit) throw new Error('EDGAR response exceeds size limit');
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString('utf8');
  return format === 'json' ? JSON.parse(body) : body;
}

async function issuerCiks(options) {
  const cached = tickerCache.get(options.fetchImpl);
  if (cached && Date.now() < cached.expiresAt) return cached.pending;
  const pending = readSec(tickerUrl, options, 'json').then(data => {
    const issuers = new Map();
    for (const row of Object.values(data)) {
      if (typeof row.ticker === 'string' && /^\d{1,10}$/.test(row.cik_str)) {
        issuers.set(row.ticker.toUpperCase(), String(row.cik_str).padStart(10, '0'));
      }
    }
    if (!issuers.size) throw new Error('Invalid EDGAR ticker directory');
    return issuers;
  });
  tickerCache.set(options.fetchImpl, { pending, expiresAt: Date.now() + cacheDuration });
  try {
    return await pending;
  } catch (error) {
    tickerCache.delete(options.fetchImpl);
    throw error;
  }
}

function releaseUrl(index, directory) {
  for (const [row] of index.matchAll(/<tr\b[^>]*>[\s\S]*?<\/tr>/gi)) {
    const cells = Array.from(row.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi), match => match[1]);
    if (cells[3]?.trim().toUpperCase() !== 'EX-99.1') continue;
    const href = cells[2]?.match(/\bhref\s*=\s*["']([^"']+)["']/i)?.[1];
    if (!href) continue;
    let url = new URL(href, directory);
    if (url.origin === 'https://www.sec.gov' && url.pathname === '/ix' && url.searchParams.has('doc')) {
      url = new URL(url.searchParams.get('doc'), directory);
    }
    if (url.href.startsWith(directory) && /^[\w.-]+\.html?$/i.test(url.href.slice(directory.length))) {
      return url.href;
    }
  }
  return null;
}

// U.S. domestic earnings announcements: Item 2.02 of Form 8-K with an HTML release in Exhibit 99.1.
export async function findEarningsRelease(symbol, date, {
  fetchImpl = fetch, signal, userAgent, throughDate = date, previousReleaseUrl, log = () => {},
} = {}) {
  if (!userAgent || !/(?:\S+@\S+\.\S+|https:\/\/[^\s)]+)/.test(userAgent) || /[\r\n]/.test(userAgent)) {
    throw new Error('EDGAR requires an identifying User-Agent with a contact address');
  }
  const options = { fetchImpl, signal, userAgent };
  const issuers = await issuerCiks(options);
  const cik = issuers.get(symbol.toUpperCase().replace(/\./g, '-'));
  if (!cik) {
    log(`EDGAR ${date} ${symbol}: ticker not in SEC issuer directory.`);
    return null;
  }
  const history = await readSec(`https://data.sec.gov/submissions/CIK${cik}.json`, options, 'json');
  const filings = history.filings?.recent;
  if (!Array.isArray(filings?.form)) throw new Error('Invalid EDGAR filing history');
  let foundFiling = false;
  for (const [i, form] of filings.form.entries()) {
    if (!['8-K', '8-K/A'].includes(form) || !filings.items?.[i]?.split(/\s*,\s*/).includes('2.02')) continue;
    const accepted = Date.parse(filings.acceptanceDateTime?.[i]);
    if (!Number.isFinite(accepted)) continue;
    const acceptedDate = easternDate.format(accepted);
    if (acceptedDate < date || acceptedDate > throughDate) continue;
    const accession = filings.accessionNumber?.[i];
    if (!/^\d{10}-\d{2}-\d{6}$/.test(accession)) continue;
    foundFiling = true;
    const directory = `https://www.sec.gov/Archives/edgar/data/${Number(cik)}/${accession.replaceAll('-', '')}/`;
    const index = await readSec(`${directory}${accession}-index.htm`, options, 'html');
    const url = releaseUrl(index, directory);
    if (url && url === previousReleaseUrl) {
      log(`EDGAR ${date} ${symbol}: no newer release to parse.`);
      return null;
    }
    if (url) return { url, html: await readSec(url, options, 'html') };
  }
  log(`EDGAR ${date} ${symbol}: ${foundFiling ? 'filing lacks a supported HTML exhibit' : 'no earnings filing yet'}.`);
  return null;
}
