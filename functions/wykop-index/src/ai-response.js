import { cleanJsonResponse, validateSchema } from './utils.js';

export function parseSentimentResponse(text) {
  const result = cleanJsonResponse(text);
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new Error('Sentiment response must be an object.');
  }
  const errors = validateSchema(result, {
    sentiment: 'string',
    summary: 'string',
    mostDiscussed: { type: 'array-of-objects', requiredFields: ['asset', 'reasoning', 'url'] },
    topQuotes: { type: 'array-of-objects', requiredFields: ['username', 'sentiment', 'quote', 'url'] },
  });
  if (errors.length) throw new Error(`Invalid sentiment response: ${errors.join(', ')}`);
  return result;
}
