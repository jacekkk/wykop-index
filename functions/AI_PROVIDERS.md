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
model calls, each up to 45 seconds. Gemini generation has a deadline four
minutes after the function starts, leaving one minute of the configured
Appwrite timeout for publication and bookkeeping.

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
- Mention replies use a flat JSON array keyed by the Wykop notification ID.
  The function uses the original notification for the current-price guard and
  the reply destination. Comment mentions use the Wykop v3 thread reply endpoint.
  Idle polls make no Gemini request.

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
