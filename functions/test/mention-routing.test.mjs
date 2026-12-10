import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const mentionComment = {
  id: 789, content: '@KrachSmieciuchIndex co sadzisz o wynikach?', author: { username: 'user' },
};
const mentionNotification = {
  id: 'notification-1', type: 'new_comment_in_entry', read: 0, created_at: '2026-11-18 13:00:00',
  entry: {
    id: 123, tags: ['gielda'], content: 'Dyskusja o wynikach.',
    author: { username: 'author' }, votes: { up: 2 }, created_at: '2026-11-18 12:30:00',
  },
  comment: { id: mentionComment.id },
};
const threadUrl = 'https://wykop.pl/api/v3/entries-threads/123/comments';

// Run the real entrypoint with isolated SDK stubs and an allowlisted fetch mock.
// Every request, including Wykop writes, stays inside this test process.
async function runMentions(t, {
  comments = [], failures = [], idle = false, noBackupKey = false,
  earningsRun, useModelOverrides = false, searchFails = false, elapsedOnFailure = 0,
  notifications = [mentionNotification], replies = [], commentPostStatus = 201,
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wykop-mention-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['main.js', 'ai-response.js', 'utils.js', 'earnings.js', 'earnings-publishing.js', 'earnings-backfill.js', 'sec-filings.js', 'sec-results.js']) {
    await copyFile(new URL(`../wykop-post/src/${file}`, import.meta.url), join(dir, file));
  }
  await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  for (const [name, source] of Object.entries({
    'node-appwrite': `
      export class Client {
        setEndpoint() { return this; }
        setProject() { return this; }
        setKey() { return this; }
      }
      export class TablesDB {
        async listRows({ tableId }) {
          const { earningsRun: run, advanceClock } = globalThis[Symbol.for('wykop.mention-test')];
          if (tableId === 'sentiment' && run?.elapsedBeforeEarnings) advanceClock(run.elapsedBeforeEarnings);
          return { rows: tableId === 'earnings' ? [run?.doc, run?.previousDoc].filter(Boolean) : [] };
        }
        async createRow({ tableId, rowId, data }) {
          const { earningsRun: run, replyRows } = globalThis[Symbol.for('wykop.mention-test')];
          if (tableId === 'replies') {
            replyRows.push(data);
            return { $id: rowId };
          }
          run.doc = { $id: rowId, ...data };
          return run.doc;
        }
        async getRow({ rowId }) {
          const run = globalThis[Symbol.for('wykop.mention-test')].earningsRun;
          return [run.doc, run.previousDoc].find(row => row?.$id === rowId);
        }
        async createTransaction({ ttl }) {
          if (ttl < 60 || ttl > 3600) throw new Error('Invalid Appwrite transaction TTL');
          return { $id: 'test-transaction' };
        }
        async updateRow({ rowId, data, transactionId }) {
          assertTransaction(transactionId);
          const run = globalThis[Symbol.for('wykop.mention-test')].earningsRun;
          run.staged = { rowId, data };
        }
        async updateTransaction({ commit }) {
          const run = globalThis[Symbol.for('wykop.mention-test')].earningsRun;
          if (commit) {
            const { rowId, data } = run.staged;
            if (data.posted && run.failAck) {
              run.failAck = false;
              throw new Error('Appwrite acknowledgement unavailable');
            }
            Object.assign(await this.getRow({ rowId }), data);
          }
          delete run.staged;
          return { status: commit ? 'committed' : 'rolled_back' };
        }
      }
      function assertTransaction(transactionId) {
        if (transactionId !== 'test-transaction') throw new Error('Missing mock transaction');
      }
      export const ID = { unique: () => 'test-reply-row' };
      export const Query = { orderDesc() {}, limit() {}, greaterThanEqual() {} };
    `,
    '@google/genai': `
      export class GoogleGenAI {
        constructor({ apiKey }) {
          this.models = { generateContent: request =>
            globalThis[Symbol.for('wykop.mention-test')].generate(apiKey, request) };
        }
      }
    `,
  })) {
    const packageDir = join(dir, 'node_modules', name);
    await mkdir(packageDir, { recursive: true });
    await writeFile(join(packageDir, 'package.json'), '{"type":"module","exports":"./index.js"}');
    await writeFile(join(packageDir, 'index.js'), source);
  }

  const fakeEnv = {
    APPWRITE_API_KEY: 'test-appwrite', WYKOP_REFRESH_TOKEN: 'test-wykop',
    AI_PROVIDER: 'openrouter', OPENROUTER_API_KEY: 'test-openrouter', OPENROUTER_MODEL: 'other/model:free',
    GEMINI_API_KEY: 'test-primary', GEMINI_BACKUP_API_KEY: noBackupKey ? '' : 'test-backup',
    GEMINI_MODEL: useModelOverrides ? 'test-primary-model' : '',
    GEMINI_FALLBACK_MODEL: useModelOverrides ? 'test-fallback-model' : '',
    SEARCH_PROVIDER: 'tavily', TAVILY_API_KEY: 'test-search',
  };
  const previousEnv = Object.fromEntries(Object.keys(fakeEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, fakeEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  // Avoid time-dependent earnings paths and keep notification freshness deterministic.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.parse(earningsRun?.now ?? '2026-11-18T12:00:00Z') });
  const requests = [], generations = [], logs = [], errors = [], replyRows = [];
  const delays = [];
  t.mock.method(globalThis, 'setTimeout', (callback, delay) => {
    delays.push(delay);
    queueMicrotask(callback);
    return 0;
  });
  const stateKey = Symbol.for('wykop.mention-test');
  globalThis[stateKey] = {
    earningsRun,
    replyRows,
    advanceClock: milliseconds => t.mock.timers.setTime(Date.now() + milliseconds),
    generate(apiKey, request) {
      generations.push({ apiKey, ...request });
      const failure = failures[generations.length - 1];
      if (failure) {
        t.mock.timers.setTime(Date.now() + elapsedOnFailure);
        throw failure;
      }
      return { text: JSON.stringify(replies) };
    },
  };
  t.after(() => { delete globalThis[stateKey]; });

  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    requests.push({ url, ...options });
    if (earningsRun) {
      if (url.startsWith('https://api.nasdaq.com/api/calendar/earnings')) {
        return Response.json({ data: { rows: [
          { symbol: 'DELL', name: 'Dell Technologies', time: 'time-after-hours', marketCap: 100_000_000_000 },
        ] } });
      }
      if (url === 'https://www.sec.gov/files/company_tickers.json') return Response.json({ 0: { ticker: 'OTHER', cik_str: 123 } });
      if (new URL(url).hostname === 'finnhub.io') {
        return Response.json({ earningsCalendar: earningsRun.finnhub ?? [] });
      }
      if (url === 'https://fc.yahoo.com' || url === 'https://query2.finance.yahoo.com/v1/test/getcrumb') {
        return new Response(null, { status: 503 });
      }
      if (url === 'https://wykop.pl/api/v3/entries/survey') return Response.json({ data: { survey_id: 'survey' } });
      if (url === 'https://wykop.pl/api/v3/profile/users/KrachSmieciuchIndex/entries/added?page=1&limit=50') {
        return Response.json({ data: earningsRun.profileEntries ?? [] });
      }
      if (url === 'https://wykop.pl/api/v3/entries') {
        if (earningsRun.postStatus) return new Response(null, { status: earningsRun.postStatus });
        return Response.json({ data: { id: 1234 } });
      }
    }
    if (url === 'https://wykop.pl/api/v3/refresh-token') return Response.json({ data: { token: 'test-token' } });
    if (url === 'https://wykop.pl/api/v3/notifications/entries?page=1') return Response.json({ data: idle ? [] : notifications });
    if (url === 'https://wykop.pl/api/v3/notifications/entries?page=2') return Response.json({ data: [] });
    if (url === `${threadUrl}?limit=25&expanded=true`) return Response.json({ data: { items: comments } });
    if (url === `${threadUrl}/${mentionComment.id}?comments_limit=0`) return Response.json({ data: mentionComment });
    if (options.method === 'POST' && url.startsWith(threadUrl)) {
      return Response.json({ data: { id: 900 } }, { status: commentPostStatus });
    }
    if (url === 'https://api.tavily.com/search') {
      if (searchFails) return new Response(null, { status: 503 });
      return Response.json({ results: [{ title: 'Wyniki', url: 'https://example.com/results', content: 'Dane z raportu.' }] });
    }
    if (url === 'https://example.com/chart.png') return new Response('test image bytes', { headers: { 'Content-Type': 'image/png' } });
    if (options.method === 'PUT' && url.startsWith('https://wykop.pl/api/v3/notifications/entries/')) return Response.json({});
    assert.fail(`Unexpected request: ${options.method || 'GET'} ${url}`);
  });
  const { default: main } = await import(pathToFileURL(join(dir, 'main.js')).href);
  const result = await main({
    req: {},
    res: { empty: () => ({ status: 204 }), json: (body, status) => ({ body, status }) },
    log: message => logs.push(message), error: message => errors.push(message),
  });
  if (result.status === 204 && commentPostStatus === 201 && !earningsRun?.expectError) assert.deepEqual(errors, []);
  assert.ok(requests.every(request => !request.url.startsWith('https://openrouter.ai/')));
  const wykopPosts = requests.filter(({ url, method }) => url.startsWith('https://wykop.pl/api/v3/entries') && method === 'POST');
  return { generations, requests, delays, logs, result, errors, replyRows, wykopPosts };
}

