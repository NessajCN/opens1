import * as fs from "fs";
import * as http from "http";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import { spawn, ChildProcess } from "child_process";
import { window, workspace } from "vscode";
import { Cookie, CookieJar } from "tough-cookie";
import got from "got";
import { Browser, BrowserContext, Page, chromium } from "playwright-core";
import { S1URL } from "../types/S1types";
import { log, showLog } from "./log";

export interface FetchOptions {
  cookieJar: CookieJar;
  method?: "GET" | "POST";
  form?: object;
  headers?: Record<string, string>;
}

const VERIFY_CLEAR_TIMEOUT = 15000;
const MAX_VERIFY_ATTEMPTS = 3;
const RISK_URL = /aliyuncs\.com|aliyun|cloudauth|device\.saf|acw_|_waf|captcha/i;

let userDataDir: string | undefined;
let child: ChildProcess | undefined;
let browser: Browser | undefined;
let context: BrowserContext | undefined;
let browserMode = false;
let verifying: Promise<void> | undefined;
let verifyActive = false;

const instrumented = new WeakSet<Page>();
let bodyLogCount = 0;
let navigatedUrls = new Set<string>();

export function initFetcher(dataDir: string): void {
  userDataDir = dataDir;
}

export async function disposeFetcher(): Promise<void> {
  const currentBrowser = browser;
  const currentChild = child;
  browserMode = false;
  browser = undefined;
  context = undefined;
  child = undefined;
  if (currentBrowser) {
    try {
      await currentBrowser.close();
    } catch {
      // ignore
    }
  }
  if (currentChild) {
    try {
      currentChild.kill();
    } catch {
      // ignore
    }
  }
}

function isChallenge(body: string): boolean {
  return (
    body.includes("AliyunCaptcha") ||
    body.includes("aliyunCaptcha") ||
    body.includes("_waf_is_mobile") ||
    body.includes("验证您是真人")
  );
}

function compact(text: string, max = 300): string {
  const single = text.replace(/\s+/g, " ").trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function attachDiagnostics(page: Page): void {
  if (instrumented.has(page)) {
    return;
  }
  instrumented.add(page);

  page.on("console", (message) => {
    const text = message.text();
    if (RISK_URL.test(text) || /captcha|验证|risk/i.test(text)) {
      log(`[console.${message.type()}] ${compact(text, 200)}`);
    }
  });
  page.on("pageerror", (error) => {
    log(`[pageerror] ${compact(error.message, 200)}`);
  });
  page.on("requestfailed", (request) => {
    if (RISK_URL.test(request.url())) {
      log(
        `[requestfailed] ${request.method()} ${request.url()} ${
          request.failure()?.errorText ?? ""
        }`,
      );
    }
  });
  page.on("response", (response) => {
    const url = response.url();
    const status = response.status();
    if (!RISK_URL.test(url)) {
      if (
        verifyActive &&
        /stage1st\.com/.test(url) &&
        (status >= 400 || /member\.php|forum\.php|home\.php/.test(url))
      ) {
        log(`[verify ${status}] ${url}`);
        if (status >= 400 && bodyLogCount < 60) {
          bodyLogCount += 1;
          response
            .text()
            .then((text) => log(`[verify body ${status}] ${compact(text)}`))
            .catch(() => undefined);
        }
      }
      return;
    }
    log(`[response] ${status} ${url}`);
    const interesting = status >= 400 || /\/api\/|verify|captcha/i.test(url);
    if (!interesting || bodyLogCount >= 60) {
      return;
    }
    bodyLogCount += 1;
    response
      .text()
      .then((text) => log(`[body ${status}] ${compact(text)}`))
      .catch(() => undefined);
  });
  page.on("framenavigated", (frame) => {
    if (frame !== frame.page().mainFrame()) {
      return;
    }
    const url = frame.url();
    if (url.startsWith("edge://") || url.startsWith("chrome://")) {
      return;
    }
    if (navigatedUrls.has(url) || navigatedUrls.size >= 200) {
      return;
    }
    navigatedUrls.add(url);
    log(`[nav] ${url}`);
  });

  page
    .evaluate(() => ({
      ua: navigator.userAgent,
      webdriver: (navigator as { webdriver?: boolean }).webdriver,
    }))
    .then((info) => log(`页面环境: UA=${info.ua}, webdriver=${info.webdriver}`))
    .catch(() => undefined);
}

async function getFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForCdp(port: number, timeoutMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const attempt = () => {
      const request = http.get(
        { host: "127.0.0.1", port, path: "/json/version", timeout: 1000 },
        (response) => {
          response.resume();
          if (response.statusCode === 200) {
            resolve();
          } else {
            retry();
          }
        },
      );
      request.on("error", retry);
      request.on("timeout", () => {
        request.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() > deadline) {
        reject(new Error("CDP 端点未在限定时间内就绪"));
        return;
      }
      setTimeout(attempt, 300);
    };
    attempt();
  });
}

