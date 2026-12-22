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

Gemini can use exactly three read-only database tools. Their schema is local
to `wykop-post`. The planner receives it with the questions and can request
data immediately. These tools cannot discover, read or write `replies`,
`subscribers` or any other tables. The normal bot code still saves successful
replies and manages subscriptions separately.

| Tool | What the bot does |
| --- | --- |
| `describeDatabase` | Returns public tables, views, field names and types without making a network request |
| `queryDatabase` | Selects fields, filters, sorts and returns a limited set of public records |
| `aggregateDatabase` | Computes counts, grouped statistics, trends, correlations, streaks, frequencies and period comparisons over the full matching set |

The [schema and validation rules](wykop-post/src/archive-schema.js) define
the available data. The bot maps logical fields to fixed Appwrite columns.

| Table | View | Public data |
| --- | --- | --- |
| `sentiment` | `daily` (default) | Last reading per Warsaw date, index, rolling posts and unique users, followers, daily winners, top topics, summary and searchable commentary |
| `sentiment` | `readings` | The same fields for every reading, including intraday highs and lows |
| `sentiment` | `quotes` | Selected quote text, handle and mood, one record per quote in the daily snapshot |
| `sentiment` | `videos` | Most recent saved analysis per video in the range, title, analysis date and publication time |
| `earnings` | `reports` (default) | Posted reports with actual EPS or revenue, ticker, report date, available estimates, EPS surprise and SEC GAAP flag |

Every request includes a question number. Reads require a table and accept
an inclusive `from` and `to`, defaulting to the last 366 Warsaw dates. Up to
three filters are combined with AND. Comparisons on numbers and dates
support `eq`, `lt`, `lte`, `gt` and `gte`. Use `contains` for literal text
search or list membership and `eq` for categorical fields.

For example, to answer “Kiedy ostatnio indeks spadł poniżej 20 przy ponad
300 wpisach?” the planner can call `queryDatabase` with these arguments.

```json
{
  "question": 0,
  "table": "sentiment",
  "fields": ["date", "index", "posts"],
  "filters": [
    {"field": "index", "op": "lt", "value": "20"},
    {"field": "posts", "op": "gt", "value": "300"}
  ],
  "sortBy": "date",
  "order": "desc",
  "limit": 1
}
```

For monthly counts of days XTB appeared among the three most discussed
assets, `aggregateDatabase` can use the following arguments.

```json
{
  "question": 0,
  "table": "sentiment",
  "operation": "count",
  "groupBy": "month",
  "filters": [{"field": "topics", "op": "contains", "value": "XTB"}]
}
```

Counts, distinct days and numeric summaries can group by month, weekday
or a category in the chosen view. Non-calendar groups are ranked by count.
Missing calendar days break streaks. Pearson correlation requires at least
three paired observations and variation in both measures. Rolling 24-hour
windows overlap, so cumulative post and user counts are unavailable.

Results report the source record count, records with usable filtering,
sorting and measurement fields, and records matching all filters.
Projections may contain nulls. A query returns at most seven fields and
15 records. Grouped statistics return up to 15 groups. Each result is
limited to 6,000 serialized characters. Excerpts may be shortened and the
bot signals omitted records and clipped lists. Missing coverage cannot
establish that something never happened.

### Comparing activity and explaining limits

Use `frequency` on a daily leader list to count wins including ties. With
a username and no field it reports all four rankings separately. The handles
`vladi_putin` and `el_Vladi` count as one person. A triple crown means
leading posts, comments and combined activity on the same day.

For “Kto ostatnio zamilkł?” use `shareChange` on `combinedLeaders`. Someone
who led on 5 of 16 recorded days and then 2 of 22 went from 31.25% to 9.09%,
a drop of 22.16 percentage points. The archive cannot establish whether
they stopped writing or why.

`shareChange` and numeric `compare` accept two chronological, non-overlapping
inclusive periods using `from`, `to`, `compareFrom` and `compareTo`. Omitting
all dates compares two complete 30-day windows ending yesterday in Warsaw.
An undated event such as a bear market has no known start date in the archive.
A user absent from a covered ranking has zero wins. A missing ranking gives
no evidence either way.

Gemini is instructed to separate facts from jokes and avoid inventing
personal financial circumstances, motives or production credits. Gemini
writes the reply even when someone asks who went quiet or who edited the
recap. Correct interpretation of the evidence depends on the model.

### Lookup logs

Appwrite execution logs include a `Mention lookup` JSON record for each
validated call. It contains the tool name, question number in the planning
batch, dates, filters, outcome and relevant counts, including zero matches.
Usernames and nonnumeric filter values in these records are redacted.
Raw questions, result text, credentials and backend error bodies are excluded.
The planner logs empty selections, rejected calls and limits separately.
A completed lookup can have insufficient coverage for a comparison.

### Access and cost

- Gemini plans archive, market and web lookups from each batch's first six
  eligible questions (800 characters each), their authors and today's date.
  Subscription opt-outs skip planning. Thread content, search results and
  attachments only enter the answer step. Ordinary questions can skip reads.
- Each eligible batch typically uses one additional Gemini request, even
  when no lookup is needed. Idle polls make no Gemini calls. Planning allows two
  attempts of up to ten seconds each, and skips attempts with less than 60
  seconds of generation budget left. Reads share up to eight seconds. The
  final generation reuses the facts across retries and retains URL Context,
  attachments, market figure validation and the original four-minute deadline.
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

## Market data in mention replies

