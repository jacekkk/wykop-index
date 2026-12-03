# wykop-post

All mention replies use Gemini, including text-only threads. Search/media
behavior, Gemini retry configuration, and tests: [AI_PROVIDERS.md](../AI_PROVIDERS.md).

Evening earnings posts follow the tickers saved in the morning preview. For US
issuers the function first checks SEC EDGAR for a Form 8-K Item 2.02 accepted
on the trading date and reads the HTML earnings release in Exhibit 99.1. It
extracts diluted GAAP EPS and revenue from recognizable quarterly income
statements. Finnhub supplies available missing values. GAAP EPS is shown
without an analyst comparison. After 20:00 New York time, the next check
publishes the roster even if some results are still pending.

EDGAR needs no key. The default User-Agent identifies the repository. Set
`SEC_USER_AGENT` on the function to use your own organization and contact email.
A company can announce results before filing, use another form or publish an
unsupported layout. The stored results retain the exhibit URL even when its
figures cannot be extracted.
