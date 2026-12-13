import { cleanJsonResponse } from './utils.js';

const fields = ['postId', 'username', 'url', 'post', 'reply'];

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

// The model supplies reply text, never the destination or a stored URL.
// For repeated mentions by the same author require the original question.
export function bindReplies(replies, notifications) {
  const used = new Set();
  const bound = [];
  for (const item of replies) {
    if (!['string', 'number'].includes(typeof item.postId) ||
        typeof item.reply !== 'string' || !item.reply.trim() || item.reply.length > 800) continue;
    const matches = notifications.filter(n =>
      String(n.post.id) === String(item.postId) && n.replyToUsername === item.username);
    const targets = matches.length > 1 ? matches.filter(m => m.questionToAnswer === item.post) : matches;
    if (targets.length !== 1) continue;
    const [n] = targets;
    if (used.has(n) || !n.replyToUsername ||
        typeof n.questionToAnswer !== 'string' || !n.questionToAnswer.trim() ||
        /@KrachSmieciuchIndex:?\s+nie wo[łl]aj/i.test(n.questionToAnswer)) continue;
    used.add(n);
    bound.push({
      postId: n.post.id,
      username: n.replyToUsername,
      url: n.commentId ? n.post.url + '#' + n.commentId : n.post.url,
      post: n.questionToAnswer.slice(0, 300),
      reply: item.reply.trim().replace(/(?<![\w/])@(?=[\w-])/g, ''),
    });
  }
  return bound;
}