test('text-only mentions use Gemini even with OpenRouter explicitly configured', async t => {
  const { generations, result } = await runMentions(t);
  assert.equal(result.status, 204);
  assert.equal(generations.length, 1);
  assert.equal(generations[0].apiKey, 'test-primary');
  assert.equal(generations[0].model, 'gemini-3.5-flash-lite');
  assert.deepEqual(generations[0].config.tools, [{ urlContext: {} }]);
  const prompt = generations[0].contents.at(-1).text;
  assert.match(prompt, /Dane z raportu/);
  assert.match(prompt, /questionToAnswer/);
});

test('Gemini receives images and YouTube embeds from other comments in the same thread', async t => {
  const { generations, requests, result } = await runMentions(t, { failures: [apiError(503)], comments: [{
    id: 455, author: { username: 'another-user' }, content: 'Dyskusja.',
    comments: { items: [mentionComment, {
      id: 456, author: { username: 'another-user' }, content: 'Zalaczniki do dyskusji.',
      media: { photos: [{ url: 'https://example.com/chart.png' }], embed: { url: 'https://www.youtube.com/watch?v=test-video' } },
    }] },
  }] });
  assert.equal(result.status, 204);
  assert.deepEqual(generations.map(({ model }) => model), ['gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
  assert.equal(requests.filter(({ url }) => url === 'https://example.com/chart.png').length, 1);
  assert.deepEqual(generations[1].contents, generations[0].contents);
  assert.deepEqual(generations[0].contents[0], {
    inlineData: { mimeType: 'image/png', data: Buffer.from('test image bytes').toString('base64') },
  });
  assert.deepEqual(generations[0].contents[1], { fileData: { fileUri: 'https://www.youtube.com/watch?v=test-video' } });
});

test('comment mentions by the same user reply to their exact comments in the thread', async t => {
  const secondComment = { ...mentionComment, id: 790, content: 'A co z marżami?' };
  const parentComment = { id: 700, content: 'Kontekst wątku.', comments: { items: [secondComment] } };
  const { requests, replyRows, result, wykopPosts } = await runMentions(t, {
    comments: [parentComment],
    notifications: [mentionNotification, {
      ...mentionNotification, id: 'notification-2', comment: { id: 790 }, parent_comment: { id: 700 },
    }],
    replies: [
      { notificationId: 'notification-2', post: 'Marże?', reply: 'Marże wzrosły.', postId: '999', username: 'wrong-user' },
      { notificationId: 'notification-1', post: 'Wyniki?', reply: 'Wyniki były dobre.' },
    ],
  });
  assert.equal(result.status, 204);
  assert.deepEqual(wykopPosts.map(({ url, body }) => [url, JSON.parse(body).data.content]), [
    [`${threadUrl}/790/comments`, '@user Marże wzrosły.'],
    [`${threadUrl}/789/comments`, '@user Wyniki były dobre.'],
  ]);
  assert.ok(requests.some(({ url }) => url === `${threadUrl}/789?comments_limit=0`));
  assert.deepEqual(replyRows.map(row => row.postUrl), [
    'https://wykop.pl/wpis/123/komentarz/790', 'https://wykop.pl/wpis/123/komentarz/789',
  ]);
});

test('a mention in the entry itself receives a top-level comment', async t => {
  const { replyRows, wykopPosts } = await runMentions(t, {
    notifications: [{ ...mentionNotification, type: 'new_entry', comment: undefined }],
    replies: [{ notificationId: 'notification-1', post: 'Wyniki?', reply: 'Wyniki były dobre.' }],
  });
  assert.deepEqual(wykopPosts.map(({ url }) => url), [threadUrl]);
  assert.equal(replyRows[0].postUrl, 'https://wykop.pl/wpis/123');
});

test('an unknown model notification ID is rejected before publishing or acknowledging it', async t => {
  const { requests, replyRows, result, wykopPosts } = await runMentions(t, {
    replies: [{ notificationId: 'unknown-id', post: 'Wyniki?', reply: 'Wyniki były dobre.' }],
  });
  assert.equal(result.status, 500);
  assert.equal(replyRows.length, 0);
  assert.deepEqual(wykopPosts, []);
  assert.ok(!requests.some(({ method }) => method === 'PUT'));
});

test('a rejected threaded reply does not fall back to a top-level comment', async t => {
  const { replyRows, errors, wykopPosts } = await runMentions(t, {
    commentPostStatus: 404,
    replies: [{ notificationId: 'notification-1', post: 'Wyniki?', reply: 'Wyniki były dobre.' }],
  });
  assert.deepEqual(wykopPosts.map(({ url }) => url), [`${threadUrl}/789/comments`]);
  assert.equal(replyRows.length, 0);
  assert.match(errors[0], /Failed to post to Wykop: 404/);
});

test('a comment notification with no comment ID is skipped without being acknowledged', async t => {
  const { generations, requests, wykopPosts } = await runMentions(t, {
    notifications: [{ ...mentionNotification, comment: undefined }],
  });
  assert.deepEqual(generations, []);
  assert.deepEqual(wykopPosts, []);
  assert.ok(!requests.some(({ method }) => method === 'PUT'));
});

const apiError = status => Object.assign(new Error('Provider failure'), { status });

test('mention quota errors try the backup key on each configured model', async t => {
  const { generations, delays, result } = await runMentions(t, {
    useModelOverrides: true, failures: [apiError(429), apiError(503), apiError(429)],
  });
  assert.equal(result.status, 204);
  assert.deepEqual(generations.map(({ apiKey, model }) => [apiKey, model]), [
    ['test-primary', 'test-primary-model'], ['test-backup', 'test-primary-model'],
    ['test-primary', 'test-fallback-model'], ['test-backup', 'test-fallback-model'],
  ]);
  assert.deepEqual(delays, []);
  assert.ok(generations.every(({ config }) => config.httpOptions.timeout === 45_000));
});

test('a missing backup advances to the next model on quota error', async t => {
  const { generations, result } = await runMentions(t, { noBackupKey: true, failures: [apiError(429)] });
  assert.equal(result.status, 204);
  assert.deepEqual(generations.map(({ apiKey, model }) => [apiKey, model]), [
    ['test-primary', 'gemini-3.5-flash-lite'], ['test-primary', 'gemini-3.1-flash-lite'],
  ]);
});

test('when the mention time budget expires the next poll can still see the notification', async t => {
  const { generations, requests, result } = await runMentions(t, {
    failures: [apiError(503)], elapsedOnFailure: 240_000,
  });
  assert.equal(result.status, 500);
  assert.equal(generations.length, 1);
  assert.ok(requests.every(request => request.method !== 'PUT'));
});

test('external search failure leaves the model with an explicit empty search result list', async t => {
  const { generations, result } = await runMentions(t, { searchFails: true });
  assert.equal(result.status, 204);
  const prompt = generations[0].contents.at(-1).text;
  assert.match(prompt, /"searchResults":\[\]/);
});

test('an idle poll makes no Gemini or OpenRouter generation request', async t => {
  const { generations } = await runMentions(t, { idle: true });
  assert.equal(generations.length, 0);
});

test('after the deadline a fully pending preview still produces one results post for its ET date', async t => {
  const doc = { $id: 'legacy-row', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', epsActual: null },
    { symbol: 'ADSK', date: '2026-11-24', epsActual: null },
  ]) };
  const { requests } = await runMentions(t, { idle: true, earningsRun: { now: '2026-11-25T01:05:00Z', doc } });
  const posts = requests.filter(r => r.url === 'https://wykop.pl/api/v3/entries');
  assert.equal(posts.length, 1);
  const content = JSON.parse(posts[0].body).data.content;
  assert.match(content, /24\.11\.2026/);
  assert.doesNotMatch(content, /Dostępne dane EPS|EPS na podstawie danych GAAP/);
  assert.match(content, /DELL[\s\S]+Oczekujemy[\s\S]+ADSK[\s\S]+Oczekujemy/);
  assert.equal(doc.posted, true);
  assert.deepEqual(JSON.parse(doc.earnings).map(row => row.symbol), ['DELL', 'ADSK']);
});