The same Gemini planning request offers three market tools alongside the
three archive tools and `searchWeb`. A question can request two operations, for example
one month of returns for each of AMD and Nvidia. Market lookups run in
parallel with public archive reads. They share the four-operation batch
limit and eight-second deadline. No extra model round trip is required.

| Tool | What the function returns |
| --- | --- |
| `resolveInstrument` | Listing symbol, exchange code and currency or a request to clarify an ambiguous name |
| `getMarketData` | Timestamped price, source and any verified session, change and volume |
| `getPriceHistory` | Price return, period high and low, latest daily price and percentage below the high, with dates |

Each request specifies the `question` number and a single `instrument` from
that question. The bot handles common nicknames locally, including
`szczur`, `olejorz` and `okniorz`. For other companies, Yahoo Finance search
must identify an exact symbol or one unambiguous company match on a
supported exchange. A search result's position cannot select the ticker.
A user can clarify by supplying a ticker with a market suffix, e.g. `0992.HK`.
Generic web snippets cannot establish a price.

### Quote sources and freshness

| Instrument | First source | Fallback when unavailable or older than five minutes |
| --- | --- | --- |
| US stocks and ETFs | Yahoo Finance | [Finnhub quote](https://finnhub.io/docs/api/quote) using the existing `FINNHUB_API_KEY` when available |
| Warsaw listings, selected indices, FX pairs and futures | Yahoo Finance | TradingView for mapped instruments |
| BTC, ETH, SOL and XRP in USD | Yahoo Finance | CoinGecko |
| Explicit USDT pairs for those four assets | Binance | Unavailable if Binance fails. The bot never substitutes a USD quote |

The bot checks timestamps, rejects prices older than five days or more
than one minute in the future and prefers the newer valid observation.
Quotes older than five minutes and delayed TradingView feeds are labelled
as potentially delayed. The Warsaw time is the provider's observation or
bar update, which may differ from the last trade. None of these feeds
guarantees exchange real-time data. The source's terms and entitlements
apply. The market tools do not use `FMP_API_KEY`.

Yahoo quotes must match the requested symbol, currency, exchange and
instrument type. Explicit US pre-market and after-hours questions use the
last matching Yahoo session from five days of minute bars. A regular quote
cannot fill a missing session. When available, the change is relative to
the preceding regular close. Binance and CoinGecko report 24-hour changes.
Volumes can be unavailable. The bot checks another Yahoo chart host if
the primary host fails and there is no usable alternative.

### Historical prices and safeguards

`getPriceHistory` requires `period` chosen from `1w`, `1mo`, `3mo`, `6mo`,
`ytd`, `1y`, `5y` or `max`. Both Yahoo chart hosts use explicit daily
ranges. The return compares the close on or before the boundary with
the latest daily bar, which can still be in progress. It excludes
dividends. The function compares two returns only when their dates match.
An all-time high requires daily data back to the provider's listing date.
Incomplete, stale or downsampled series can produce an unavailable result.
USDT history is unsupported.

Gemini writes every mention reply in Polish, including quotes, clarification
questions and explanations of missing data. The function supplies structured
facts, Warsaw timestamps and the difference in percentage points for aligned
return comparisons. An incidental quote lookup has no say in the wording of
a comment about earnings. Gemini can respond to the original report or
skip a remark that does not invite a reply.

If Gemini skips a direct price lookup, the function can still recognize a
known instrument in the question. For a bare follow-up like “Po ile teraz?”
the bot can use one unambiguous known listing in the direct parent comment
or, for a top-level question, the original post. It ignores sibling comments.
For recognized quote and price history questions, the function checks
numeric amounts against that mention's verified data before publication.
A mismatch skips only that draft and logs its question number. There is
no canned fallback or added generation request. This check covers common
numeric formats. It can miss claims written out in words or reject
unrelated numbers. It cannot verify the meaning of the entire sentence.

The bot still checks the author, question and thread, removes unintended
mentions from the body and adds the original recipient when posting.

Identical provider requests share one pending read within the execution.
Each HTTP attempt allows 2.5 seconds and at most 5 MB. The bot builds URLs
from fixed provider endpoints, rejects redirects and sends the Finnhub token
in the `X-Finnhub-Token` header only to Finnhub. Market lookup logs contain
the operation, question number, period, outcome and source when available.
No provider credentials, unfiltered responses or user text go into those logs.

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

- Gemini can request `searchWeb` for news, company developments and other
  current facts. For questions about why a price moved, the planner is asked
  to combine `getMarketData` and `searchWeb`. It should skip web search for
  banter, reactions, archive questions, quotes or returns alone, and questions
  answered by a supplied link or attachment. If planning fails or omits
  `searchWeb`, the bot makes no web search. Google Search grounding stays off.
- The bot sends the planner's query (up to 160 characters) to Tavily using
  `TAVILY_API_KEY` by default. Set `SEARCH_PROVIDER=brave` and `BRAVE_API_KEY`
  to use Brave instead. Each question can request one search. Identical
  queries share a request within a batch. Search runs alongside archive and
  market lookups within the same four-call limit and eight-second deadline.
  It adds no Gemini turn. Reply retries reuse the results.
- Each requesting question receives a status and up to four titles, URLs and
  short snippets. Failed searches leave an empty result list. Gemini should
  check dates, attribute news and avoid inferring causation from timing alone.
  Quotes still require verified market data and index history requires archive
  evidence.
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
market figure validation and deployment verification.
