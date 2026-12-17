import { fold } from './archive-text.js';

// A symbol is meaningful only within a particular listing. Keep these
// identifiers independent of search rankings and the model's suggestions.
const listings = new Map();
const key = text => fold(text).trim().replace(/\s+/g, ' ').toUpperCase();

function add(symbol, exchange, currency, type, aliases) {
  const listing = { symbol, exchange, currency, type };
  for (const name of [symbol, ...aliases]) listings.set(key(name), listing);
}
for (const [symbol, ...aliases] of [
  ['XTB', 'szczur', 'szczura', 'szczurze'], ['PKN', 'Orlen', 'Orlenu', 'Olejorz', 'Olejorza'],
  ['CDR', 'CD Projekt', 'CD Projekt Red'], ['PKO', 'PKO BP'], ['KGH', 'KGHM'], ['PZU'], ['ALE', 'Allegro'],
]) add(symbol + '.WA', 'WSE', 'PLN', 'EQUITY', [symbol, ...aliases]);
for (const [symbol, ...aliases] of [
  ['MSFT', 'Microsoft', 'Microsoftu', 'Okniorz', 'Okniorza'], ['MU', 'Micron', 'Microna'],
  ['TSLA', 'Tesla', 'Tesli', 'Teslę'], ['NVDA', 'Nvidia', 'Nvidii', 'Nvidię'],
  ['AMD'], ['AAPL', 'Apple'], ['AMZN', 'Amazon', 'Amazonu'], ['PLTR', 'Palantir', 'Palantira'],
  ['META', 'Meta Platforms'], ['INTC', 'Intel', 'Intela'], ['GOOGL'], ['GOOG'],
]) add(symbol, 'NMS', 'USD', 'EQUITY', aliases);
add('WIG20.WA', 'WSE', 'PLN', 'INDEX', ['WIG20', 'WIG 20']);
add('^GSPC', 'SNP', 'USD', 'INDEX', ['S&P 500', 'S&P500', 'SP500', 'SPX']);
add('^IXIC', 'NIM', 'USD', 'INDEX', ['Nasdaq Composite', 'IXIC']);
add('^NDX', 'NIM', 'USD', 'INDEX', ['Nasdaq 100', 'Nasdaq100', 'NDX']);
add('GC=F', 'CMX', 'USD', 'FUTURE', ['złoto futures', 'gold futures', 'GC']);
add('SI=F', 'CMX', 'USD', 'FUTURE', ['srebro futures', 'silver futures', 'SI']);
add('CL=F', 'NYM', 'USD', 'FUTURE', ['ropa WTI', 'WTI']);
add('BZ=F', 'NYM', 'USD', 'FUTURE', ['ropa Brent', 'Brent']);
for (const pair of ['USDPLN', 'EURPLN', 'CHFPLN', 'GBPPLN', 'EURUSD', 'GBPUSD', 'USDJPY', 'USDCHF']) {
  add(pair + '=X', 'CCY', pair.slice(3), 'CURRENCY', [pair, pair.slice(0, 3) + '/' + pair.slice(3)]);
}
export const coins = new Map([['BTC', 'bitcoin'], ['ETH', 'ethereum'], ['SOL', 'solana'], ['XRP', 'ripple']]);
for (const [ticker, name] of coins) {
  add(ticker + '-USD', 'CCC', 'USD', 'CRYPTOCURRENCY', [ticker, name, ticker + '/USD', ticker + 'USD',
    ...(ticker === 'BTC' ? ['bitcoina'] : [])]);
  add(ticker + 'USDT', 'Binance', 'USDT', 'CRYPTOCURRENCY', [ticker + '/USDT', ticker + '-USDT']);
}

const literal = /^[\p{L}\p{N}^][\p{L}\p{N} &./=-]{0,39}$/u;
const words = text => text.replace(/https?:\/\/\S+|@[\w-]+/gi, ' ').match(/[\p{L}\p{N}^][\p{L}\p{N}&./=-]*/gu)
  ?.map(token => token.replace(/\.+$/, '')) ?? [];

// Accept a literal from this question or the exact symbol of a known alias.
// A model-supplied URL, a different mention's ticker or a search snippet cannot choose the listing.
export function mentioned(text, instrument) {
  if (typeof instrument !== 'string' || !literal.test(instrument) || instrument.includes('..')) return false;
  const listing = listings.get(key(instrument));
  if (listing && key(instrument) === listing.symbol && explicitInstruments(text).some(name => listings.get(key(name)) === listing)) return true;
  const tokens = words(text);
  return tokens.some((_, i) => {
    for (let n = 1; n <= 4 && i + n <= tokens.length; n++) {
      if (key(tokens.slice(i, i + n).join(' ')) === key(instrument)) return true;
    }
    return false;
  });
}

// Preserve direct price checks even when Gemini skips or cannot plan.
export function explicitInstruments(text) {
  const tokens = words(text);
  const found = new Map();
  for (let i = 0; i < tokens.length; i++) {
    for (let size = Math.min(3, tokens.length - i); size; size--) {
      const name = tokens.slice(i, i + size).join(' ');
      if (name === 'ale' || name === 'Ale' || name === 'si') continue;
      const listing = listings.get(key(name));
      if (listing) {
        found.set(listing.symbol, name);
        i += size - 1;
        break;
      }
    }
  }
  return [...found.values()];
}

const regions = new Map([
  ['NMS', 'USD'], ['NGM', 'USD'], ['NCM', 'USD'], ['NYQ', 'USD'], ['PCX', 'USD'], ['ASE', 'USD'],
  ['WSE', 'PLN'], ['HKG', 'HKD'], ['GER', 'EUR'],
]);

export async function resolveInstrument(name, read) {
  const normalized = key(name);
  if (listings.has(normalized)) return listings.get(normalized);
  const params = new URLSearchParams({ q: name, quotesCount: '8', newsCount: '0' });
  const response = await read('https://query1.finance.yahoo.com/v1/finance/search?' + params);
  const matches = new Map();
  for (const item of (response?.quotes ?? []).slice(0, 8)) {
    if (!['EQUITY', 'ETF'].includes(item?.quoteType) || typeof item.symbol !== 'string' ||
        !/^[A-Z0-9][A-Z0-9-]{0,10}(?:\.[A-Z]{1,3})?$/.test(item.symbol)) continue;
    const exact = item.symbol === normalized;
    const byName = [item.longname, item.shortname].some(label =>
      typeof label === 'string' && (key(label) + ' ').startsWith(normalized + ' '));
    if (!exact && !byName) continue;
    matches.set(item.symbol, { symbol: item.symbol, exchange: item.exchange,
      currency: regions.get(item.exchange), type: item.quoteType });
  }
  const match = matches.get(normalized) ?? (matches.size === 1 && [...matches.values()][0]);
  if (!match) return matches.size ? { ambiguous: true } : null;
  if (!match.currency) return null;
  const suffix = { WSE: '.WA', HKG: '.HK', GER: '.DE' }[match.exchange];
  if (suffix ? !match.symbol.endsWith(suffix) : match.symbol.includes('.')) return null;
  return match;
}
