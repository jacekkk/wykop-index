import { fetchEarnings, needsEarnings } from './earnings.js';
import { earningsData, readEarnings, saveEarnings } from './earnings-publishing.js';

export async function backfillPublishedEarnings({ tablesDB, location, listRecent, today, yesterday, now, log }) {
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
      if (record.posted !== true) continue;
      const { rows, publication } = readEarnings(record);
      const date = rows[0]?.date;
      if (!date || (date !== today && date !== yesterday) || !rows.some(needsEarnings)) continue;
      if (now - (publication.lastBackfillAt ?? 0) < 30 * 60_000) continue;

      const sourceSignal = AbortSignal.any([signal, AbortSignal.timeout(5500)]);
      const refreshed = await fetchEarnings(date, rows, {
        log, signal: sourceSignal, secTimeoutMs: 3500, throughDate: today, missingOnly: true,
      });
      signal.throwIfAborted();
      const next = { ...publication, lastBackfillAt: now };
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
