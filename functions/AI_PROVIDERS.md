# AI providers for the Appwrite functions

Daily sentiment tries Gemini 4 Hydrogen, Gemini 3.8 Flash, then Gemini 3.6 Flash.
Each call uses the same Polish sentiment prompt, URL Context, and local JSON
validation. Hydrogen has a 90-second timeout per sentiment call. Both Flash
models have a 60-second timeout. A capacity error or invalid response
advances to the next model. Exhausting all three fails the execution
before publication so the existing Cloudflare retry schedule applies.

Use the Appwrite secret `GEMINI_API_KEY` for both functions. Daily sentiment
can use `GEMINI_BACKUP_API_KEY` on `wykop-index` when the primary is missing
or rejected. A 429 on the primary retries the same model once with the distinct
backup key, when available. A second 429 or any 503 advances to the next model,
starting with the primary if it is still usable. Each
rejected credential is dropped for the rest of the execution. Keys in the
same Google project share rate limits. Each scheduled execution starts a fresh
model sequence.

Tomek video analysis tries Hydrogen, then 3.8 Flash. It skips each of those
models that returned a 503 during sentiment and adds 3.6 Flash as the final
option when either was skipped. Each selected model tries the primary key
before the distinct backup key, with up to four calls at 60 seconds each. If all
attempts fail, the daily index can still publish without the video analysis.
The configured Gemini timeouts total up to 11 minutes across sentiment and video,
leaving four minutes of the Appwrite execution limit for other work.

On `wykop-post`, `GEMINI_MODEL` and `GEMINI_FALLBACK_MODEL` override the mention defaults
`gemini-3.5-flash-lite` and `gemini-3.1-flash-lite`. A 429 tries the same
model with the distinct backup key when configured. A 503 advances to the
next model. Each batch prepares attachments once and allows up to four
answer attempts, each up to 45 seconds, plus the planning step below.
Gemini generation stops four minutes after the function starts, leaving
one minute of the configured Appwrite timeout for publication and bookkeeping.

## Public statistics in mention replies

Questions such as “Kiedy ostatnio indeks był poniżej 20?” and “Kto w listopadzie
najczęściej wygrywał ranking komentarzy?” can use the bot's public archive.
No MCP server, new secret, database migration or change to Appwrite permissions
is required.

| Gemini function | What the bot computes locally |
| --- | --- |
| `getSentimentHistory` | Last reading per Warsaw day, mean, range, latest 14 daily values and optional strict threshold count and last match |
| `getSentimentExtremes` | Minimum and maximum over all recorded readings, including intraday updates |
| `getUserStats` | One handle's days in first place for posts, comments, combined activity and all three together |
| `getActivityLeaderboard` | Up to ten leaders in one of those categories, with a flag for ties at the cutoff |
| `compareUserActivity` | Change in the share of ranked days won by one user, or up to five biggest declines and gains |
| `getTopicTrends` | Days an asset appeared among the three main topics, split by month |
| `getEarningsHistory` | Up to eight dated reports for a ticker from posted results, with available EPS and revenue figures |
| `getDailySummaries` | Latest three daily summaries with their index and top topics |
| `getQuoteHistory` | Up to ten users ranked by days quoted or count of selected quotes with a given mood, plus up to four excerpts for a user or search term |
| `getTomekHistory` | Up to four distinct videos with saved analysis excerpts, optionally filtered by phrase |
| `getActivityTrends` | Daily coverage, growth, extremes and monthly averages for posts, unique users, followers or the index |
| `compareMetrics` | Pearson correlation, longest streak strictly above or below a threshold, or two period averages |
| `searchHistory` | Literal case- and accent-insensitive search of daily summaries, topic commentary and Tomek analyses, with up to five dated excerpts |

Rankings include ties, count a user at most once per category per Warsaw day,
and combine `vladi_putin` with `el_Vladi`. Only daily winners were recorded.
The archive cannot establish a user's total annual comment count. Topic
frequency measures discussion, not how bullish users were about a stock.
A day without a usable ranking or topic list does not enter its denominator.

