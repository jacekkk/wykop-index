import { cleanJsonResponse } from './utils.js';

export function parseRepliesResponse(text, notificationsById) {
  const replies = cleanJsonResponse(text);
  if (!Array.isArray(replies)) throw new Error('Mentions response should be an array.');
  const seen = new Set();
  for (const [index, reply] of replies.entries()) {
    if (typeof reply?.notificationId !== 'string' || typeof reply.post !== 'string' ||
        typeof reply.reply !== 'string' || !reply.reply.trim()) {
      throw new Error(`Mentions response item ${index} is missing required fields.`);
    }
    if (!notificationsById.has(reply.notificationId) || seen.has(reply.notificationId)) {
      throw new Error(`Mentions response item ${index} references an unknown or duplicate notification.`);
    }
    seen.add(reply.notificationId);
  }
  return replies;
}
