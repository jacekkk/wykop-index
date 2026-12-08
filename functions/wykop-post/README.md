# wykop-post

All mention replies use Gemini, including text-only threads. Search/media
behavior, Gemini retry configuration, and tests: [AI_PROVIDERS.md](../AI_PROVIDERS.md).

Evening earnings posts follow the tickers saved in the morning preview. For US
issuers the function first checks SEC EDGAR for a Form 8-K Item 2.02 accepted
on the trading date and reads the HTML earnings release in Exhibit 99.1. It
extracts diluted GAAP EPS and revenue from recognizable quarterly income
statements when the current quarter and dollar-based units can be established. Finnhub supplies available missing values. GAAP EPS is shown
without an analyst comparison. After 20:00 New York time, the next check
publishes the roster even if some results are still pending.

EDGAR needs no key. The default User-Agent identifies the repository. Set
`SEC_USER_AGENT` on the function to use your own organization and contact email.
A company can announce results before filing, use another form or publish an
unsupported layout. The stored results retain the exhibit URL even when its
figures cannot be extracted.

The saved roster records the Wykop entry ID for both the preview and results.
Definite rejections can retry on the next scheduled check. For an unconfirmed
request, the next run checks the bot's Wykop profile for the dated post and
records its ID. A request that stays unconfirmed requires operator review before
it can be resent. The next morning can also reconcile an evening post left
unconfirmed at midnight. Publication records use Appwrite transactions with a
60-second TTL and the existing read and write scopes.

Once the evening results are posted, a check at most every 30 minutes fills
missing EPS or revenue in Appwrite through the next morning preview window.
Each check rotates through up to two incomplete companies so slow lookups
can yield progress without using the entire function runtime.
It uses the original trading date and can read SEC releases filed the next New
York day. It preserves previously stored figures and price reactions. This
updates the website data only. A backfill adds at most eight seconds of
waiting and only starts when at least 45 seconds remain in the execution.
Logs identify the ticker and distinguish missing filings, unsupported exhibits,
figures that could not be verified, and provider errors.
