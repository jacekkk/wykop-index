const sentimentModels = ['gemini-4-hydrogen', 'gemini-3.8-flash', 'gemini-3.6-flash'];

function credentialRejected(error) {
  return error?.status === 401 || error?.status === 403 ||
    (error?.status === 400 && /API_KEY_(?:INVALID|EXPIRED)|API key (?:not valid|expired)/i.test(error.message));
}

export async function generateSentiment({ generate, env = process.env, log }) {
  const primary = env.GEMINI_API_KEY?.trim();
  const backup = env.GEMINI_BACKUP_API_KEY?.trim();
  const keys = new Set([primary, backup].filter(Boolean));
  let [key] = keys;
  if (!key) throw new Error('Gemini sentiment requires an API key.');

  let lastFailure;
  for (const model of sentimentModels) {
    while (true) {
      const role = key === primary ? 'primary' : 'backup';
      log(`Using Gemini sentiment model ${model} with the ${role} key.`);
      try {
        return await generate(model, key);
      } catch (error) {
        // The SDK message can contain request details. Only expose the model and HTTP status.
        const status = Number.isInteger(error?.status) ? `HTTP ${error.status}` : 'request or response validation failed';
        lastFailure = `${model} (${status})`;
        log(`Gemini sentiment attempt failed: ${lastFailure}.`);
        if (credentialRejected(error)) {
          keys.delete(key);
          [key] = keys;
          if (!key) throw new Error(`Gemini sentiment credential rejected by ${lastFailure}.`);
          continue;
        }
        // A 429 advances the model even when both keys belong to the same project.
        if (error?.status === 429 && keys.has(backup)) key = backup;
        break;
      }
    }
  }
  throw new Error(`Gemini sentiment models exhausted. Last attempt: ${lastFailure}.`);
}
