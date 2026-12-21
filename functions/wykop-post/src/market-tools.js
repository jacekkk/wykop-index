import { fold } from './archive-text.js';
import { explicitInstruments, mentioned, resolveInstrument } from './market-instruments.js';
import { getMarketData, getPriceHistory, marketReader, periods } from './market-data.js';

const descriptions = {
  resolveInstrument: 'Identify the ticker, exchange and currency. Use only for identification questions.',
  getMarketData: 'Get a timestamped price, session, change and available volume. Resolves the instrument automatically.',
  getPriceHistory: 'Calculate price return, highs, lows and percentage below the high from daily bars. Resolves the instrument automatically.',
};

export const marketDeclarations = Object.entries(descriptions).map(([name, description]) => ({
  name, description, parameters: {
    type: 'OBJECT',
    properties: {
      question: { type: 'INTEGER', description: 'Question number from the input' },
      instrument: { type: 'STRING', description: 'Copy ONE exact ticker, company, asset name, pair or nickname from the question.' },
      ...(name === 'getPriceHistory' && { period: { type: 'STRING', enum: periods } }),
    },
    required: ['question', 'instrument', ...(name === 'getPriceHistory' ? ['period'] : [])],
  },
}));

export const marketInstructions = `For prices, market moves and returns use market tools. Use the exact instrument wording from the question including nicknames and tickers, never a guessed ticker or URL.
For "Po ile teraz szczur?", call getMarketData with instrument "szczur". For ticker identification alone use resolveInstrument.
For "Ile Micron spadł od ATH?" call getPriceHistory with instrument "Micron" and period "max". For a month use 1mo. Use one call per instrument for comparisons with the same period.
For regular quotes, premarket, after-hours, volume or today's move use getMarketData. Do not call resolveInstrument first.
Use market tools only for requested market figures or instrument identification. Skip them for reactions to earnings, banter, index archive statistics, investment opinions and forecasts unless the author also asks for a market figure.`;

export function validateMarketCall({ name, args }, questions) {
  const spec = marketDeclarations.find(d => d.name === name);
  if (!spec || !args || Object.getPrototypeOf(args) !== Object.prototype ||
      Object.keys(args).length !== spec.parameters.required.length ||
      !spec.parameters.required.every(k => Object.hasOwn(args, k)) || !Number.isInteger(args.question)) return null;
  const question = questions[args.question];
  if (!question || !mentioned(question.text, args.instrument)) return null;
  if (name === 'getPriceHistory' && !periods.includes(args.period)) return null;
  if (/\bATH\b/i.test(question.text) && name === 'getPriceHistory' && args.period !== 'max') return null;
  return { ...args };
}

function historyQuestion(text) {
  if (/co (?:to|oznacza)|co znaczy|jak (?:policzy|obliczy)|krach.*indeks|indeks.*krach/i.test(text)) return false;
  return /\bath\b|od szczytu|od maksimum|stop[ayę] zwrotu|(?:uros[lł]|wzros[lł]|spad[lł]|zyska[lł]|straci[lł]).*(?:miesi[aą]c|tydzie[nń]|roku|lat|rok\b)/i.test(text);
}

function requestedSession(text) {
  const q = fold(text);
  if (/\b(?:po (?:sesji|zamknieciu)|after[ -]?hours|post[ -]?market)/.test(q)) return 'post';
  if (/\b(?:przed (?:sesja|otwarciem)|pre[ -]?market)/.test(q)) return 'pre';
}

export function isCurrentPriceQuestion(text) {
  if (!text) return false;
  const q = fold(text);
  if (/wczoraj|byla cena|prognoz|docelow|bedzie kosztowa|za rok|po ile (?:kup|sprzed)/.test(q)) return false;
  if (requestedSession(q) && !/\b(?:wyniki|raport|publik|dlaczego|czemu|wiadomosci)/.test(q)) return true;
  if (/\bpo ile\b|\bile kosztuj[ea]\b|\bpo jakim kursie\b/.test(q)) return true;
  const price = /\b(?:cen[ae]|kurs|notowania|wolumen|wyceniany|wyceniana)\b/.test(q);
  return price && (/\b(?:obecn\w*|aktualn\w*|teraz|dzisiaj|dzis|live|na ten moment|ostatni\w*|jaki|jaka)\b/.test(q) ||
    /^(?:@\S+\s+)?(?:kurs|cena|notowania|wolumen) /.test(q));
}

// The planner is optional. A known explicit listing is enough to answer a
// direct price question without trusting a search-result URL.
function contextInstrument(text, notification) {
  // For a bare follow-up use only a single recognized listing in the
  // immediate parent. Never scan sibling comments or pass them to planning.
  const bare = fold(text.replace(/@[\w-]+:?\s*/g, '')).trim();
  if (!/^(?:a )?(?:po ile|jaki kurs|jaka cena|ile kosztuje)(?: teraz| dzis)?[?!. ]*$/.test(bare)) return [];
  const parent = notification.ancestorIds?.at(-1);
  const content = parent
    ? notification.comments?.find(c => String(c.id) === String(parent))?.content
    : notification.post?.content;
  const names = explicitInstruments((content ?? '').slice(0, 800));
  return names.length === 1 ? names : [];
}