test('the morning preview keeps the original wording and ticker layout', async t => {
  const earningsRun = { now: '2026-11-24T09:05:00Z' };
  const { requests } = await runMentions(t, { idle: true, earningsRun });
  const posts = requests.filter(r => r.url === 'https://wykop.pl/api/v3/entries');
  assert.equal(posts.length, 1);
  const content = JSON.parse(posts[0].body).data.content;
  assert.ok(content.includes('[DELL](https://finance.yahoo.com/quote/DELL) (Dell Technologies) — 🌙'));
  assert.match(content, /Wyniki pojawią się na tagu po zamknięciu sesji\./);
  assert.doesNotMatch(content, /20:00/);
  assert.deepEqual(JSON.parse(earningsRun.doc.earnings).map(row => row.symbol), ['DELL']);
});

test('a rejected morning post leaves the saved roster available for the next run', async t => {
  const run = { now: '2026-11-24T09:05:00Z', postStatus: 429, expectError: true };
  await runMentions(t, { idle: true, earningsRun: run });
  const [entry] = JSON.parse(run.doc.earnings);
  assert.equal(entry.symbol, 'DELL');
  assert.equal(entry.publication.preview, null);
});

test('a saved morning roster retries publication and records the Wykop entry ID', async t => {
  const doc = { $id: '2026-11-24', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', publication: { preview: null } },
  ]) };
  const { requests } = await runMentions(t, { idle: true, earningsRun: { now: '2026-11-24T09:10:00Z', doc } });
  assert.equal(requests.filter(r => r.url === 'https://wykop.pl/api/v3/entries').length, 1);
  assert.equal(JSON.parse(doc.earnings)[0].publication.preview.entryId, '1234');
  assert.ok(requests.every(r => new URL(r.url).hostname !== 'api.nasdaq.com'));
});

