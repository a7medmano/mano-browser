# Mano AI Browser

A small HTTP service that lets Mano AI read and act on a web page: it opens a URL in headless
Chromium, runs a short list of actions, and answers with the page title, its text, its links and an
optional screenshot. Every request is checked against an allowlist and a private-network block before a
browser touches it.

**Stack:** Node.js 24, Playwright 1.66 (Chromium), Docker · **Endpoints:** `POST /v1/workflow`,
`GET /v1/status`, `GET /health`

---

## Why it exists

An assistant that browses for its user has to be told no. The usual way this service goes wrong is that
someone points it at `http://169.254.169.254/` or at an internal host and the server fetches metadata
with its own credentials. So the URL is not trusted once, at the door: it is checked at the door, again
after DNS resolution, and again on every request the page makes, including redirects and subresources.

## API

| Method | Route | What it does |
| --- | --- | --- |
| `GET` | `/health` | Liveness. No token: a platform health check has to reach it. |
| `GET` | `/v1/status` | Readiness: token configured, allowlist loaded, browser name. |
| `POST` | `/v1/workflow` | Open a URL, run up to eight actions, return what the page shows. |

```bash
curl -s http://localhost:8080/v1/workflow \
  -H "Authorization: Bearer $BROWSER_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/","actions":[{"type":"screenshot"}]}'
```

The answer is `{success, actionsCompleted, title, url, text, truncated, links, screenshotBase64?}`.
`text` is capped at 15,000 characters with `truncated` telling you it was cut, `links` is the first 40
`https://` links on the page, and the screenshot is a JPEG at quality 58, returned only when an action
asked for one.

Actions:

| Action | Fields | What it does |
| --- | --- | --- |
| `clickLink` | `text` | Clicks the link whose visible text matches exactly |
| `fill` | `label`, `value` | Fills the field with that accessible label |
| `wait` | `milliseconds` | Waits, at most 3,000 ms |
| `screenshot` | none | Adds the screenshot to the answer |

## What it refuses

- **Any host outside `BROWSER_ALLOWED_HOSTS`.** A host matches exactly or as a subdomain of a listed
  domain; `localhost`, `.local`, `.internal` and bare IP addresses never match.
- **Anything that is not HTTPS on the standard port,** and any URL carrying credentials.
- **Any hostname that resolves to a private or reserved address,** checked after DNS resolution for IPv4
  and IPv6, including IPv4-mapped addresses.
- **Any request that is not `GET` or `HEAD`,** and any subresource or redirect that resolves into a
  private range. The page's own requests are re-checked, not just the URL you sent.
- **Filling a sensitive field.** Password, file, hidden, submit and button inputs are refused, and so is
  any field whose name, id or autocomplete says password, secret, token, OTP, CVV or card.
- **Downloads, service workers and bodies over 1 MB.**

A workflow that runs longer than 60 seconds is abandoned, navigation stops at 20 seconds, and each
context is closed when the request ends.

## Configuration

| Variable | Required | What it is |
| --- | --- | --- |
| `BROWSER_API_TOKEN` | yes | Bearer token, at least 32 characters. Shorter tokens make every call a 503. |
| `BROWSER_ALLOWED_HOSTS` | yes | Comma-separated domains the service may visit. Empty means no call succeeds. |
| `PORT` | no | Listen port, default 8080 |

The token is compared in constant time against the `Authorization: Bearer` header. There is no
unauthenticated way to drive the browser.

## Run it

```bash
npm install
BROWSER_API_TOKEN="$(openssl rand -hex 32)" \
BROWSER_ALLOWED_HOSTS="example.com,wikipedia.org" \
npm start
```

```bash
npm run check   # node --check on server.mjs and security.mjs
```

Docker:

```bash
docker build -t mano-browser .
docker run -p 8080:8080 \
  -e BROWSER_API_TOKEN=... -e BROWSER_ALLOWED_HOSTS=example.com \
  mano-browser
```

The image installs Chromium with `playwright install --with-deps` into `/ms-playwright`, runs as the
unprivileged `node` user, and carries a health check that polls `/health` every 30 seconds.

## Layout

- `browser/server.mjs`: the HTTP server, the workflow runner and the page extraction
- `browser/security.mjs`: the URL, host and address checks, kept separate so they can be read on their own
- `browser/Dockerfile`: the image, Chromium and the health check

There are no automated tests in the repository yet. `npm test` runs `node --test` and finds no test
files, so the checks that exist today are the ones in `security.mjs` plus `npm run check`.

## Branches

`main` is the service above. `sandbox-multilang` and `sandbox-runner` carry an extra `sandbox/` directory
and are not part of the deployment described here.