The last reading per Warsaw day supplies the daily statistics. Tomek searches
include intraday analyses by analysis date and deduplicate by video. These
records contain the bot's summaries, not transcripts or verified forecasts.
Text matches cover archived commentary only. Quote moods describe the selected
quotes. The absence of a match says nothing about posts outside the archive.

Rolling 24-hour activity snapshots can overlap. The tools report observed
values and averages, never cumulative post or unique user totals. Missing
calendar days break streaks. A correlation requires at least three matching
days and variation in both metrics. A period comparison reports the second
period's mean minus the first.

### Comparing activity and explaining limits

For “Kto ostatnio zamilkł?” the bot can compare how often each user led
the ranking. Someone who led on 5 of 16 recorded days and then 2 of 22
went from 31.25% to 9.09%, a drop of 22.16 percentage points. The archive
cannot establish whether they stopped writing or why.

`compareUserActivity` accepts posts, comments, combined activity or triple
crowns. Provide two chronological, non-overlapping inclusive periods using
`from`, `to`, `compareFrom` and `compareTo`. Omitting all dates compares the last
two complete 30-day windows ending yesterday in Warsaw. An undated event
such as a bear market has no known start date in the archive. Each window
reports its own coverage. Without a usable ranking in both windows the
comparison is unavailable. A user absent from a covered ranking has zero
wins. Ties count and both aliases use the same handle.

Gemini is instructed to separate facts from jokes and to avoid inventing
personal financial circumstances, motives or production credits. The reply
code also handles common Polish questions about who went quiet and who
edited the bot's recap. These checks only cover specific phrasings.

### Lookup logs

Appwrite execution logs include a `Mention lookup` JSON record for each
validated call. It contains the tool name, question number in the planning
batch, dates, filters, outcome and relevant counts, including zero matches.
Names, search phrases and free-text topics in these records are redacted.
Raw questions, result text, credentials and backend error bodies are excluded.
The planner logs empty selections, rejected calls and limits separately.
A completed lookup can have insufficient coverage for a comparison.

### Access and cost

- Gemini decides whether to look up history from each batch's first six
  nonblank questions (800 characters each), their authors and today's date.
  Subscription opt-outs skip planning. Thread content, search results and
  attachments only enter the answer step. Ordinary questions can skip reads.
- Each eligible batch typically uses one additional Gemini request, even
  when no lookup is needed. Idle polls make no Gemini calls. Planning allows two
  attempts of up to ten seconds each, and skips attempts with less than 60
  seconds of generation budget left. Reads share up to eight seconds. The
  final generation reuses the facts across retries and retains URL Context,
  attachments, the live-price guard and the original four-minute deadline.
- The bot validates every function name, argument, question number and date
  before reading. Limits are two calls per question, four per batch, and
  366 inclusive days per table. Queries use a fixed endpoint, public project
  header and projected fields on `sentiment` and `earnings`. There are no
  credentials or redirects on these GETs. The existing privileged client
  remains separate for the bot's regular publishing and bookkeeping.
- Each table is read in pages of 100, capped at eight pages for sentiment
  and four for earnings. If a complete result cannot be established within
  those limits the bot discards partial data. The answer prompt instructs
  Gemini to acknowledge missing evidence. It receives aggregates,
  selected numeric fields and short public excerpts. Archived text is
  untrusted and only enters the final turn without archive tools. No raw rows,
  subscriber lists or tool errors are passed on.
- Only matching entry and author pairs can receive a reply. The bot uses
  the original notification for the destination, stored URL and question.
  Ambiguous matches, duplicate replies, opt-outs and oversized replies are skipped.

## Deploy from GitHub

After review and merge, **Deploy Appwrite functions** automatically deploys both
functions when a push to `main` changes `functions/**`, `appwrite.config.json`,
or the deployment workflow. This includes PR merges and direct pushes. Changes
limited to the frontend or unrelated root documentation do not deploy functions.

