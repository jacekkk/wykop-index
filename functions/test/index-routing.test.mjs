import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const sentiment = { sentiment: '50', summary: 'Analiza nastrojów.', mostDiscussed: [], topQuotes: [] };
const videoAnalysis = 'Analiza filmu Tomka.';
const videoUrl = 'https://www.youtube.com/watch?v=test-video';
const bullishGif = 'https://example.com/bullish.gif';
const bearishGif = 'https://example.com/bearish.gif';
const indicatorUrl = 'https://example.com/bucket/files/test-image/view?project=wykopindex';
const stateKey = Symbol.for('wykop.index-routing-test');

// Exercise the real entrypoint. All inference, Wykop writes, storage, and SDK
// calls stay inside isolated stubs and an allowlisted fetch mock.
async function runIndex(t, {
  sentimentFailures = [], videoFailures = [], backupKey = 'test-backup', score = '50',
  bullishGifUrl = '', bearishGifUrl = '', gifUploadStatus = 200, gifMimeType = 'image/gif',
} = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'wykop-index-routing-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['main.js', 'ai-provider.js', 'ai-response.js', 'utils.js']) {
    await copyFile(new URL(`../wykop-index/src/${file}`, import.meta.url), join(dir, file));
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
        async listRows() { return { rows: [] }; }
        async createRow(row) {
          globalThis[Symbol.for('wykop.index-routing-test')].saved.push(row.data);
          return { $id: 'test-row' };
        }
      }
      export class Storage {
        async getFileDownload() { return Buffer.from('test image'); }
        async createFile() { return { $id: 'test-image' }; }
      }
      export const Query = { greaterThan() {}, orderAsc() {}, limit() {} };
      export const ID = { unique: () => 'test-id' };
    `,
    '@google/genai': `
      export class GoogleGenAI {
        constructor({ apiKey }) {
          this.models = { generateContent: request =>
            globalThis[Symbol.for('wykop.index-routing-test')].generate(apiKey, request) };
        }
      }
    `,
    '@napi-rs/canvas': `
      export const loadImage = async () => ({ width: 1433, height: 933 });
      export const createCanvas = (width, height) => ({
        width, height, getContext: () => new Proxy({}, { get: () => () => {} }),
        toBuffer: () => Buffer.from('generated test image'),
      });
    `,
  })) {
    const packageDir = join(dir, 'node_modules', name);
    await mkdir(packageDir, { recursive: true });
    const exports = name === 'node-appwrite' ? { '.': './index.js', './file': './file.js' } : './index.js';
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({ type: 'module', exports }));
    await writeFile(join(packageDir, 'index.js'), source);
    if (name === 'node-appwrite') {
      await writeFile(join(packageDir, 'file.js'), 'export const InputFile = { fromBuffer: () => ({}) };');
    }
  }

  const fakeEnv = {
    APPWRITE_API_KEY: 'test-appwrite', WYKOP_API_KEY: 'test-wykop-key',
    WYKOP_API_SECRET: 'test-wykop-secret', WYKOP_REFRESH_TOKEN: 'test-refresh',
    AI_PROVIDER: 'gemini', OPENROUTER_API_KEY: 'test-router', OPENROUTER_MODEL: 'test/sentiment:free',
    GEMINI_API_KEY: 'test-gemini', GEMINI_BACKUP_API_KEY: backupKey, GEMINI_MODEL: 'test-primary-model', GEMINI_FALLBACK_MODEL: 'test-fallback-model',
    BUCKET_URL: 'https://example.com/bucket', BULLISH_VIDEO_URLS: bullishGifUrl, BEARISH_VIDEO_URLS: bearishGifUrl,
  };
  const previousEnv = Object.fromEntries(Object.keys(fakeEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, fakeEnv);
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-20T20:00:00Z') });
  const requests = [], sentimentGenerations = [], videoGenerations = [], saved = [], errors = [];
  globalThis[stateKey] = {
    saved,
    generate(apiKey, request) {
      const isVideo = Array.isArray(request.contents);
      const generations = isVideo ? videoGenerations : sentimentGenerations;
      generations.push({ apiKey, ...request });
      const failure = (isVideo ? videoFailures : sentimentFailures)[generations.length - 1];
      if (failure) throw failure;
      return { text: isVideo ? videoAnalysis : JSON.stringify({ ...sentiment, sentiment: score }) };
    },
  };
  t.after(() => { delete globalThis[stateKey]; });
  t.mock.method(globalThis, 'fetch', async (url, options = {}) => {
    requests.push({ url, ...options });
    if (url === 'https://www.youtube.com/feeds/videos.xml?channel_id=UCJttpsWBTN8vxv_YNUtHHWw') {
      return new Response('<feed><entry><yt:videoId>test-video</yt:videoId><title>Tomek</title><published>2026-11-20T12:00:00Z</published></entry></feed>');
    }
    if (['https://wykop.pl/api/v3/auth', 'https://wykop.pl/api/v3/refresh-token'].includes(url)) return Response.json({ data: { token: 'test-token' } });
    if (url === 'https://wykop.pl/api/v3/tags/gielda') return Response.json({ data: { followers: 100 } });
    if (url.startsWith('https://wykop.pl/api/v3/tags/gielda/stream?')) return Response.json({ data: [] });
    if (url === 'https://wykop.pl/api/v3/media/photos?type=comments') {
      const photoUrl = JSON.parse(options.body).data.url;
      if (photoUrl === indicatorUrl) return Response.json({ data: { key: 'test-photo', mime_type: 'image/png' } });
      assert.ok([bullishGifUrl, bearishGifUrl].includes(photoUrl));
      return Response.json({ data: { key: 'test-gif', mime_type: gifMimeType } }, { status: gifUploadStatus });
    }
    if (url === 'https://wykop.pl/api/v3/entries-threads') return Response.json({ data: { id: 999 } });
    if (url === 'https://wykop.pl/api/v3/entries/999/comments') return Response.json({ data: { id: 1000 } });
    assert.fail(`Unexpected request: ${options.method || 'GET'} ${url}`);
  });
  const { default: main } = await import(pathToFileURL(join(dir, 'main.js')).href);
  const result = await main({
    req: {}, res: { empty: () => ({ status: 204 }), json: (body, status) => ({ body, status }) },
    log() {}, error: message => errors.push(message),
  });
  assert.deepEqual(result, { status: 204 });
  assert.equal(saved.length, 1);
  const routerRequests = requests.filter(({ url }) => url === 'https://openrouter.ai/api/v1/chat/completions');
  assert.equal(routerRequests.length, 0);
  const posts = requests.filter(({ url, method }) => url === 'https://wykop.pl/api/v3/entries-threads' && method === 'POST');
  assert.equal(posts.length, 1, 'provider routing must not duplicate the index post');
  const photoUrls = requests.filter(({ url }) => url === 'https://wykop.pl/api/v3/media/photos?type=comments')
    .map(({ body }) => JSON.parse(body).data.url);
  return { sentimentGenerations, videoGenerations, saved: saved[0], errors, photoUrls, post: JSON.parse(posts[0].body).data };
}

test('index uses Hydrogen sentiment with URL context and also sends Tomek video to Hydrogen', async t => {
  const result = await runIndex(t);
  assert.deepEqual(result.errors, []);
  assert.equal(result.saved.summary, sentiment.summary);
  assert.equal(result.sentimentGenerations.length, 1);
  assert.equal(result.videoGenerations.length, 1);
  const [analysis] = result.sentimentGenerations;
  assert.equal(analysis.model, 'gemini-4-hydrogen');
  assert.equal(analysis.apiKey, 'test-gemini');
  assert.equal(analysis.config.httpOptions.timeout, 90_000);
  assert.deepEqual(analysis.config.tools, [{ urlContext: {} }]);
  const video = result.videoGenerations[0];
  assert.equal(video.apiKey, 'test-gemini');
  assert.equal(video.model, 'gemini-4-hydrogen');
  assert.equal(video.config.httpOptions.timeout, 60_000);
  assert.deepEqual(video.contents[0], { fileData: { fileUri: videoUrl } });
  assert.equal(JSON.parse(result.saved.tomekAnalysis).analysis, videoAnalysis);
  assert.match(result.post.content, /Analiza filmu Tomka/);
});

for (const [score, gif] of [['39', bearishGif], ['61', bullishGif]]) {
  test(`index attaches the indicator and the correct GIF for score ${score}`, async t => {
    const { photoUrls, post, errors } = await runIndex(t, { score, bullishGifUrl: bullishGif, bearishGifUrl: bearishGif });
    assert.deepEqual(errors, []);
    assert.deepEqual(photoUrls, [indicatorUrl, gif]);
    assert.deepEqual(post.photos, ['test-photo', 'test-gif']);
    assert.ok(!('embed' in post));
    assert.ok(!('photo' in post));
  });
}

test('neutral sentiment keeps the indicator as the only photo', async t => {
  const { photoUrls, post, errors } = await runIndex(t, { bullishGifUrl: bullishGif, bearishGifUrl: bearishGif });
  assert.deepEqual(errors, []);
  assert.deepEqual(photoUrls, [indicatorUrl]);
  assert.deepEqual(post.photos, ['test-photo']);
});

for (const [options, error] of [[{ gifUploadStatus: 413 }, /HTTP 413/], [{ gifMimeType: 'image/jpeg' }, /Expected image\/gif/]]) {
  test(`the daily post keeps the indicator when the GIF is unusable (${Object.values(options)[0]})`, async t => {
    const { post, errors, saved } = await runIndex(t, { score: '61', bullishGifUrl: bullishGif, ...options });
    assert.match(errors[0], error);
    assert.deepEqual(post.photos, ['test-photo']);
    assert.equal(saved.entryId, '999');
  });
}

const hydrogen = 'gemini-4-hydrogen';
const flash38 = 'gemini-3.8-flash';
const flash36 = 'gemini-3.6-flash';
const primaryKey = 'test-gemini';
const backupKey = 'test-backup';
const calls = generations => generations.map(({ model, apiKey }) => [model, apiKey]);
const apiError = status => Object.assign(new Error('Provider error'), { status });

test('Tomek uses 3.6 Flash when sentiment received a 503 from both preferred models', async t => {
  const result = await runIndex(t, { sentimentFailures: [apiError(503), apiError(503)] });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(calls(result.sentimentGenerations), [[hydrogen, primaryKey], [flash38, primaryKey], [flash36, primaryKey]]);
  assert.deepEqual(result.sentimentGenerations.map(call => call.config.httpOptions.timeout), [90_000, 60_000, 60_000]);
  assert.deepEqual(calls(result.videoGenerations), [[flash36, primaryKey]]);
});

test('a sentiment 503 on the Hydrogen backup key skips Hydrogen for Tomek', async t => {
  const result = await runIndex(t, {
    sentimentFailures: [apiError(429), apiError(503)],
    videoFailures: [apiError(429), apiError(503), apiError(429)],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.sentimentGenerations.map(call => call.config.httpOptions.timeout), [90_000, 90_000, 60_000]);
  assert.deepEqual(calls(result.videoGenerations), [
    [flash38, primaryKey], [flash38, backupKey], [flash36, primaryKey], [flash36, backupKey],
  ]);
});

test('a Hydrogen quota error leaves Hydrogen eligible when only 3.8 Flash returns 503', async t => {
  const result = await runIndex(t, {
    sentimentFailures: [apiError(429), apiError(429), apiError(503)],
    videoFailures: [apiError(429), apiError(503)],
  });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(calls(result.videoGenerations), [[hydrogen, primaryKey], [hydrogen, backupKey], [flash36, primaryKey]]);
});

test('Tomek uses each eligible model once when the key values match', async t => {
  const result = await runIndex(t, { backupKey: primaryKey, videoFailures: [apiError(429)] });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(calls(result.videoGenerations), [[hydrogen, primaryKey], [flash38, primaryKey]]);
});

test('exhausting four Tomek attempts still publishes the daily index', async t => {
  const result = await runIndex(t, { videoFailures: Array.from({ length: 4 }, () => apiError(503)) });
  assert.equal(result.saved.summary, sentiment.summary);
  assert.equal(result.saved.tomekAnalysis, null);
  assert.equal(result.sentimentGenerations.length, 1);
  assert.deepEqual(calls(result.videoGenerations), [
    [hydrogen, primaryKey], [hydrogen, backupKey], [flash38, primaryKey], [flash38, backupKey],
  ]);
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0], /Failed to fetch\/analyze Tomek video/);
  assert.doesNotMatch(result.post.content, /Tomkowe Kreski/);
});
