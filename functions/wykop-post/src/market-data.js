import { coins } from './market-instruments.js';

const minute = 60_000;
const day = 24 * 60 * minute;
const positive = value => Number.isFinite(value) && value > 0;
function percent(price, base) {
  if (!positive(price) || !positive(base)) return null;
  const value = (price / base - 1) * 100;
  return Number.isFinite(value) ? Number(value.toFixed(3)) : null;
}

// Cache pending reads as well as successes. The key and cache are local to
// one execution. Credentials are never part of URLs or returned objects.
export function marketReader(signal, fetchImpl = fetch) {
  const cache = new Map();
  async function request(url, headers) {
    const response = await fetchImpl(url, {
      redirect: 'error', headers, signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]),
    });
    if (!response.ok || !response.body) return null;
    // A century of daily OHLC bars fits comfortably within this cap.
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > 5_000_000) return null;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  }
  return (url, headers = {}) => {
    if (signal.aborted) return Promise.resolve(null);
    if (!cache.has(url)) cache.set(url, request(url, headers).catch(() => null));
    return cache.get(url);
  };
}

function yahooUrl(instrument, query, server = 1) {
  return `https://query${server}.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(instrument.symbol)}?${query}`;
}

function chartFor(json, instrument, interval) {
  const chart = json?.chart?.result?.[0];
  const meta = chart?.meta;
  if (json?.chart?.error || meta?.symbol !== instrument.symbol || meta.exchangeName !== instrument.exchange ||
      meta.currency !== instrument.currency || meta.instrumentType !== instrument.type ||
      meta.dataGranularity !== interval || !Array.isArray(chart.timestamp)) return null;
  return chart;
}

function sessionAt(instrument, time, periods) {
  if (instrument.type === 'CRYPTOCURRENCY') return 'continuous';
  for (const part of ['regular', 'pre', 'post']) {
    const period = periods?.[part];
    if (time >= period?.start && time < period?.end) return part;
  }
  // Do not guess session boundaries on
  // holidays or half days, or reuse today's hours for yesterday's quote.
  return 'unknown';
}

function parseMinute(instrument, chart, requestedSession) {
  if (!chart) return null;
  const { meta, timestamp } = chart;
  const bars = chart.indicators?.quote?.[0];
  if (!Array.isArray(bars?.close) || bars.close.length !== timestamp.length) return null;
  const within = (t, period) => t >= period.start && t < period.end;
  const ranges = part => Array.isArray(meta.tradingPeriods?.[part])
    ? meta.tradingPeriods[part].flat().filter(range => range?.start < range?.end) : [];
  const intervals = ranges(requestedSession);
  const i = bars.close.findLastIndex((value, idx) => positive(value) &&
    (!requestedSession || intervals.some(range => within(timestamp[idx], range))));
  if (i < 0) return null;
  const time = timestamp[i];
  const session = requestedSession ?? sessionAt(instrument, time, meta.currentTradingPeriod);
  const extended = session === 'pre' || session === 'post';
  let baseline = extended ? meta.regularMarketPrice : meta.previousClose;
  if (requestedSession) {
    // A past post-market or pre-market bar needs the close immediately
    // preceding that session, even if another session has since opened.
    const prior = ranges('regular').findLast(range => range.end <= time);
    const last = prior ? bars.close.findLastIndex((value, idx) =>
      positive(value) && within(timestamp[idx], prior)) : -1;
    baseline = prior && meta.regularMarketTime >= prior.end - 60 && meta.regularMarketTime <= prior.end + 60
      ? meta.regularMarketPrice : bars.close[last];
  }
  return {
    price: bars.close[i], time, session, source: 'Yahoo Finance',
    changePct: session === 'unknown' ? null : percent(bars.close[i], baseline),
    changeBasis: 'regularClose',
    volume: session === 'regular' && meta.regularMarketTime <= time + 60 ? meta.regularMarketVolume : null,
  };
}

async function finnhub(instrument, read) {
  const token = process.env.FINNHUB_API_KEY?.trim();
  if (!token) return null;
  // The API binds the response to the exact US symbol in the request.
  const data = await read('https://finnhub.io/api/v1/quote?symbol=' + encodeURIComponent(instrument.symbol),
    { 'X-Finnhub-Token': token });
  if (!data || data.error || (data.symbol && data.symbol !== instrument.symbol) ||
      (data.currency && data.currency !== 'USD')) return null;
  return { source: 'Finnhub', price: data.c, time: data.t, session: 'unknown',
    changePct: percent(data.c, data.pc), changeBasis: 'regularClose' };
}

