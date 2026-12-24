# mano-browser

A small browser service: an HTTP server that drives headless Chromium through Playwright, so another service can open a page, read its text and run a short list of actions.

- Stack: Node 24, Playwright 1.66 with Chromium, Docker
- Run: `npm install && npm start` in `browser/`, or build the image: `docker build -t mano-browser browser/`
- Configuration: `PORT` (default 8080), `BROWSER_API_TOKEN` for the bearer token the server requires, `BROWSER_ALLOWED_HOSTS` for the hosts it may reach
- Test: `npm test` (node's own test runner), and `npm run check` to parse both modules

The `security.mjs` module refuses private and loopback addresses and validates each target URL before Chromium is allowed to open it. This repository is a deployment mirror of the browser service inside ManoAI.
