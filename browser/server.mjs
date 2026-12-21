import http from "node:http";
import crypto from "node:crypto";
import dns from "node:dns/promises";
import { chromium } from "playwright";
import { isPrivateAddress, validateTargetUrl } from "./security.mjs";

const PORT = Number(process.env.PORT || 8080);
const API_TOKEN = process.env.BROWSER_API_TOKEN || "";
const ALLOWED_HOSTS = (process.env.BROWSER_ALLOWED_HOSTS || "").split(",").map(v => v.trim().toLowerCase()).filter(Boolean);
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ACTIONS = 8;
const NAVIGATION_TIMEOUT_MS = 20_000;
const MAX_PAGE_TEXT = 15_000;

let browserPromise;
function getBrowser() {
  browserPromise ??= chromium.launch({ headless: true, args: ["--disable-dev-shm-usage"] });
  return browserPromise;
}

function send(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

function authorized(req) {
  const supplied = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!API_TOKEN || !supplied) return false;
  const left = Buffer.from(API_TOKEN);
  const right = Buffer.from(supplied);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error("Request body exceeds 1 MB."), { status: 413 });
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw Object.assign(new Error("Body must be valid JSON."), { status: 400 }); }
}

async function validateTarget(rawUrl) {
  const url = validateTargetUrl(rawUrl, ALLOWED_HOSTS);
  const resolved = await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (!resolved.length || resolved.some(item => isPrivateAddress(item.address))) {
    throw new Error("The target resolves to a private or reserved network address.");
  }
  return url;
}

async function extractPage(page, includeScreenshot) {
  const title = await page.title().catch(() => "");
  const text = await page.locator("body").innerText({ timeout: 5000 }).catch(() => "");
  const links = await page.locator("a[href]").evaluateAll(nodes => nodes.slice(0, 40).map(node => ({
    text: (node.innerText || node.getAttribute("aria-label") || "").trim().slice(0, 160),
    href: node.href
  })).filter(item => item.text && item.href.startsWith("https://")));
  const result = {
    title: title.slice(0, 300),
    url: page.url(),
    text: text.slice(0, MAX_PAGE_TEXT),
    truncated: text.length > MAX_PAGE_TEXT,
    links
  };
  if (includeScreenshot) {
    const image = await page.screenshot({ type: "jpeg", quality: 58, fullPage: false, timeout: 5000 });
    result.screenshotBase64 = image.toString("base64");
  }
  return result;
}

async function runWorkflow(input) {
  const target = await validateTarget(String(input.url || ""));
  const actions = Array.isArray(input.actions) ? input.actions.slice(0, MAX_ACTIONS) : [];
  const browser = await getBrowser();
  const context = await browser.newContext({
    acceptDownloads: false,
    serviceWorkers: "block",
    viewport: { width: 1365, height: 900 },
    locale: "en-US"
  });
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  page.setDefaultNavigationTimeout(NAVIGATION_TIMEOUT_MS);

  await context.route("**/*", async route => {
    try {
      const request = route.request();
      if (!["GET", "HEAD"].includes(request.method())) return route.abort();
      await validateTarget(request.url());
      return route.continue();
    } catch {
      return route.abort();
    }
  });
  page.on("download", download => download.cancel().catch(() => undefined));

  try {
    await page.goto(target.toString(), { waitUntil: "domcontentloaded", timeout: NAVIGATION_TIMEOUT_MS });
    const completedActions = [];
    for (const action of actions) {
      if (!action || typeof action !== "object") continue;
      if (action.type === "clickLink") {
        const text = String(action.text || "").trim().slice(0, 120);
        if (!text) throw new Error("clickLink requires visible link text.");
        await page.getByRole("link", { name: text, exact: true }).first().click({ timeout: 5000 });
        await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => undefined);
        completedActions.push({ type: "clickLink", text });
      } else if (action.type === "fill") {
        const label = String(action.label || "").trim().slice(0, 100);
        const value = String(action.value || "").slice(0, 1000);
        if (!label) throw new Error("fill requires a field label.");
        const locator = page.getByLabel(label, { exact: true }).first();
        const fieldType = await locator.getAttribute("type").catch(() => "");
        const autocomplete = String(await locator.getAttribute("autocomplete").catch(() => "")).toLowerCase();
        const fieldName = String(await locator.getAttribute("name").catch(() => "")).toLowerCase();
        const fieldId = String(await locator.getAttribute("id").catch(() => "")).toLowerCase();
        if (["password", "file", "hidden", "submit", "button"].includes(String(fieldType).toLowerCase()) ||
            /password|passwd|secret|token|otp|cvv|cvc|credit.?card/.test(autocomplete + " " + fieldName + " " + fieldId)) {
          throw new Error("Sensitive, hidden, file and submit controls cannot be filled.");
        }
        await locator.fill(value);
        completedActions.push({ type: "fill", label, valueLength: value.length });
      } else if (action.type === "wait") {
        const ms = Math.max(0, Math.min(3000, Number(action.milliseconds || 0)));
        await page.waitForTimeout(ms);
        completedActions.push({ type: "wait", milliseconds: ms });
      } else if (action.type === "screenshot") {
        completedActions.push({ type: "screenshot" });
      } else {
        throw new Error("Unsupported action. Allowed: clickLink, fill, wait, screenshot.");
      }
    }

    const includeScreenshot = actions.some(action => action && action.type === "screenshot");
    return { success: true, actionsCompleted: completedActions, ...(await extractPage(page, includeScreenshot)) };
  } finally {
    await context.close().catch(() => undefined);
  }
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url || "/", "http://localhost").pathname;
  if (req.method === "GET" && path === "/health") return send(res, 200, { ok: true, service: "Mano AI Playwright Browser", version: 1 });
  if (req.method === "GET" && path === "/v1/status") {
    if (!authorized(req)) return send(res, 401, { error: "Unauthorized" });
    if (API_TOKEN.length < 32 || !ALLOWED_HOSTS.length) return send(res, 503, { ready: false, error: "BROWSER_API_TOKEN (32+ chars) and BROWSER_ALLOWED_HOSTS are required." });
    return send(res, 200, { ready: true, browser: "Chromium", allowedHostCount: ALLOWED_HOSTS.length });
  }
  if (req.method !== "POST" || path !== "/v1/workflow") return send(res, 404, { error: "Not found" });
  if (!authorized(req)) return send(res, 401, { error: "Unauthorized" });
  if (API_TOKEN.length < 32) return send(res, 503, { error: "BROWSER_API_TOKEN must contain at least 32 characters." });
  if (!ALLOWED_HOSTS.length) return send(res, 503, { error: "BROWSER_ALLOWED_HOSTS must contain explicitly approved domains." });

  try {
    const input = await readJson(req);
    let timer;
    const result = await Promise.race([
      runWorkflow(input),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Browser workflow exceeded 60 seconds.")), 60_000); })
    ]).finally(() => clearTimeout(timer));
    return send(res, 200, result);
  } catch (error) {
    const status = Number(error && error.status) || 400;
    return send(res, status, { success: false, error: String(error && error.message || "Browser workflow failed.").slice(0, 500) });
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log("Mano AI Browser Agent listening on " + PORT + "; allowlisted hosts: " + ALLOWED_HOSTS.length);
});

process.on("SIGTERM", async () => {
  server.close();
  if (browserPromise) await (await browserPromise).close().catch(() => undefined);
  process.exit(0);
});