test('a failed evening acknowledgement leaves a durable publish claim', async t => {
  const doc = { $id: '2026-11-24', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', epsActual: 8.82 },
  ]) };
  const run = { now: '2026-11-25T01:05:00Z', doc, failAck: true, expectError: true };
  const { requests } = await runMentions(t, { idle: true, earningsRun: run });
  assert.equal(requests.filter(r => r.url === 'https://wykop.pl/api/v3/entries').length, 1);
  assert.equal(doc.posted, false);
  assert.ok(JSON.parse(doc.earnings)[0].publication.results.requestId);
});

test('the profile reconciles an unacknowledged results post without submitting again', async t => {
  const doc = { $id: '2026-11-24', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', publication: { results: { requestId: 'pending' } } },
  ]) };
  const profileEntries = [{ id: 1234, content: '**Wyniki kwartalne - 24.11.2026**\n...second line' }];
  const { requests } = await runMentions(t, {
    idle: true, earningsRun: { now: '2026-11-25T01:10:00Z', doc, profileEntries },
  });
  assert.equal(requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.startsWith('/api/v3/entries')).length, 0);
  assert.equal(doc.posted, true);
  assert.equal(JSON.parse(doc.earnings)[0].publication.results.entryId, '1234');
});

test('an ambiguous results post stays pending when the profile has no matching entry', async t => {
  const doc = { $id: '2026-11-24', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', publication: { results: { requestId: 'pending' } } },
  ]) };
  const { requests } = await runMentions(t, { idle: true, earningsRun: { now: '2026-11-25T01:15:00Z', doc } });
  assert.equal(requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.startsWith('/api/v3/entries')).length, 0);
  assert.equal(doc.posted, false);
  assert.equal(JSON.parse(doc.earnings)[0].publication.results.requestId, 'pending');
});

