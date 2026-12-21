import { hasUnsupportedMarketFigures } from './market-tools.js';
import { cleanJsonResponse } from './utils.js';

const fields = ['questionId', 'postId', 'username', 'reply'];

export function parseRepliesResponse(text) {
  const replies = cleanJsonResponse(text);
  if (!Array.isArray(replies)) throw new Error('Mentions response should be an array.');
  for (const [index, reply] of replies.entries()) {
    if (!reply || typeof reply !== 'object' || Array.isArray(reply) || fields.some(field => !(field in reply))) {
      throw new Error(`Mentions response item ${index} is missing required fields.`);
    }
  }
  return replies;
}

// A batch-local index distinguishes repeated mentions by the same author.
// Neither the publishing path nor the saved question comes from the model.
export function bindReplies(replies, notifications, log = () => {}) {
  const used = new Set();
  const bound = [];
  for (const item of replies) {
    if (!Number.isInteger(item.questionId) || used.has(item.questionId) ||
        !['string', 'number'].includes(typeof item.postId) ||
        typeof item.reply !== 'string' || !item.reply.trim() || item.reply.length > 800) continue;
    const n = notifications[item.questionId];
    if (!n || String(n.post.id) !== String(item.postId) || n.replyToUsername !== item.username ||
        !n.replyToUsername || typeof n.questionToAnswer !== 'string' || !n.questionToAnswer.trim() ||
        /@KrachSmieciuchIndex:?\s+nie wo[łl]aj/i.test(n.questionToAnswer)) continue;
    used.add(item.questionId);
    // Only Gemini writes the response. Never replace a rejected answer
    // with boilerplate or allow a second answer for the same mention.
    const reply = item.reply.trim().replace(/(?<![\w/])@(?=[\w-])/g, '');
    if (hasUnsupportedMarketFigures(reply, n)) {
      log(`Skipped unsupported market figures for mention ${item.questionId}.`);
      continue;
    }
    bound.push({
      questionId: item.questionId,
      username: n.replyToUsername,
      url: n.commentId ? `${n.post.url}/komentarz/${n.commentId}` : n.post.url,
      post: n.questionToAnswer.slice(0, 300),
      reply,
    });
  }
  return bound;
}
