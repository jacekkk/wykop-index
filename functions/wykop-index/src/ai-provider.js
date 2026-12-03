const videoPreferredModels = ['gemini-4-hydrogen', 'gemini-3.8-flash'];
const flashFallback = 'gemini-3.6-flash';
const sentimentModels = [...videoPreferredModels, flashFallback];

function geminiKeys(env) {
  return new Set([env.GEMINI_API_KEY?.trim(), env.GEMINI_BACKUP_API_KEY?.trim()].filter(Boolean));
}

function failureReason(error) {
  return Number.isInteger(error?.status) ? `HTTP ${error.status}` : 'request or response validation failed';
}

function credentialRejected(error) {
  return error?.status === 401 || error?.status === 403 ||
    (error?.status === 400 && /API_KEY_(?:INVALID|EXPIRED)|API key (?:not valid|expired)/i.test(error.message));
}

export async function generateSentiment({ generate, env = process.env, log }) {
  const primary = env.GEMINI_API_KEY?.trim();
  const keys = geminiKeys(env);
  if (!keys.size) throw new Error('Gemini sentiment requires an API key.');

  const modelsWith503 = new Set();
  let lastFailure;
  for (const model of sentimentModels) {
    for (const key of keys) {
      const role = key === primary ? 'primary' : 'backup';
      log(`Using Gemini sentiment model ${model} with the ${role} key.`);
      try {
        const sentiment = await generate(model, key);
        return { sentiment, modelsWith503 };
      } catch (error) {
        // The SDK message can contain request details. Only expose the model and HTTP status.
        if (error?.status === 503) modelsWith503.add(model);
        lastFailure = `${model} (${failureReason(error)})`;
        log(`Gemini sentiment attempt failed: ${lastFailure}.`);
        if (credentialRejected(error)) {
          keys.delete(key);
          if (!keys.size) throw new Error(`Gemini sentiment credential rejected by ${lastFailure}.`);
          continue;
        }
        if (error?.status !== 429) break;
      }
    }
  }
  throw new Error(`Gemini sentiment models exhausted. Last attempt: ${lastFailure}.`);
}

export async function generateTomekAnalysis({ generate, modelsWith503, env = process.env, log }) {
  const primary = env.GEMINI_API_KEY?.trim();
  const keys = geminiKeys(env);
  if (!keys.size) throw new Error('Tomek video analysis requires a Gemini API key.');

  const models = videoPreferredModels.filter(model => !modelsWith503.has(model));
  if (models.length < videoPreferredModels.length) models.push(flashFallback);

  let attempts = 0;
  let lastFailure;
  for (const model of models) {
    for (const key of keys) {
      attempts++;
      const role = key === primary ? 'primary' : 'backup';
      log(`Using Tomek video model ${model} with the ${role} key.`);
      try {
        return await generate(model, key);
      } catch (error) {
        lastFailure = `${model} (${failureReason(error)})`;
        log(`Tomek video model attempt failed: ${lastFailure}.`);
        if (credentialRejected(error)) keys.delete(key);
        if (attempts >= 4 || !keys.size) {
          throw new Error(`Tomek video analysis exhausted. Last attempt: ${lastFailure}.`);
        }
      }
    }
  }
  throw new Error(`Tomek video analysis exhausted. Last attempt: ${lastFailure}.`);
}
