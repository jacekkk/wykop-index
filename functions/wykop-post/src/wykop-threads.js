import { parseComment } from './utils.js';

const api = 'https://wykop.pl/api/v3/entries-threads';
const maxDepth = 7;
const validId = id => (typeof id === 'string' || typeof id === 'number') &&
  /^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id));

function flatten(items, comments = new Map()) {
  if (!Array.isArray(items)) return comments;
  for (const item of items) {
    if (!validId(item?.id) || comments.has(String(item.id))) continue;
    comments.set(String(item.id), item);
    flatten(item.comments?.items, comments);
  }
  return comments;
}

export async function loadMentions(notifications, token, log) {
  if (!notifications.length) return [];
  const signal = AbortSignal.timeout(8000);
  const entries = new Map();
  const targets = new Map();
  const notificationIds = new Set();

  async function read(path) {
    try {
      const response = await fetch(`${api}/${path}`, {
        headers: { Authorization: `Bearer ${token}`, accept: 'application/json' },
        signal, redirect: 'error',
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return (await response.json()).data;
    } catch {
      log(`Wykop thread context unavailable for ${path}.`);
      return null;
    }
  }

  for (const n of notifications) {
    const entryId = n.entry?.id;
    const isEntry = n.type === 'new_entry';
    if (!validId(entryId) || typeof n.id !== 'string' || !n.id ||
        (!isEntry && !validId(n.comment?.id))) {
      log('Skipping mention without a valid notification, entry or comment ID.');
      continue;
    }
    // A notification can span both pages. Two events can also reference one comment.
    const key = `${entryId}/${isEntry ? 'entry' : n.comment.id}`;
    if (notificationIds.has(n.id)) continue;
    notificationIds.add(n.id);
    if (!targets.has(key)) targets.set(key, { notification: n, ids: [] });
    const target = targets.get(key);
    if (n.type === 'new_comment_in_entry') target.notification = n;
    target.ids.push(n.id);
    if (!entries.has(String(entryId))) {
      entries.set(String(entryId), read(`${entryId}/comments?limit=25&expanded=true&sort=newest`)
        .then(data => flatten(data?.items)));
    }
  }

  const loaded = await Promise.all([...targets.values()].map(async ({ notification: n, ids }) => {
    const { entry } = n;
    const commentId = n.type === 'new_entry' ? null : n.comment.id;
    const comments = await entries.get(String(entry.id));
    let source = entry;
    let ancestors = [];
    let parentId = null;
    if (commentId !== null) {
      const path = `${entry.id}/comments/${commentId}`;
      // Wykop expands only the first few branches. A notification may contain only an ID.
      const detail = comments.get(String(commentId)) ?? await read(`${path}?comments_limit=0`);
      if (detail && (String(detail.id) !== String(commentId) ||
          (n.comment.author?.username && detail.author?.username !== n.comment.author.username))) {
        log(`Skipping inconsistent Wykop comment ${commentId}.`);
        return null;
      }
      source = detail ?? n.comment;
      if (source.parent?.resource === 'entry_comment') parentId = source.parent.id;
      else if (!source.parent && source.nesting !== 2) parentId = n.parent_comment?.id;
      if (!validId(parentId) || String(parentId) === String(commentId)) parentId = null;

      if (parentId || source.nesting > 2) {
        const chain = await read(`${path}/ancestors`);
        if (Array.isArray(chain) && chain[0]?.resource === 'entry' && String(chain[0].id) === String(entry.id)) {
          const branch = chain.slice(1);
          if (branch.length && branch.every(c => c?.resource === 'entry_comment' && validId(c.id)) &&
              (!parentId || String(branch.at(-1).id) === String(parentId))) {
            ancestors = branch;
            parentId = branch.at(-1).id;
          }
        }
        if (!ancestors.length && parentId) {
          const parent = comments.get(String(parentId)) ?? n.parent_comment;
          if (String(parent?.id) === String(parentId)) ancestors = [parent];
        }
      }
    }
    if (typeof source.author?.username !== 'string' || !source.author.username || typeof source.content !== 'string' || !source.content.trim() ||
        source.author.username.toLowerCase() === 'krachsmieciuchindex') return null;
    // Generic reply alerts can arrive even when the bot was never tagged.
    if (n.type === 'new_reply_to_my_content' && !/@KrachSmieciuchIndex\b/i.test(source.content)) return null;

    const context = new Map();
    for (const c of [commentId && source, ...ancestors, ...comments.values()]) {
      if (c && !context.has(String(c.id))) context.set(String(c.id), parseComment(c, entry.id));
      if (context.size === 50) break;
    }
    return {
      ids,
      target: { entryId: entry.id, commentId, parentId, depth: source.nesting },
      mention: {
        questionToAnswer: source.content, replyToUsername: source.author.username,
        commentId, ancestorIds: ancestors.map(c => c.id),
        post: {
          id: entry.id, url: `https://wykop.pl/wpis/${entry.id}`,
          username: entry.author?.username, created_at: entry.created_at, votes: entry.votes?.up,
          content: entry.content, photo_url: entry.media?.photos?.[0]?.url || entry.media?.photo?.url || null,
          embed_url: entry.media?.embed?.url || null,
        },
        comments: [...context.values()],
      },
    };
  }));
  return loaded.filter(Boolean);
}

export async function postMention({ entryId, commentId, parentId, depth }, content, token, log) {
  if (!validId(entryId) || (commentId !== null && !validId(commentId))) {
    throw new Error('Invalid Wykop reply destination.');
  }
  const base = `${api}/${entryId}/comments`;
  const send = id => fetch(id === null ? base : `${base}/${id}/comments`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
    headers: { accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ data: { content, adult: false } }),
  });

  // At Wykop's deepest level reply alongside the question, still inside its
  // branch. Never repeat a write after a timeout or an ambiguous failure.
  let response;
  const atLimit = commentId !== null && depth >= maxDepth;
  if (!atLimit) {
    response = await send(commentId);
    if (commentId !== null && response.status === 400) {
      const body = await response.json().catch(() => null);
      if (body?.error?.message === 'Max comment nesting level reached') response = null;
    }
  }
  if (!response) {
    if (!validId(parentId) || String(parentId) === String(commentId)) {
      throw new Error('Maximum nesting reached without a known parent comment.');
    }
    log(`Maximum nesting at ${commentId}. Replying under its parent ${parentId}.`);
    response = await send(parentId);
  }
  if (!response.ok) throw new Error(`Failed to post to Wykop: ${response.status}`);
  return (await response.json()).data.id;
}