test('the next morning backfills missing results in Appwrite with no Wykop post', async t => {
  const doc = { $id: '2026-11-25', posted: false, earnings: JSON.stringify([
    { symbol: 'MSFT', date: '2026-11-25', publication: { preview: { entryId: '5678' } } },
  ]) };
  const previousDoc = { $id: '2026-11-24', posted: true, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', epsActual: 8.82, changePct: 2,
      publication: { results: { entryId: '1234' } } },
    { symbol: 'ADSK', date: '2026-11-24', epsActual: 2.68, revenueActual: 2_160_000_000 },
  ]) };
  const finnhub = [{ symbol: 'DELL', date: '2026-11-24', epsActual: 9.45, revenueActual: 54_937_000_000 }];
  const { requests } = await runMentions(t, {
    idle: true, earningsRun: { now: '2026-11-25T09:00:00Z', doc, previousDoc, finnhub },
  });
  assert.equal(requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.startsWith('/api/v3/entries')).length, 0);
  const [entry, complete] = JSON.parse(previousDoc.earnings);
  assert.equal(entry.epsActual, 8.82);
  assert.equal(entry.revenueActual, 54_937_000_000);
  assert.equal(entry.changePct, 2);
  assert.equal(entry.publication.results.entryId, '1234');
  assert.ok(entry.publication.lastBackfillAt);
  assert.equal(complete.epsActual, 2.68);
  assert.equal(requests.filter(r => new URL(r.url).hostname === 'finnhub.io').length, 1);
});