export function addQuoteFallbacks(requests, questions, notifications, maxCalls) {
  for (const { question, text } of questions) {
    if (!isCurrentPriceQuestion(text) || historyQuestion(text)) continue;
    const local = requests.filter(r => r.args.question === question);
    const explicit = explicitInstruments(text);
    const names = explicit.length ? explicit : contextInstrument(text, notifications[question]);
    if (names.length > 2) continue;
    for (const instrument of names) {
      if (requests.length >= maxCalls || local.length >= 2) break;
      if (local.some(r => r.name === 'getMarketData' && mentioned(instrument, r.args.instrument))) continue;
      const request = { name: 'getMarketData', args: { question, instrument } };
      requests.push(request);
      local.push(request);
    }
  }
}

export async function runMarketTools(requests, notifications, signal, log) {
  const read = marketReader(signal);
  const now = Date.now();
  async function lookup({ name, args }) {
    const { question, instrument, period } = args;
    let result;
    try {
      const listing = await resolveInstrument(instrument, read);
      if (listing?.ambiguous) result = { status: 'ambiguous' };
      else if (listing) {
        let facts = {};
        if (name === 'getMarketData') {
          const session = requestedSession(notifications[question].questionToAnswer);
          facts = await getMarketData(listing, read, now, session);
        }
        if (name === 'getPriceHistory') facts = await getPriceHistory(listing, period, read, now);
        if (facts) result = { ...listing, ...facts, status: 'verified' };
      }
    } catch {
      // Never log a provider error body or request credentials.
    }
    result ??= { status: signal.aborted ? 'deadline' : 'unavailable' };
    log(`Market lookup ${JSON.stringify({ name, question, period, status: result.status, source: result.source })}`);
    return { name, ...result };
  }
  const results = await Promise.all(requests.map(lookup));
  for (const [i, request] of requests.entries()) {
    const notification = notifications[request.args.question];
    const result = results[i];
    if (result.observedAt) {
      result.observedAtWarsaw = new Date(result.observedAt).toLocaleString('pl-PL', {
        timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short',
      });
    }
    (notification.marketData ??= []).push(result);
    const [a, b] = notification.marketData;
    if (b && [a, b].every(r => r.name === 'getPriceHistory' && r.status === 'verified') &&
        a.symbol !== b.symbol && a.period === b.period &&
        a.first.date === b.first.date && a.latest.date === b.latest.date) {
      notification.returnComparison = {
        first: a.symbol, second: b.symbol,
        firstMinusSecondPercentagePoints: Number((a.returnPct - b.returnPct).toFixed(3)),
      };
    }
  }
}

// Validation can decline a draft, never compose one. Check explicit market
// amounts against this mention's evidence, allowing ordinary quote rounding.
function sameNumber(actual, expected) {
  return Number.isFinite(expected) &&
    (actual === expected || [2, 3, 4, 5, 6, 8].some(n => actual === Number(expected.toFixed(n))));
}

const currencyCodes = new Map([['$', 'USD'], ['€', 'EUR'], ['ZŁ', 'PLN']]);
const figure = /(?<![\p{L}\d])([$€])?\s*([+\-−]?\d+(?:[ \u00a0\u202f]\d{3})*(?:[.,]\d+)?)\s*(%|pkt\.?\s*proc\.?|USDT|USD|EUR|PLN|HKD|JPY|CHF|GBP|zł|[$€])?/giu;

export function hasUnsupportedMarketFigures(text, notification) {
  const { questionToAnswer, marketData = [], returnComparison } = notification;
  const quote = isCurrentPriceQuestion(questionToAnswer);
  const history = historyQuestion(questionToAnswer);
  // An incidental lookup must not veto an earnings discussion. An EPS
  // amount in that discussion is not a claim about the share price.
  if (!quote && !history) return false;

  const verified = marketData.filter(r => r.status === 'verified');
  // Dates, session times, time spans and index names can also contain digits.
  const body = text
    .replace(/\b(?:\d{4}-\d\d-\d\d|\d{1,2}\.\d{1,2}\.\d{2,4}|\d{1,2}:\d{2}(?::\d{2})?)\b/g, ' ')
    .replace(/\b(?:S&P\s*500|Nasdaq\s*100|WIG\s*20|\d+\s*(?:h|min|minut\w*|godzin\w*|dni|tygodni\w*|lat))\b/gi, ' ');
  for (const [, prefix, raw, suffix] of body.matchAll(figure)) {
    const amount = Number(raw.replace(/\s/g, '').replace(',', '.').replace('−', '-'));
    const unit = (prefix || suffix || '').toUpperCase();
    if (unit.startsWith('PKT')) {
      if (!sameNumber(Math.abs(amount), Math.abs(returnComparison?.firstMinusSecondPercentagePoints))) return true;
      continue;
    }
    const supported = verified.some(r => {
      if (unit === '%') {
        return [r.changePct, r.returnPct, r.fromHighPct].some(v => sameNumber(amount, v));
      }
      if (unit && (currencyCodes.get(unit) ?? unit) !== r.currency) return false;
      if (!unit && (amount === r.volume || amount === r.observations)) return true;
      if (r.name === 'getMarketData') return sameNumber(amount, r.price);
      if (r.name !== 'getPriceHistory' || (quote && !history)) return false;
      return [r.first, r.latest, r.low, r.high].some(v => sameNumber(amount, v?.price));
    });
    if (!supported) return true;
  }
  return false;
}
