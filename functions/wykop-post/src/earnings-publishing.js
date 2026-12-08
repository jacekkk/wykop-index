import { randomUUID } from 'node:crypto';

const entriesUrl = 'https://wykop.pl/api/v3/entries';
const profileEntriesUrl = 'https://wykop.pl/api/v3/profile/users/KrachSmieciuchIndex/entries/added?page=1&limit=50';
const rejectedStatuses = new Set([400, 401, 403, 404, 422, 429]);

export function readEarnings(record) {
  const rows = JSON.parse(record.earnings);
  return { rows, publication: rows[0]?.publication ?? {} };
}

// Keep the array shape used by the existing website and older earnings records.
export function earningsData(rows, publication) {
  const [first, ...rest] = rows;
  return JSON.stringify(first ? [{ ...first, publication }, ...rest] : []);
}

export async function saveEarnings(tablesDB, location, record, data, signal) {
  const row = { ...location, rowId: record.$id };
  signal?.throwIfAborted();
  const { $id: transactionId } = await tablesDB.createTransaction({ ttl: 60 });
  let committed = false;
  try {
    signal?.throwIfAborted();
    await tablesDB.updateRow({ ...row, data, transactionId });
    signal?.throwIfAborted();
    // The staged write detects changes after staging. This read detects
    // an already stale snapshot without exposing the staged data.
    const current = await tablesDB.getRow(row);
    if (current.earnings !== record.earnings || current.posted !== record.posted) {
      throw new Error('Earnings record changed during this run');
    }
    signal?.throwIfAborted();
    const result = await tablesDB.updateTransaction({ transactionId, commit: true });
    if (result.status !== 'committed') throw new Error('Appwrite did not confirm the earnings transaction');
    committed = true;
    return { ...record, ...data };
  } finally {
    if (!committed) {
      await tablesDB.updateTransaction({ transactionId, rollback: true }).catch(() => {});
    }
  }
}

export function earningsResultsHeading(date) {
  return `Wyniki kwartalne - ${date.split('-').reverse().join('.')}`;
}

export async function findPublishedEntry(heading, { token, signal, fetchImpl = fetch }) {
  const timeout = AbortSignal.timeout(5000);
  const response = await fetchImpl(profileEntriesUrl, {
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(`Wykop earnings reconciliation failed (HTTP ${response.status})`);
  const { data } = await response.json();
  if (!Array.isArray(data)) throw new Error('Wykop returned an invalid entries list');
  const entry = data.find(item => item?.id && typeof item.content === 'string' &&
    item.content.replace(/^(?:\s|\*\*|<p>|<strong>)+/i, '').startsWith(heading));
  return entry ? String(entry.id) : null;
}

export async function publishEarnings({
  tablesDB, location, record, rows, kind, heading, getBody, token, log,
  checkExisting = false, fetchImpl = fetch,
}) {
  const { publication } = readEarnings(record);
  if (publication[kind]?.entryId || (kind === 'results' && record.posted)) return;
  const headers = { Accept: 'application/json', Authorization: `Bearer ${token}` };
  const saveState = (current, state, posted) => saveEarnings(tablesDB, location, current, {
    earnings: earningsData(rows, {
      ...publication,
      [kind]: state,
      ...(posted ? { lastBackfillAt: Date.now() } : {}),
    }),
    ...(posted ? { posted: true } : {}),
  });
  const acknowledge = (current, entryId) => saveState(current, { entryId: String(entryId) }, kind === 'results');

  const pending = publication[kind]?.requestId;
  if (pending || checkExisting) {
    const entryId = await findPublishedEntry(heading, { token, fetchImpl });
    if (entryId) {
      await acknowledge(record, entryId);
      log(`Recovered Wykop ${kind} entry ID ${entryId}`);
      return;
    }
    if (pending) {
      log(`Wykop ${kind} request ${pending} is unconfirmed. Waiting for the entry to appear in the profile.`);
      return;
    }
  }

  const body = await getBody();
  const claimed = await saveState(record, { requestId: randomUUID() });
  const response = await fetchImpl(entriesUrl, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ data: body }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) {
    // A rejected request can be retried. A server error or lost response
    // leaves the claim in place so a later run checks Wykop before publishing.
    if (rejectedStatuses.has(response.status)) await saveState(claimed, null);
    throw new Error(`Wykop rejected or could not confirm the ${kind} post (HTTP ${response.status})`);
  }
  const { data } = await response.json();
  if (!data?.id) throw new Error(`Wykop ${kind} post returned no entry ID`);
  await acknowledge(claimed, data.id);
  log(`Published Wykop ${kind} entry ID ${data.id}`);
}
