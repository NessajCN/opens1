import { InputBoxOptions, SecretStorage, commands, window } from "vscode";
import {
  S1URL,
  Credential,
  GUEST,
  FormHash,
  LoginForm,
} from "../types/S1types";
import { CookieJar, Cookie } from "tough-cookie";
import { Socket } from "socket.io-client";
import { ForumTitleProvider } from "../threads/ForumTitle";
import { fetchText } from "./fetcher";
import { log } from "./log";

export const checkCredential = async (secrets: SecretStorage) => {
  const username = await secrets.get("username");
  const password = await secrets.get("password");
  if (!username || !password) {
    return GUEST;
  }
  const credential: Credential = {
    username,
    password,
  };
  return credential;
};

export const loginPrompt = async () => {
  const userOption: InputBoxOptions = {
    title: "登录",
    prompt: "论坛账号:",
  };
  const passOption: InputBoxOptions = {
    title: "登录",
    prompt: "密码:",
    password: true,
  };
  const inputUser: string | undefined = await window.showInputBox(userOption);
  if (!inputUser) {
    return GUEST;
  }
  const inputPass: string | undefined = await window.showInputBox(passOption);
  if (!inputPass) {
    return GUEST;
  }
  const credential: Credential = {
    username: inputUser,
    password: inputPass,
  };
  return credential;
};

let lastAuthLog = 0;

export const checkAuth = async (cookieJar: CookieJar) => {
  const cookies: Cookie[] = await cookieJar.getCookies(S1URL.host);
  const keys: string[] = cookies.map((cookie: Cookie) => cookie.key);
  const check: boolean = keys.some((e) => /^[A-Za-z0-9]{4}_.+_auth$/.test(e));
  if (!check && Date.now() - lastAuthLog > 120000) {
    lastAuthLog = Date.now();
    log(`未找到认证 cookie（当前 cookie: ${keys.join(", ") || "空"}）。`);
  }
  commands.executeCommand("setContext", "opens1.authenticated", check);
  return check;
};

export const getFormHash = async (
  path: string,
  cookieJar: CookieJar,
): Promise<FormHash> => {
  const result = await fetchText(`${S1URL.host}${path}`, { cookieJar });
  const relogin: RegExp = /<div id="main_messaqge_(.+?)">/;
  const reform: RegExp =
    /<input type="hidden" name="formhash" value="(.+?)" \/>/;
  const malogin =
    path.includes("action=login") && result ? result.match(relogin) : null;
  const maform = result ? result.match(reform) : null;
  const formHash: FormHash = {
    loginhash: malogin ? malogin[1] : null,
    formhash: maform ? maform[1] : null,
  };
  return formHash;
};

const clearStoredCredentials = async (secrets: SecretStorage) => {
  await secrets.delete("username");
  await secrets.delete("password");
  commands.executeCommand("setContext", "opens1.authenticated", false);
};

export const logout = async (
  secrets: SecretStorage,
  cookieJar: CookieJar,
  socket: Socket,
) => {
  const { loginhash: _, formhash } = await getFormHash(
    `${S1URL.logoutPath}`,
    cookieJar,
  );
  const logoutURL: string = `${S1URL.host}${S1URL.logoutPath}&formhash=${formhash}`;
  await fetchText(logoutURL, { cookieJar });
  await clearStoredCredentials(secrets);
  socket.emit("signout");
};

export const login = async (
  secrets: SecretStorage,
  credential: Credential,
  cookieJar: CookieJar,
  socket: Socket,
) => {
  if (credential === GUEST) {
    await clearStoredCredentials(secrets);
    return false;
  }
  const { loginhash, formhash } = await getFormHash(
    `${S1URL.loginPath}`,
    cookieJar,
  );
  const loginURL: string = `${S1URL.host}${S1URL.loginPath}&loginsubmit=yes&loginhash=${loginhash}&inajax=1`;
  const loginform: LoginForm = {
    formhash: formhash || "",
    referer: S1URL.host,
    loginfield: credential.username,
    username: credential.username,
    password: credential.password,
    questionid: "0",
    answer: "",
    cookietime: 2592000,
  };
  await fetchText(loginURL, {
    cookieJar: cookieJar,
    method: "POST",
    form: loginform,
  });
  const auth = await checkAuth(cookieJar);
  if (auth) {
    await secrets.store("username", credential.username);
    await secrets.store("password", credential.password);
    socket.emit("identify", credential.username);
  } else {
    await clearStoredCredentials(secrets);
  }
  commands.executeCommand("setContext", "opens1.authenticated", auth);
  return auth;
};