function resolveOnPath(command: string): string | undefined {
  const searchPath = process.env.PATH ?? "";
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, command);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function browserCandidates(): { edge: string[]; chrome: string[] } {
  if (process.platform === "win32") {
    const programFiles = process.env["ProgramFiles"] ?? "C:\\Program Files";
    const programFilesX86 =
      process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)";
    const localAppData = process.env["LOCALAPPDATA"] ?? "";
    return {
      edge: [
        path.join(programFilesX86, "Microsoft\\Edge\\Application\\msedge.exe"),
        path.join(programFiles, "Microsoft\\Edge\\Application\\msedge.exe"),
      ],
      chrome: [
        path.join(programFiles, "Google\\Chrome\\Application\\chrome.exe"),
        path.join(programFilesX86, "Google\\Chrome\\Application\\chrome.exe"),
        ...(localAppData
          ? [path.join(localAppData, "Google\\Chrome\\Application\\chrome.exe")]
          : []),
      ],
    };
  }
  if (process.platform === "darwin") {
    const homeApplications = path.join(os.homedir(), "Applications");
    return {
      edge: [
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        path.join(
          homeApplications,
          "Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        ),
      ],
      chrome: [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        path.join(
          homeApplications,
          "Google Chrome.app/Contents/MacOS/Google Chrome",
        ),
      ],
    };
  }
  const fromPath = (commands: string[]): string[] =>
    commands
      .map(resolveOnPath)
      .filter((exe): exe is string => typeof exe === "string");
  return {
    edge: [
      ...fromPath([
        "microsoft-edge",
        "microsoft-edge-stable",
        "microsoft-edge-dev",
      ]),
      "/opt/microsoft/msedge/msedge",
    ],
    chrome: [
      ...fromPath([
        "google-chrome",
        "google-chrome-stable",
        "chromium",
        "chromium-browser",
      ]),
      "/opt/google/chrome/chrome",
      "/snap/bin/chromium",
    ],
  };
}

function findBrowserExecutables(preference: string): string[] {
  const { edge, chrome } = browserCandidates();
  // Edge's tracking prevention blocks storage access for the Aliyun captcha
  // script (o.alicdn.com), so prefer Chrome unless Edge is explicitly chosen.
  const order =
    preference === "edge" ? [...edge, ...chrome] : [...chrome, ...edge];
  return [...new Set(order)].filter((exe) => fs.existsSync(exe));
}

function resetConnection(): void {
  browser = undefined;
  context = undefined;
  browserMode = false;
}

function browserArgs(port: number, profile: string): string[] {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-crash-restore-bubble",
    "--disable-sync",
    "--disable-blink-features=AutomationControlled",
    "--start-maximized",
  ];
}

