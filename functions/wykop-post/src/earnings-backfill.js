import { fetchEarnings, needsEarnings } from './earnings.js';
import { earningsData, earningsResultsHeading, findPublishedEntry, readEarnings, saveEarnings } from './earnings-publishing.js';

export async function backfillPublishedEarnings({ tablesDB, location, listRecent, today, yesterday, now, token, log }) {
  const signal = AbortSignal.timeout(8000);
  let rejectOnTimeout;
  const timeout = new Promise((_, reject) => {
    rejectOnTimeout = () => reject(signal.reason);
    signal.addEventListener('abort', rejectOnTimeout, { once: true });
  });

  async function refresh() {
    const records = await listRecent();
    for (const record of records) {
      signal.throwIfAborted();
      const { rows, publication } = readEarnings(record);
      const date = rows[0]?.date;
      if (!date || (date !== today && date !== yesterday)) continue;
      if (now - (publication.lastBackfillAt ?? 0) < 30 * 60_000) continue;

      if (record.posted !== true) {
        if (date !== yesterday || !publication.results?.requestId) continue;
        const entryId = await findPublishedEntry(earningsResultsHeading(date), { token, signal });
        const next = { ...publication, lastBackfillAt: now };
        if (entryId) next.results = { entryId };
        await saveEarnings(tablesDB, location, record, {
          earnings: earningsData(rows, next),
          ...(entryId ? { posted: true } : {}),
        }, signal);
        log(entryId ? `Recovered Wykop results entry ID ${entryId} for ${date}.`
          : `Wykop results for ${date} still unconfirmed after midnight.`);
        return;
      }

      const cursor = publication.backfillCursor ?? 0;
      const pending = [...rows.keys()].filter(index => needsEarnings(rows[index]));
      const batch = [...pending.filter(index => index >= cursor), ...pending.filter(index => index < cursor)].slice(0, 2);
      if (!batch.length) continue;

      const sourceSignal = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
      const results = await fetchEarnings(date, batch.map(index => rows[index]), {
        log, signal: sourceSignal, secTimeoutMs: 3500, throughDate: today, missingOnly: true,
      });
      signal.throwIfAborted();
      const refreshed = [...rows];
      batch.forEach((index, i) => { refreshed[index] = results[i]; });
      const next = { ...publication, lastBackfillAt: now, backfillCursor: (batch.at(-1) + 1) % rows.length };
      await saveEarnings(tablesDB, location, record, { earnings: earningsData(refreshed, next) }, signal);
      log(`Backfilled earnings for ${date}. ${refreshed.filter(needsEarnings).length} companies still incomplete.`);
      return;
    }
  }

  try {
    await Promise.race([refresh(), timeout]);
  } finally {
    signal.removeEventListener('abort', rejectOnTimeout);
  }
}