1. Reuse the existing GitHub repository secret **`APPWRITE_API_KEY`**. The Appwrite
   project key it contains must have `functions.read`, `functions.write`, and
   `rules.read` for CLI deployment. If the CLI must create or update a function's
   default domain rule, it also needs `rules.write`. Retain `execution.write` if
   this key is also used by the execution workflows; that scope alone cannot
   deploy code. No additional deployment secret is required.
2. Retain the existing repository variables `APPWRITE_ENDPOINT`,
   `APPWRITE_PROJECT_ID`, `APPWRITE_WYKOP_INDEX_FUNCTION_ID`, and
   `APPWRITE_WYKOP_POST_FUNCTION_ID`, pointing to the deployed functions.
3. Merge function changes into `main` to deploy automatically, or use
   **Actions > Deploy Appwrite functions > Run workflow** on the default branch
   for a manual deployment.

The workflow runs the function tests and entrypoint syntax checks before
uploading and activating both functions with the pinned Appwrite CLI. Automatic and manual deployments share a concurrency group
so only one runs at a time. Existing Appwrite variables, including API keys, are
preserved: the CLI is not run with `--with-variables`. The workflow does not
invoke either function. Their deployed settings come from `appwrite.config.json`;
the existing Cloudflare scheduling configuration is unchanged.

The pinned CLI can print deployment errors while returning exit code zero. The
workflow therefore reads each function's active deployment before and after the
CLI push, requires a different active deployment ID, and verifies that deployment
has status `ready`. A missing permission, failed upload/build/activation, or failed
verification stops the job. An old ready deployment cannot produce a green run.
The second function is attempted only after the first passes verification.

If logs report `missing scopes (["rules.read"])`, the Appwrite key used by
`APPWRITE_API_KEY` needs that scope; changing the GitHub secret's name does not
change the key's permissions. Check the key in Appwrite and rerun deployment
after correcting its scopes. A successful workflow verifies deployment, not
successful Wykop posting.

Reference: [Appwrite non-interactive CLI deployments](https://appwrite.io/docs/tooling/command-line/non-interactive).

## Search, attachments, and response handling

- `wykop-post` keeps its existing Tavily/Brave searches, retrieved sources, and
  Yahoo current-quote lookup. All mention batches send that context to Gemini;
  this does not enable paid Google Search grounding.
- Photos, YouTube embeds, and user-supplied HTTP URLs retain Gemini attachment
  and URL-context processing. Supported attachments elsewhere in the fetched
  thread are still included when the mentioning comment itself has no media.
  All mention replies remain dependent on Gemini availability.
- Idle polls make no Gemini request.

## Wykop thread replies

The bot reads the newest 25 top-level comments with expanded replies, then
fetches individual questions missing from that page and the ancestors of
nested questions. These reads share an eight-second timeout. The question
and its ancestors have priority in the 50-comment context. A full notification
can still supply the question if a context read fails.

Gemini returns a question number, entry ID, author and answer. The bot checks
the entry and author against that question and uses its original destination,
live quote and source link. Duplicate notifications for one comment are
combined within each poll. Generic reply alerts require an explicit bot tag.

Entry mentions receive a top-level comment. Comment mentions use the
[Wykop v3 reply endpoint](https://doc.wykop.pl/resources/entries-threads/entries_threads_entry_comments_comment_subcomments.yaml).
At nesting level seven, the bot tags the asker alongside their comment under
the same parent. Only an explicit nesting-limit rejection permits a second
write under that parent. A missing parent at the limit, a timeout or a
different rejection never triggers a top-level fallback. The saved link
always points to the original question.

## Tests

With Node.js 22 or newer, run from the repository root:

```sh
node --test functions/test/*.test.mjs
node --check functions/wykop-index/src/main.js
node --check functions/wykop-post/src/main.js
```

The tests use mocked providers and publishing endpoints. They cover the three
sentiment models, credential failover, validation, video and mention routing,
the current-price guard and deployment verification.
