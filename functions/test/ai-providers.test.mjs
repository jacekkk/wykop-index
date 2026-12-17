import assert from 'node:assert/strict';
import test from 'node:test';
import { generateSentiment } from '../wykop-index/src/ai-provider.js';
import { parseSentimentResponse } from '../wykop-index/src/ai-response.js';
import { bindReplies, parseRepliesResponse } from '../wykop-post/src/ai-response.js';
import { applyCurrentQuoteGuard } from '../wykop-post/src/market-tools.js';

const sentiment = {
  sentiment: '35', summary: 'Przewaza ostroznosc.',
  mostDiscussed: [{ asset: 'XTB', reasoning: 'Dyskusja o wynikach.', url: 'https://wykop.pl/wpis/123' }],
  topQuotes: [{ username: 'user', sentiment: 'BEARISH', quote: 'Dokladny cytat.', url: 'https://wykop.pl/wpis/123' }],
};
const replies = [{ questionId: 0, postId: '123', username: 'user', reply: 'Odpowiedz.' }];
test('sentiment validation rejects missing nested fields before database or posting work', () => {
  assert.throws(() => parseSentimentResponse(JSON.stringify({ ...sentiment, topQuotes: [{ username: 'user' }] })), /Invalid sentiment/);
  assert.throws(() => parseSentimentResponse('null'), /must be an object/);
});

test('Gemini replies keep the flat array contract, including no replies', () => {
  assert.deepEqual(parseRepliesResponse(JSON.stringify(replies)), replies);
  assert.deepEqual(parseRepliesResponse('[]'), []);
  assert.throws(() => parseRepliesResponse('{"replies":[]}'), /should be an array/);
  assert.throws(() => parseRepliesResponse('[null]'), /required fields/);
  assert.throws(() => parseRepliesResponse('[{"reply":"missing id"}]'), /required fields/);
});

test('Gemini replies still pass through the current-price guard', () => {
  const reply = { ...replies[0], reply: 'Cena to 999 PLN.' };
  const notification = { questionToAnswer: 'Jaka jest aktualna cena XTB?', marketData: [] };
  const guarded = applyCurrentQuoteGuard(reply, notification);
  assert.match(guarded.reply, /Nie udało mi się zweryfikować/);
  assert.equal(applyCurrentQuoteGuard(reply, { questionToAnswer: 'Co myślisz o wynikach?' }), reply);
});

test('the price guard uses the correct mention when multiple users ask in one thread', () => {
  const common = { post: { id: '123', url: 'https://wykop.pl/wpis/123' }, searchResultsRetrievedAt: '2026-12-03T19:10:00Z' };
  const quote = { price: 100, symbol: 'XTB.WA', observedAt: '2026-12-03T19:09:00Z', currency: 'PLN' };
  const notifications = [
    { ...common, replyToUsername: 'first', questionToAnswer: 'Jaka jest aktualna cena XTB?', marketData: [{ name: 'getMarketData', status: 'verified', source: 'Yahoo Finance', ...quote }] },
    { ...common, replyToUsername: 'second', questionToAnswer: 'Jaka jest aktualna cena Orlenu?', marketData: [] },
    { ...common, replyToUsername: 'third', questionToAnswer: 'Co myślisz o wynikach?' },
  ];
  const result = bindReplies([
    { questionId: 1, postId: '123', username: 'second', reply: 'Cena to 999 PLN.' },
    { questionId: 2, postId: '123', username: 'third', reply: 'Spółka poprawiła marże.' },
    { questionId: 0, postId: '123', username: 'first', reply: 'Cena to 999 PLN.' },
  ], notifications);
  assert.match(result[2].reply, /XTB.WA: 100,00 PLN/);
  assert.match(result[0].reply, /Nie udało mi się zweryfikować/);
  assert.equal(result[1].reply, 'Spółka poprawiła marże.');
});

function runSentiment(env, failures) {
  const calls = [], logs = [];
  const result = generateSentiment({
    env, log: message => logs.push(message),
    generate: async (model, key) => {
      calls.push([model, key]);
      if (failures.length) throw failures.shift();
      return sentiment;
    },
  });
  return { calls, logs, result };
}

const primary = 'private-primary', backup = 'private-backup';
const keys = { GEMINI_API_KEY: primary, GEMINI_BACKUP_API_KEY: backup };
const models = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'];
const apiError = (status, message = 'private upstream error') => Object.assign(new Error(message), { status });

test('a primary 429 can recover on the same model with the backup key', async () => {
  const h = runSentiment(keys, [apiError(429)]);
  assert.equal((await h.result).sentiment, sentiment);
  assert.deepEqual(h.calls, [[models[0], primary], [models[0], backup]]);
});

test('after a backup 429 or 503, the next model starts on the primary key', async () => {
  for (const status of [429, 503]) {
    const h = runSentiment(keys, [429, status, 429, status, 429].map(code => apiError(code)));
    assert.equal((await h.result).sentiment, sentiment);
    assert.deepEqual(h.calls, models.flatMap(model => [[model, primary], [model, backup]]));
  }
});

test('without a distinct backup each model gets one attempt on quota exhaustion', async () => {
  for (const secondKey of [undefined, primary]) {
    const h = runSentiment({ ...keys, GEMINI_BACKUP_API_KEY: secondKey }, models.map(() => apiError(429)));
    await assert.rejects(h.result, /models exhausted/);
    assert.deepEqual(h.calls, models.map(model => [model, primary]));
  }
});

test('a rejected primary key uses the backup on the same model, then retains it', async () => {
  for (const failure of [apiError(401), apiError(403), apiError(400, 'API_KEY_INVALID')]) {
    const h = runSentiment(keys, [failure, apiError(503)]);
    assert.equal((await h.result).sentiment, sentiment);
    assert.deepEqual(h.calls, [[models[0], primary], [models[0], backup], [models[1], backup]]);
    assert.doesNotMatch(h.logs.join(' '), /private/);
  }
});

test('backup alone works and missing or identical credentials do not duplicate attempts', async () => {
  const onlyBackup = runSentiment({ GEMINI_BACKUP_API_KEY: backup }, []);
  assert.equal((await onlyBackup.result).sentiment, sentiment);
  assert.deepEqual(onlyBackup.calls, [[models[0], backup]]);
  const missing = runSentiment({}, []);
  await assert.rejects(missing.result, /requires an API key/);
  assert.deepEqual(missing.calls, []);
  const same = runSentiment({ GEMINI_API_KEY: primary, GEMINI_BACKUP_API_KEY: primary }, [apiError(401)]);
  await assert.rejects(same.result, /credential rejected/);
  assert.equal(same.calls.length, 1);
});

test('exhaustion fails the run with safe diagnostics for Cloudflare retry', async () => {
  const h = runSentiment(keys, models.map(() => apiError(503)));
  await assert.rejects(h.result, /models exhausted.*gemini-3.6-flash.*503/);
  assert.deepEqual(h.calls, models.map(model => [model, primary]));
  assert.doesNotMatch(h.logs.join(' '), /private/);
});

test('if a backup selected after quota is invalid the next model can still use the primary', async () => {
  const h = runSentiment(keys, [apiError(429), apiError(401)]);
  assert.equal((await h.result).sentiment, sentiment);
  assert.deepEqual(h.calls, [[models[0], primary], [models[0], backup], [models[1], primary]]);
});