const tvSymbols = new Map([
  ['^GSPC', 'SP:SPX'], ['^IXIC', 'NASDAQ:IXIC'], ['^NDX', 'NASDAQ:NDX'],
  ['GC=F', 'COMEX:GC1!'], ['SI=F', 'COMEX:SI1!'], ['CL=F', 'NYMEX:CL1!'],
]);

async function tradingView(instrument, read) {
  let listing = tvSymbols.get(instrument.symbol);
  if (instrument.exchange === 'WSE') listing = 'GPW:' + instrument.symbol.slice(0, -3);
  if (instrument.exchange === 'CCY') listing = 'FX_IDC:' + instrument.symbol.slice(0, -2);
  if (!listing) return null;
  const data = await read('https://scanner.tradingview.com/symbol?symbol=' + encodeURIComponent(listing) +
    '&fields=name,exchange,currency,close,change,volume,last_bar_update_time,current_session,update_mode');
  if (!data || listing !== `${data.exchange}:${data.name}` || data.currency !== instrument.currency ||
      !Number.isInteger(data.last_bar_update_time)) return null;
  // Some feeds deliver delayed bars. The bar update is the provider's
  // observation time, which can differ from the time of the last trade.
  return { source: 'TradingView', price: data.close, time: data.last_bar_update_time,
    session: data.current_session === 'market' ? 'regular' : 'unknown', changePct: data.change,
    changeBasis: 'regularClose', volume: data.volume, delayed: data.update_mode !== 'streaming' };
}

async function crypto(instrument, read) {
  if (instrument.currency === 'USDT') {
    const data = await read('https://data-api.binance.vision/api/v3/ticker/24hr?symbol=' + instrument.symbol);
    if (data?.symbol !== instrument.symbol || !Number.isInteger(data.closeTime)) return null;
    return { source: 'Binance', price: Number(data.lastPrice), time: Math.floor(data.closeTime / 1000),
      session: 'continuous', changePct: data.priceChangePercent ? Number(data.priceChangePercent) : null, changeBasis: '24h', volume: Number(data.volume) };
  }
  const id = coins.get(instrument.symbol.split('-')[0]);
  if (!id) return null;
  const data = await read('https://api.coingecko.com/api/v3/simple/price?ids=' + id +
    '&vs_currencies=usd&include_24hr_change=true&include_last_updated_at=true');
  return { source: 'CoinGecko', price: data?.[id]?.usd, time: data?.[id]?.last_updated_at,
    session: 'continuous', changePct: data?.[id]?.usd_24h_change, changeBasis: '24h' };
}

function checked(raw, now) {
  if (!positive(raw?.price) || !Number.isInteger(raw.time)) return null;
  const age = now - raw.time * 1000;
  if (age < -minute || age > 5 * day) return null;
  return {
    price: Number(raw.price.toPrecision(9)), observedAt: new Date(raw.time * 1000).toISOString(),
    source: raw.source, session: raw.session, delayed: Boolean(raw.delayed) || age > 5 * minute,
    changePct: Number.isFinite(raw.changePct) ? Number(raw.changePct.toFixed(3)) : null,
    changeBasis: raw.changeBasis, volume: positive(raw.volume) ? raw.volume : null,
  };
}

export async function getMarketData(instrument, read, now, requestedSession) {
  if (requestedSession) {
    const query = 'interval=1m&range=5d&includePrePost=true';
    for (const server of [1, 2]) {
      const chart = chartFor(await read(yahooUrl(instrument, query, server)), instrument, '1m');
      const quote = checked(parseMinute(instrument, chart, requestedSession), now);
      if (quote) return quote;
    }
    return null;
  }
  const isCrypto = instrument.type === 'CRYPTOCURRENCY';
  if (instrument.currency === 'USDT') return checked(await crypto(instrument, read), now);
  const query = 'interval=1m&range=1d&includePrePost=true';
  const chart = chartFor(await read(yahooUrl(instrument, query)), instrument, '1m');
  const primary = checked(parseMinute(instrument, chart), now);
  if (primary && !primary.delayed) return primary;

  const usStock = instrument.currency === 'USD' && ['EQUITY', 'ETF'].includes(instrument.type);
  const alternative = isCrypto ? crypto : usStock ? finnhub : tradingView;
  const fallback = checked(await alternative(instrument, read), now);
  if (fallback && (!primary || fallback.observedAt > primary.observedAt)) return fallback;
  if (primary) return primary;
  const mirror = chartFor(await read(yahooUrl(instrument, query, 2)), instrument, '1m');
  return checked(parseMinute(instrument, mirror), now);
}