async function launch(exe: string, profile: string): Promise<BrowserContext> {
  const port = await getFreePort();
  fs.mkdirSync(profile, { recursive: true });
  log(`启动浏览器: ${exe} (CDP ${port}, profile ${profile})`);
  const proc = spawn(exe, browserArgs(port, profile), { stdio: "ignore" });

  const earlyExit = new Promise<never>((_, reject) => {
    proc.once("error", (error) => reject(error));
    proc.once("exit", (code) =>
      reject(new Error(`浏览器进程提前退出 (code ${code})`)),
    );
  });
  earlyExit.catch(() => undefined);

  try {
    await Promise.race([waitForCdp(port, 20000), earlyExit]);
    const connected = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    const ctx = connected.contexts()[0];
    if (!ctx) {
      throw new Error("CDP 已连接，但没有可用的浏览器上下文");
    }
    child = proc;
    browser = connected;
    context = ctx;
    proc.once("exit", () => {
      if (child === proc) {
        child = undefined;
        resetConnection();
      }
    });
    connected.on("disconnected", () => {
      if (browser === connected) {
        resetConnection();
      }
    });
    log("已通过 CDP 连接到浏览器。");
    return ctx;
  } catch (error) {
    try {
      proc.kill();
    } catch {
      // ignore
    }
    throw error;
  }
}

async function ensureContext(): Promise<BrowserContext> {
  if (context) {
    return context;
  }
  if (!userDataDir) {
    throw new Error("OpenS1 fetcher has not been initialized.");
  }
  fs.mkdirSync(userDataDir, { recursive: true });

  const preference =
    workspace.getConfiguration("opens1").get<string>("browser") ?? "auto";
  const executables = findBrowserExecutables(preference);
  if (executables.length === 0) {
    throw new Error(
      "未找到 Microsoft Edge 或 Google Chrome，无法进行人机验证。",
    );
  }

  let lastError: unknown;
  for (const exe of executables) {
    const channel = /edge/i.test(exe) ? "edge" : "chrome";
    const profiles = [
      path.join(userDataDir, `browser-profile-${channel}`),
      path.join(os.tmpdir(), `opens1-${channel}-${process.pid}`),
    ];
    for (const profile of profiles) {
      try {
        return await launch(exe, profile);
      } catch (error) {
        lastError = error;
        log(`启动失败 (${exe} / ${profile}): ${(error as Error).message}`);
      }
    }
  }
  throw lastError ?? new Error("无法启动浏览器。");
}

async function ensurePage(): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await ensureContext();
  let page = ctx
    .pages()
    .find((p) => p.url().startsWith("https://stage1st.com"));
  if (!page) {
    page = ctx.pages()[0];
  }
  if (!page) {
    page = await ctx.newPage();
  }
  attachDiagnostics(page);
  if (!page.url().startsWith("https://stage1st.com")) {
    try {
      await page.goto(`${S1URL.host}/`, {
        waitUntil: "domcontentloaded",
        timeout: 60000,
      });
    } catch {
      // Leave navigation failures to the request retry below.
    }
  }
  return { ctx, page };
}

async function syncCookies(ctx: BrowserContext, jar: CookieJar): Promise<void> {
  const cookies = await ctx.cookies();
  for (const c of cookies) {
    if (!/(^|\.)stage1st\.com$/.test(c.domain)) {
      continue;
    }
    try {
      const cookie = new Cookie({
        key: c.name,
        value: c.value,
        domain: c.domain,
        path: c.path || "/",
        secure: c.secure,
        httpOnly: c.httpOnly,
        sameSite: c.sameSite
          ? (c.sameSite.toLowerCase() as "strict" | "lax" | "none")
          : undefined,
        expires:
          c.expires && c.expires > 0 ? new Date(c.expires * 1000) : "Infinity",
      });
      await jar.setCookie(cookie, `https://${c.domain.replace(/^\./, "")}/`);
    } catch {
      // Ignore cookies tough-cookie refuses to store.
    }
  }
}

async function probe(url: string, page: Page): Promise<string> {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { credentials: "include" });
    return await response.text();
  }, url);
}

interface VerifySession {
  proc: ChildProcess;
  port: number;
}

