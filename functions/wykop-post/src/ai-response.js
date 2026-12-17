import { applyCurrentQuoteGuard } from './market-tools.js';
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

// Daily rankings can establish who led less often, never who stopped
// participating. For direct "who went quiet" questions use only the counts
// from this question's comparison, even if Gemini guessed a cause or name.
const rankingLabels = {
  combinedLeaders: 'aktywności łącznej', postLeaders: 'wpisów', commentLeaders: 'komentarzy', tripleCrowns: 'potrójnych koron',
};

function quieterUsers(stats) {
  const limit = 'Kto zamilkł? Tego nie wiem. Widzę tylko, kto wygrywał danego dnia.';
  const comparison = stats?.find(s => s.operation === 'shareChange' && s.facts.declines);
  if (!comparison) return limit + ' Brakuje mi porównania dwóch okresów z rankingami.';
  const { field: category, facts: { first, second, declines } } = comparison;
  const date = iso => iso.split('-').reverse().join('.');
  const period = p => `${date(p.from)} – ${date(p.to)}`;
  const dates = `Porównuję ${period(first)} i ${period(second)}.`;
  if (!declines.users.length) {
    return `${limit} ${dates} W rankingu ${rankingLabels[category]} nikt nie wygrywał rzadziej. Mam wyniki z ${first.rankedDays} i ${second.rankedDays} dni.`;
  }
  const tied = declines.users.slice(0, declines.tiedForFirst);
  const names = tied.map(u => `${u.user} (${u.firstWins}/${first.rankedDays} → ${u.secondWins}/${second.rankedDays})`);
  if (declines.tiedForFirst > tied.length) names.push('i inni ex aequo');
  return `${limit} ${dates} Największy spadek w rankingu ${rankingLabels[category]} zalicza ${names.join(', ')}. Liczę odsetek dni na pierwszym miejscu.`;
}

function groundedReply(n, text) {
  const question = n.questionToAnswer.toLowerCase();
  if (/\bkto\b/.test(question) && /zamilk|przycich|ucich|przesta[łl]\w* (?:pisa|komentowa)/.test(question)) {
    return quieterUsers(n.indexStats);
  }
  // A suggestion in a question is not a production credit. The archive
  // contains no information about who edited the recap or their tooling.
  if (n.post.username?.toLowerCase() === 'krachsmieciuchindex' &&
      /(?:montowa[łl]|monta[żz]ysta|kto (?:zrobi[łl]|przygotowa[łl])|jakie skille|czym (?:zrobi|mont)|jakich narzędzi u[żz]y)/.test(question) &&
      /podsumowani|wrapped|animacj|filmik/.test((n.post.content ?? '').toLowerCase() + ' ' + question)) {
    return 'Mam w bazie dziennych liderów wpisów i komentarzy oraz wybrane cytaty. Rubryki „kto siedział przy montażu” zabrakło. Nie wiem, kto montował ten materiał ani jakich narzędzi użył.';
  }
  return text.trim().replace(/(?<![\w/])@(?=[\w-])/g, '');
}

// A batch-local index distinguishes repeated mentions by the same author.
// Neither the publishing path nor the saved question comes from the model.
export function bindReplies(replies, notifications) {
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
    bound.push(applyCurrentQuoteGuard({
      questionId: item.questionId,
      username: n.replyToUsername,
      url: n.commentId ? `${n.post.url}/komentarz/${n.commentId}` : n.post.url,
      post: n.questionToAnswer.slice(0, 300),
      reply: groundedReply(n, item.reply),
    }, n));
  }
  return bound;
}
