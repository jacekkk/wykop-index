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
    }).slice(0, 25);
}

export async function fetchEarnings(date, roster, { fetchImpl = fetch, log = console.log } = {}) {
  let rows = [];
  try {
    const res = await fetchImpl(`https://api.nasdaq.com/api/calendar/earnings?date=${date}`, {
      headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    rows = (await res.json()).data?.rows ?? [];
  } catch (err) {
    if (!roster) throw err;
    log('Nasdaq calendar unavailable, checking saved tickers with Finnhub.');
  }
  const bySymbol = new Map(rows.map(row => [row.symbol, row]));
  const entries = await Promise.all((roster ?? previewCandidates(rows, date)).map(async entry => {
    if (Number.isFinite(entry.epsActual)) return entry;
    const nasdaq = bySymbol.get(entry.symbol);
    let fh;
    try {
      const url = new URL('https://finnhub.io/api/v1/calendar/earnings');
      url.search = new URLSearchParams({ from: date, to: date, symbol: entry.symbol, token: process.env.FINNHUB_API_KEY });
      const res = await fetchImpl(url.toString(), { signal: AbortSignal.timeout(10000) });
      if (res.ok) {
        fh = (await res.json()).earningsCalendar?.find(row => row.symbol === entry.symbol && row.date === date);
      }
    } catch {
      log(`Finnhub lookup unavailable for ${entry.symbol}.`);
    }

    const finnhubActual = amount(fh?.epsActual);
    const epsActual = finnhubActual ?? amount(nasdaq?.eps);
    const usesNasdaq = finnhubActual == null && epsActual != null;
    // Compare actual and consensus from the same provider. Legacy estimates came from Finnhub.
    const epsEstimated = usesNasdaq ? amount(nasdaq.epsForecast)
      : amount(fh?.epsEstimate) ?? entry.epsEstimated ?? null;
    const surprise = epsActual != null && epsEstimated != null && epsEstimated !== 0
      ? (epsActual - epsEstimated) / Math.abs(epsEstimated) * 100 : null;
    return { ...entry, epsActual, epsEstimated, surprise,
      epsSource: epsActual == null ? null : usesNasdaq ? 'Nasdaq' : 'Finnhub',
      revenueActual: amount(fh?.revenueActual) ?? entry.revenueActual ?? null };
  }));
  // Keep the morning selection policy. Evening runs use the saved list in preview order.
  return roster ? entries : entries.filter(entry => entry.epsEstimated != null).slice(0, 10);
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
  if (revenue != null) lines.push(`Rev. **${revenue}**`);
  if (Number.isFinite(entry.changePct) && (entry.epsActual != null || revenue != null)) {
    lines.push(`Reakcja: **${signedPct(entry.changePct)}**`);
  }
  return lines.join('\n');
}

function signedPct(value) {
  return `${value >= 0 ? '+' : ''}${value.toFixed(2)}%`;
}
