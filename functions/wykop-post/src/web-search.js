export const searchDeclaration = {
  name: 'searchWeb',
  description: 'Find public news, company developments or external facts needed for one question.',
  parameters: {
    type: 'OBJECT',
    properties: {
      question: { type: 'INTEGER', description: 'Question number from the input' },
      query: { type: 'STRING', description: 'Concise public search terms in Polish or English, up to 160 characters. No URLs or usernames.' },
    },
    required: ['question', 'query'],
  },
};

export const searchInstructions = `Use searchWeb only when the answer needs external facts, such as breaking news, recent company developments or an investment outlook. Write a focused query with the public company name or ticker, relevant event and date when useful. Never copy the whole comment, author, handles, URLs or personal details.
A question about WHY a stock is moving requests both the move and its possible causes. For that question combine getMarketData and searchWeb in this same plan. A price alone cannot explain a move. Use at most one search per question.
Skip searchWeb for casual conversation, reactions to posted earnings, archive questions, prices or returns alone, and questions answerable from the linked article or media. The answer step handles supplied links and attachments. Never use search to look up Wykop users or to replace missing prices or archive data.`;

export function validateSearchCall({ args }, questions) {
  if (!args || Object.getPrototypeOf(args) !== Object.prototype ||
      Object.keys(args).length !== 2 || !Object.hasOwn(args, 'question') || !Object.hasOwn(args, 'query') ||
      !Number.isInteger(args.question) || !questions[args.question] ||
      typeof args.query !== 'string' || args.query.length > 160) return null;
  const query = args.query.trim().replace(/ +/g, ' ');
  if (query.length < 3 || !/\p{L}/u.test(query) || !/^[\p{L}\p{M}\p{N} .,'’"&$%()+/-]+$/u.test(args.query) ||
      /\/\/|\bwww\.|\b[\w-]+\.(?:com|pl|org|net|io|eu|gov|co|info)\b|\d{9,}/i.test(query)) return null;
  return { question: args.question, query };
}

const maxResults = 4;

function clean(value, limit) {
  if (typeof value !== 'string') return '';
  // Strip complete tags and escape every remaining bracket, including tags
  // cut by the input limit. Preserve comparisons such as "EPS < 5, sales > 10".
  return value.slice(0, limit)
    .replace(/<\/?[a-z][^<>]*>|[<>]/gi, token => {
      if (token === '<') return '&lt;';
      if (token === '>') return '&gt;';
      return ' ';
    })
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

function projectResults(items, brave) {
  if (!Array.isArray(items)) throw new Error('Invalid search results');
  const results = [];
  for (const item of items.slice(0, maxResults)) {
    if (typeof item?.url !== 'string' || item.url.length > 1000 || !URL.canParse(item.url)) continue;
    const url = new URL(item.url);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) continue;
    const title = clean(item.title, 200);
    const snippet = clean(brave ? item.description : item.content, 800);
    if (title || snippet) results.push({ title, url: url.href, snippet });
  }
  return results;
}

async function search(query, provider, signal) {
  const brave = provider === 'brave';
  const key = (brave ? process.env.BRAVE_API_KEY : process.env.TAVILY_API_KEY)?.trim();
  if (!key || signal.aborted) return { status: signal.aborted ? 'deadline' : 'unconfigured', results: [] };
  try {
    const options = { signal, redirect: 'error' };
    const response = brave
      ? await fetch(`https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`, {
        ...options, headers: { Accept: 'application/json', 'X-Subscription-Token': key },
      })
      : await fetch('https://api.tavily.com/search', {
        ...options, method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
        body: JSON.stringify({ query, max_results: maxResults, search_depth: 'basic' }),
      });
    if (!response.ok) return { status: 'failed', results: [] };
    const data = await response.json();
    const results = projectResults(brave ? data.web?.results : data.results, brave);
    return { status: results.length ? 'completed' : 'empty', results, retrievedAt: new Date().toISOString() };
  } catch {
    // A provider failure must not cancel another lookup or leak the URL or credentials.
    return { status: signal.aborted ? 'deadline' : 'failed', results: [] };
  }
}

export async function runSearches(requests, candidates, signal, log) {
  const provider = process.env.SEARCH_PROVIDER?.trim().toLowerCase() === 'brave' ? 'brave' : 'tavily';
  const cache = new Map();
  await Promise.all(requests.map(async ({ args: { question, query } }) => {
    const key = query.toLowerCase();
    if (!cache.has(key)) cache.set(key, search(query, provider, signal));
    const { status, results, retrievedAt } = await cache.get(key);
    const target = candidates[question];
    target.searchResults = results;
    target.searchStatus = status;
    if (retrievedAt) target.searchResultsRetrievedAt = retrievedAt;
    log(`Web search ${JSON.stringify({ question, provider, status, count: results.length })}`);
  }));
}
