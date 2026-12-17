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
Use market tools only for requested market figures or instrument identification. Never use them for index archive statistics, investment opinions, forecasts or earnings report figures.`;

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
    (notifications[request.args.question].marketData ??= []).push(results[i]);
  }
}

const sessions = { pre: 'przed sesją', regular: 'sesja regularna', post: 'po sesji', continuous: 'rynek 24/7' };
const format = (value, digits = 2) => value.toLocaleString('pl-PL', { minimumFractionDigits: 2, maximumFractionDigits: digits });
const price = (value, type) => format(value, type === 'CURRENCY' ? 5 : value < 1 ? 8 : 2);
const pct = value => `${value > 0 ? '+' : ''}${format(value)}%`;

function render(result, question) {
  if (result.status === 'ambiguous') return 'Pasuje kilka instrumentów. Podaj proszę ticker i giełdę.';
  if (result.status !== 'verified') return 'Nie udało mi się zweryfikować danych dla tego instrumentu.';
  const { symbol, currency, type, source, session, observedAt } = result;
  const unit = type === 'INDEX' ? 'pkt' : currency;
  if (result.name === 'resolveInstrument') return `${symbol} (${result.exchange}, ${currency})`;
  if (result.name === 'getPriceHistory') {
    const { first, latest, high, low, returnPct, fromHighPct } = result;
    if (result.period === 'max' && /\bATH\b/i.test(question)) {
      return `${symbol}: ${pct(fromHighPct)} od ATH (${price(high.price, type)} ${unit} z ${high.date}). Ostatnia cena z danych dziennych: ${price(latest.price, type)} ${unit} (${latest.date}, ${source}).`;
    }
    const peak = result.period === 'max' ? 'ATH' : 'Maks.';
    return `${symbol} (${first.date} – ${latest.date}): ${price(first.price, type)} → ${price(latest.price, type)} ${unit} (${pct(returnPct)}). ${peak} ${price(high.price, type)} (${high.date}), min. ${price(low.price, type)} (${low.date}). Od szczytu ${pct(fromHighPct)}. Dane dzienne, ${source}.`;
  }
  const time = new Date(observedAt).toLocaleString('pl-PL', {
    timeZone: 'Europe/Warsaw', dateStyle: 'short', timeStyle: 'short',
  });
  const label = result.delayed || Date.now() - Date.parse(observedAt) > 5 * 60_000
    ? 'ostatnie dostępne, możliwe opóźnienie' : 'notowanie';
  const info = [label, sessions[session], time + ' (PL)', source].filter(Boolean).join(', ');
  const basis = result.changeBasis === '24h' ? '24 h' : 'względem zamknięcia';
  const change = result.changePct == null ? '' : `, ${pct(result.changePct)} ${basis}`;
  const volume = /wolumen|volume|obroty/i.test(question)
    ? ` Wolumen: ${result.volume?.toLocaleString('pl-PL') ?? 'brak danych'}.` : '';
  return `${symbol}: ${price(result.price, type)} ${unit}${change} (${info}).${volume}`;
}

// Direct market answers are assembled from this notification's typed facts.
// Web results and generated numbers cannot replace missing provider data.
export function applyCurrentQuoteGuard(reply, notification) {
  const question = notification.questionToAnswer;
  const market = notification.marketData ?? [];
  const wantsHistory = historyQuestion(question);
  const wantsPrice = isCurrentPriceQuestion(question);
  if (!market.length && !wantsPrice && !wantsHistory && !notification.marketRejected) return reply;
  if (wantsPrice && !market.length && !explicitInstruments(question).length) {
    return { ...reply, reply: 'O który instrument chodzi? Podaj proszę ticker i giełdę.' };
  }
  const results = market.filter(r => {
    if (r.status === 'ambiguous') return true;
    if (wantsHistory) return r.name === 'getPriceHistory';
    if (wantsPrice) return r.name === 'getMarketData';
    return true;
  });
  const lines = [...new Set(results.map(r => render(r, question)))];
  if (results.length === 2 && results.every(r => r.name === 'getPriceHistory' && r.status === 'verified')) {
    const [a, b] = results;
    if (a.symbol !== b.symbol && a.first.date === b.first.date && a.latest.date === b.latest.date) {
      const difference = a.returnPct - b.returnPct;
      lines.unshift(difference === 0 ? 'Taka sama zmiana procentowa.' :
        `${difference > 0 ? a.symbol : b.symbol} wypada lepiej o ${format(Math.abs(difference))} pkt proc.`);
    }
  }
  const answer = lines.join('\n');
  return {
    ...reply,
    reply: answer && answer.length <= 800 ? answer : 'Nie udało mi się zweryfikować danych rynkowych, więc nie będę zgadywać.',
  };
}