export const periods = ['1w', '1mo', '3mo', '6mo', 'ytd', '1y', '5y', 'max'];

function startOfRange(now, period) {
  const date = new Date(now);
  date.setUTCHours(0, 0, 0, 0);
  if (period === 'max') return 0;
  if (period === '1w') return date.getTime() - 7 * day;
  if (period === 'ytd') return Date.UTC(date.getUTCFullYear(), 0, 0);
  const months = { '1mo': 1, '3mo': 3, '6mo': 6, '1y': 12, '5y': 60 }[period];
  const target = date.getUTCMonth() - months;
  const year = date.getUTCFullYear();
  const last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
  return Date.UTC(year, target, Math.min(date.getUTCDate(), last));
}

function history(chart, period, start, now) {
  if (!chart) return null;
  const { timestamp, meta } = chart;
  const bars = chart.indicators?.quote?.[0];
  if (!['close', 'high', 'low'].every(k => Array.isArray(bars?.[k]) && bars[k].length === timestamp.length)) return null;
  // The last session on or before the boundary is the return baseline.
  // For 'max' require daily coverage back to the listing, never a 52-week proxy.
  const sinceListing = period === 'max';
  if (sinceListing && !positive(meta.firstTradeDate)) return null;
  const first = sinceListing ? 0 : timestamp.findLastIndex(t => t * 1000 < start + day);
  if (first < 0 || first >= timestamp.length - 1 ||
      timestamp[first] * 1000 > (sinceListing ? meta.firstTradeDate * 1000 + 7 * day : start + day) ||
      (!sinceListing && timestamp[first] * 1000 < start - 7 * day)) return null;
  const last = timestamp.length - 1;
  if (timestamp[last] * 1000 < now - 5 * day) return null;
  let high = first, low = first;
  for (let i = first; i <= last; i++) {
    if (!Number.isInteger(timestamp[i]) || timestamp[i] * 1000 > now + minute ||
        (i > first && (timestamp[i] <= timestamp[i - 1] || timestamp[i] - timestamp[i - 1] > 14 * 86400)) ||
        !positive(bars.close[i]) || !positive(bars.low[i]) || !positive(bars.high[i]) ||
        bars.low[i] > bars.close[i] || bars.high[i] < bars.close[i]) return null;
    if (bars.high[i] > bars.high[high]) high = i;
    if (bars.low[i] < bars.low[low]) low = i;
  }
  const localDate = new Intl.DateTimeFormat('sv-SE', { timeZone: meta.exchangeTimezoneName ?? 'UTC' });
  const point = (i, field) => ({
    date: localDate.format(timestamp[i] * 1000), price: Number(bars[field][i].toPrecision(9)),
  });
  return {
    source: 'Yahoo Finance', period, observations: last - first + 1,
    first: point(first, 'close'), latest: point(last, 'close'), high: point(high, 'high'), low: point(low, 'low'),
    returnPct: percent(bars.close[last], bars.close[first]),
    fromHighPct: percent(bars.close[last], bars.high[high]),
  };
}

export async function getPriceHistory(instrument, period, read, now) {
  if (!periods.includes(period) || instrument.currency === 'USDT') return null;
  const start = startOfRange(now, period);
  const query = `period1=${Math.max(0, start - 7 * day) / 1000}&period2=${Math.floor(now / 1000)}&interval=1d`;
  for (const server of [1, 2]) {
    const chart = chartFor(await read(yahooUrl(instrument, query, server)), instrument, '1d');
    const result = history(chart, period, start, now);
    if (result) return result;
  }
  return null;
}