test('backfill defers when the five-minute function has little time left', async t => {
  const previousDoc = { $id: '2026-11-24', posted: true, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24' },
  ]) };
  const { requests } = await runMentions(t, {
    idle: true, earningsRun: { now: '2026-11-25T08:00:00Z', previousDoc, elapsedBeforeEarnings: 256_000 },
  });
  assert.ok(requests.every(r => new URL(r.url).hostname === 'wykop.pl'));
  assert.equal(JSON.parse(previousDoc.earnings)[0].epsActual, undefined);
});

test('the next morning can acknowledge a previous-day Wykop post without publishing it again', async t => {
  const doc = { $id: '2026-11-25', posted: false, earnings: JSON.stringify([
    { symbol: 'MSFT', date: '2026-11-25', publication: { preview: { entryId: '5678' } } },
  ]) };
  const previousDoc = { $id: '2026-11-24', posted: false, earnings: JSON.stringify([
    { symbol: 'DELL', date: '2026-11-24', publication: { results: { requestId: 'pending' } } },
  ]) };
  const { requests } = await runMentions(t, { idle: true, earningsRun: {
    now: '2026-11-25T09:00:00Z', doc, previousDoc,
    profileEntries: [{ id: 1234, content: '<p><strong>Wyniki kwartalne - 24.11.2026</strong>' }],
  } });
  assert.equal(requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.startsWith('/api/v3/entries')).length, 0);
  assert.equal(previousDoc.posted, true);
  assert.deepEqual(JSON.parse(previousDoc.earnings)[0].publication.results, { entryId: '1234' });
});

test('late data lookups rotate past unresolved companies while keeping the original roster order', async t => {
  const doc = { $id: '2026-11-25', posted: false, earnings: JSON.stringify([
    { symbol: 'MSFT', date: '2026-11-25', publication: { preview: { entryId: '5678' } } },
  ]) };
  const rows = Array.from({ length: 10 }, (_, i) => ({ symbol: `T${i}`, date: '2026-11-24' }));
  rows[0].publication = { backfillCursor: 8, results: { entryId: '1234' } };
  rows[9].epsActual = 1;
  rows[9].revenueActual = 1_000_000_000;
  const previousDoc = { $id: '2026-11-24', posted: true, earnings: JSON.stringify(rows) };
  const { requests } = await runMentions(t, { idle: true, earningsRun: {
    now: '2026-11-25T09:30:00Z', doc, previousDoc,
    finnhub: [{ symbol: 'T8', date: '2026-11-24', epsActual: 2.5, revenueActual: 8_000_000_000 }],
  } });
  const lookups = requests.map(r => new URL(r.url)).filter(url => url.hostname === 'finnhub.io');
  assert.deepEqual(lookups.map(url => url.searchParams.get('symbol')), ['T8', 'T0']);
  const saved = JSON.parse(previousDoc.earnings);
  assert.deepEqual(saved.map(row => row.symbol), rows.map(row => row.symbol));
  assert.equal(saved[8].epsActual, 2.5);
  assert.equal(saved[0].publication.backfillCursor, 1);
  assert.deepEqual(saved[9], rows[9]);
  assert.equal(requests.filter(r => r.method === 'POST' && new URL(r.url).pathname.startsWith('/api/v3/entries')).length, 0);
});
