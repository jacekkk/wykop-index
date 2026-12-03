import { findEarningsRelease } from './sec-filings.js';
import { parseEarningsRelease } from './sec-results.js';
import { formatEps, formatRevenue } from './utils.js';

function amount(value) {
  if (Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const clean = value.trim().replace(/[$,]/g, '').replace(/^\((.+)\)$/, '-$1');
  return /^-?\d+(\.\d+)?$/.test(clean) && Number.isFinite(Number(clean)) ? Number(clean) : null;
}

function previewCandidates(rows, date) {
  const seen = new Set();
  return rows.map(row => ({
    symbol: row.symbol, name: row.name || null, time: row.time || null,
    marketCap: amount(row.marketCap), date,
  })).filter(row => row.symbol && row.marketCap >= 10_000_000_000)
    .sort((a, b) => b.marketCap - a.marketCap)
    .filter(row => {
      const key = row.name?.trim().toLowerCase() || row.symbol;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).slice(0, 10);
}

async function fetchPreview(date, fetchImpl) {
  const res = await fetchImpl(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, {
    headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Nasdaq calendar returned HTTP ${res.status}`);
  return previewCandidates((await res.json()).data?.rows ?? [], date);
}

async function applyFiling(entry, date, options) {
  if (entry.releaseUrl) return entry;
  const release = await options.findRelease(entry.symbol, date, options);
  if (!release) return entry;

  const { epsActual, revenueActual } = parseEarningsRelease(release.html, date);
  const result = { ...entry, releaseUrl: release.url };
  if (Number.isFinite(epsActual)) {
    Object.assign(result, {
      epsActual, epsSource: 'SEC EDGAR (GAAP)', epsEstimated: null, surprise: null,
    });
  }
  if (Number.isFinite(revenueActual)) {
    Object.assign(result, { revenueActual, revenueSource: 'SEC EDGAR' });
  }
  return result;
}

async function fillFromFinnhub(entry, date, fetchImpl) {
  if (Number.isFinite(entry.epsActual) && Number.isFinite(entry.revenueActual)) return entry;
  const url = new URL('https://finnhub.io/api/v1/calendar/earnings');
  url.search = new URLSearchParams({ from: date, to: date, symbol: entry.symbol, token: process.env.FINNHUB_API_KEY });
  const res = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const fh = (await res.json()).earningsCalendar?.find(row => row.symbol === entry.symbol && row.date === date);
  if (!fh) return entry;
  const result = { ...entry };
  if (entry.epsActual == null) {
    result.epsActual = amount(fh.epsActual);
    result.epsEstimated = amount(fh.epsEstimate) ?? entry.epsEstimated ?? null;
    if (result.epsActual != null) {
      result.epsSource = 'Finnhub';
      result.surprise = result.epsEstimated != null && result.epsEstimated !== 0
        ? (result.epsActual - result.epsEstimated) / Math.abs(result.epsEstimated) * 100 : null;
    }
  }
  if (entry.revenueActual == null && amount(fh.revenueActual) != null) {
    result.revenueActual = amount(fh.revenueActual);
    result.revenueSource = 'Finnhub';
  }
  return result;
}

export async function fetchEarnings(date, roster, {
  fetchImpl = fetch, log = console.log, findRelease = findEarningsRelease,
} = {}) {
  const companies = roster ?? await fetchPreview(date, fetchImpl);
  const options = {
    fetchImpl, findRelease, signal: AbortSignal.timeout(30000),
    userAgent: process.env.SEC_USER_AGENT?.trim() || 'WykopIndex/1.0 (+https://github.com/jacekkk/wykop-index/issues)',
  };
  return Promise.all(companies.map(async company => {
    let entry = company;
    if (roster) {
      try {
        entry = await applyFiling(company, date, options);
      } catch (err) {
        log(`EDGAR lookup for ${company.symbol} failed: ${err.message}`);
      }
    }
    try {
      return await fillFromFinnhub(entry, date, fetchImpl);
    } catch {
      log(`Finnhub lookup unavailable for ${company.symbol}.`);
      return entry;
    }
  }));
}

export function formatEarningsLine(entry) {
  const label = `[${entry.symbol}](https://finance.yahoo.com/quote/${entry.symbol})${entry.name ? ' (' + entry.name + ')' : ''}`;
  const lines = [label];
  if (Number.isFinite(entry.epsActual)) {
    const est = entry.epsEstimated;
    const comparison = est == null ? '' : ` ${entry.epsActual >= est ? '✅' : '❌'} (est. ${formatEps(est)})`;
    const surprise = entry.surprise == null ? '' : ` ${signedPct(entry.surprise)}`;
    lines.push(`EPS **${formatEps(entry.epsActual)}**${comparison}${surprise} · ${entry.epsSource || 'Finnhub'}`);
  } else {
    lines.push('Oczekujemy na dane EPS.');
  }
  const revenue = formatRevenue(entry.revenueActual);
  if (revenue != null) lines.push(`Rev. **${revenue}** · ${entry.revenueSource || 'Finnhub'}`);
  if (Number.isFinite(entry.changePct) && (entry.epsActual != null || revenue != null)) {
    lines.push(`Reakcja: **${signedPct(entry.changePct)}**`);
  }
  if (entry.releaseUrl) lines.push(`[Raport spółki w EDGAR](${entry.releaseUrl})`);
  return lines.join('\n');
}

function signedPct(value) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}