async function launchDetached(targetUrl: string): Promise<VerifySession> {
  if (!userDataDir) {
    throw new Error("OpenS1 fetcher has not been initialized.");
  }
  fs.mkdirSync(userDataDir, { recursive: true });
  const preference =
    workspace.getConfiguration("opens1").get<string>("browser") ?? "auto";
  const executables = findBrowserExecutables(preference);
  if (executables.length === 0) {
    throw new Error("未找到 Microsoft Edge 或 Google Chrome。");
  }

  let lastError: unknown;
  for (const exe of executables) {
    const channel = /edge/i.test(exe) ? "edge" : "chrome";
    const profiles = [
      path.join(userDataDir, `browser-profile-${channel}`),
      path.join(os.tmpdir(), `opens1-${channel}-${process.pid}`),
    ];
    for (const profile of profiles) {
      const port = await getFreePort();
      fs.mkdirSync(profile, { recursive: true });
      log(`打开浏览器等待人工验证: ${exe} (CDP ${port}, profile ${profile})`);
      // No CDP client is attached during the slide; Chrome only exposes the
      // port, so the captcha SDK sees a plain browser window.
      const proc = spawn(exe, [...browserArgs(port, profile), targetUrl], {
        stdio: "ignore",
      });
      const earlyExit = new Promise<never>((_, reject) => {
        proc.once("error", (error) => reject(error));
        proc.once("exit", (code) =>
          reject(new Error(`浏览器进程提前退出 (code ${code})`)),
        );
      });
      earlyExit.catch(() => undefined);
      try {
        await Promise.race([waitForCdp(port, 20000), earlyExit]);
        return { proc, port };
      } catch (error) {
        lastError = error;
        try {
          proc.kill();
        } catch {
          // ignore
        }
        log(`验证浏览器启动失败: ${(error as Error).message}`);
      }
    }
  }
  throw lastError ?? new Error("无法启动浏览器。");
}

async function attachSession(
  session: VerifySession,
): Promise<{ ctx: BrowserContext; page: Page }> {
  const connected = await chromium.connectOverCDP(
    `http://127.0.0.1:${session.port}`,
  );
  const ctx = connected.contexts()[0];
  if (!ctx) {
    await connected.close().catch(() => undefined);
    throw new Error("CDP 已连接，但没有可用的浏览器上下文");
  }
  let page = ctx
    .pages()
    .find((p) => p.url().startsWith("https://stage1st.com"));
  if (!page) {
    page = ctx.pages()[0];
  }
  if (!page) {
    page = await ctx.newPage();
  }
  attachDiagnostics(page);
  child = session.proc;
  browser = connected;
  context = ctx;
  session.proc.once("exit", () => {
    if (child === session.proc) {
      child = undefined;
      resetConnection();
    }
  });
  connected.on("disconnected", () => {
    if (browser === connected) {
      resetConnection();
    }
  });
  log(`已连接到验证浏览器，当前页面: ${page.url()}`);
  return { ctx, page };
}

async function closeSession(session: VerifySession): Promise<void> {
  if (browser) {
    try {
      await browser.close();
    } catch {
      // ignore
    }
  }
  if (child === session.proc) {
    child = undefined;
  }
  resetConnection();
  try {
    session.proc.kill();
  } catch {
    // ignore
  }
}

async function waitUntilClear(
  ctx: BrowserContext,
  page: Page,
  jar: CookieJar,
  targetUrl: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await syncCookies(ctx, jar);
      const body = await probe(targetUrl, page);
      if (!isChallenge(body)) {
        return true;
      }
    } catch (error) {
      log(`验证探测异常: ${(error as Error).message}`);
    }
    await page.waitForTimeout(500);
  }
  return false;
}

function verify(jar: CookieJar, targetUrl: string): Promise<void> {
  if (verifying) {
    return verifying;
  }
  verifying = (async () => {
    showLog(true);
    log(
      `检测到 S1 人机验证，将以普通浏览器窗口（验证期间不连接调试端口）打开: ${targetUrl}`,
    );

    for (let attempt = 1; attempt <= MAX_VERIFY_ATTEMPTS; attempt++) {
      const session = await launchDetached(targetUrl);
      const choice = await window.showInformationMessage(
        `已打开浏览器，请在窗口中完成滑块验证（第 ${attempt}/${MAX_VERIFY_ATTEMPTS} 次）。若窗口提示“验证失败请刷新”，可在该窗口内刷新后重试。通过后点击下方按钮继续。`,
        { modal: true },
        "已完成验证",
        "取消",
      );
      if (choice !== "已完成验证") {
        await closeSession(session);
        throw new Error("Human verification cancelled");
      }

      verifyActive = true;
      try {
        const { ctx, page } = await attachSession(session);
        const cleared = await waitUntilClear(
          ctx,
          page,
          jar,
          targetUrl,
          VERIFY_CLEAR_TIMEOUT,
        );
        if (cleared) {
          browserMode = true;
          const cookieNames = (await jar.getCookies(S1URL.host)).map(
            (c) => c.key,
          );
          log(
            `人机验证已通过，改用浏览器会话。cookie: ${cookieNames.join(", ")}`,
          );
          return;
        }
        log(`第 ${attempt} 次验证后探测仍返回验证页。`);
      } catch (error) {
        log(`验证后连接/探测失败: ${(error as Error).message}`);
      } finally {
        verifyActive = false;
      }

      await closeSession(session);
      if (attempt < MAX_VERIFY_ATTEMPTS) {
        void window.showWarningMessage(
          `第 ${attempt} 次验证未通过，将重新打开浏览器窗口，请再试一次。`,
        );
      }
    }

    log("人机验证连续失败。");
    showLog(false);
    throw new Error("Human verification failed");
  })().finally(() => {
    verifying = undefined;
  });
  return verifying;
}

function cleanForm(form?: object): Record<string, string> | undefined {
  if (!form) {
    return undefined;
  }
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(form)) {
    if (value === undefined || value === null) {
      continue;
    }
    cleaned[key] = String(value);
  }
  return cleaned;
}

async function doBrowserFetch(
  url: string,
  opts: FetchOptions,
): Promise<string> {
  const { ctx, page } = await ensurePage();
  const method = opts.method ?? "GET";
  const form = method === "POST" ? cleanForm(opts.form) : undefined;
  const body = await page.evaluate(
    async ({ target, method, form }) => {
      const init: RequestInit = { method, credentials: "include" };
      if (form) {
        init.body = new URLSearchParams(form).toString();
        init.headers = {
          "Content-Type": "application/x-www-form-urlencoded",
        };
      }
      const response = await fetch(target, init);
      return await response.text();
    },
    { target: url, method, form },
  );
  await syncCookies(ctx, opts.cookieJar);
  return body;
}

async function browserFetch(url: string, opts: FetchOptions): Promise<string> {
  try {
    return await doBrowserFetch(url, opts);
  } catch (error) {
    // The user may have closed the verification window; relaunch and retry once.
    log(`浏览器请求失败，重新连接: ${(error as Error).message}`);
    resetConnection();
    return await doBrowserFetch(url, opts);
  }
}

export async function fetchText(
  url: string,
  opts: FetchOptions,
): Promise<string> {
  if (!browserMode) {
    try {
      const body = await got(url, {
        cookieJar: opts.cookieJar,
        method: opts.method ?? "GET",
        form: opts.form as Record<string, string> | undefined,
        headers: opts.headers,
        throwHttpErrors: false,
      }).text();
      if (!isChallenge(body)) {
        return body;
      }
      log(`HTTP 请求命中人机验证页: ${url}`);
    } catch (error) {
      // Fall through to the browser path, which can also recover from TLS issues.
      log(`HTTP 请求失败，改走浏览器: ${(error as Error).message}`);
    }
    await verify(opts.cookieJar, url);
  }

  let body = await browserFetch(url, opts);
  if (isChallenge(body)) {
    log(`浏览器请求仍返回验证页，再次等待人工验证: ${url}`);
    await verify(opts.cookieJar, url);
    body = await browserFetch(url, opts);
  }
  return body;
}
