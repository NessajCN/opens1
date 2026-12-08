// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import { ExtensionContext, window } from "vscode";
import { ForumTitleProvider } from "./threads/ForumTitle";
import { Credential, GUEST } from "./types/S1types";
import { CookieJar } from "tough-cookie";
import { checkCredential, login } from "./libs/auth";
import ThreadProvider from "./threads/ThreadProvider";
import registerForum from "./libs/registerForum";
import { socketIOInit } from "./libs/webrtc";
import { MemberInfoProvider } from "./member/Members";
import { QuotedReplyProvider } from "./threads/QuotedReply";
import { disposeFetcher, initFetcher } from "./libs/fetcher";
import { disposeLog, log } from "./libs/log";

// this method is called when your extension is activated
// your extension is activated the very first time the command is executed
export async function activate(context: ExtensionContext) {
  initFetcher(context.globalStorageUri.fsPath);
  context.subscriptions.push({ dispose: () => void disposeFetcher() });
  context.subscriptions.push({ dispose: () => disposeLog() });

  const credential: Credential = await checkCredential(context.secrets);
  const cookieJar: CookieJar = new CookieJar();
  const stage1stProvider = new ForumTitleProvider(cookieJar, credential);
  const onlineUsers: Map<string, string> = new Map();
  const socket = await socketIOInit(stage1stProvider, onlineUsers);

  const threadProvider = new ThreadProvider(cookieJar);
  const memberInfoProvider = new MemberInfoProvider(cookieJar);
  const quotedReplyProvider = new QuotedReplyProvider();
  registerForum(
    context.subscriptions,
    context.secrets,
    stage1stProvider,
    cookieJar,
    threadProvider,
    memberInfoProvider,
    quotedReplyProvider,
    socket
  );

  if (credential !== GUEST) {
    // Run after registration so a pending human verification never blocks activation.
    void (async () => {
      try {
        const authenticated = await login(
          context.secrets,
          credential,
          cookieJar,
          socket
        );
        if (!authenticated) {
          log("自动登录未成功（认证 cookie 未识别）。");
          window.showWarningMessage(
            "OpenS1 自动登录未成功：可能是人机验证未通过或账号信息已失效。可在论坛侧栏手动登录重试。"
          );
        }
      } catch (error) {
        log(`自动登录异常: ${(error as Error).message}`);
        window.showWarningMessage(
          "OpenS1 自动登录失败：人机验证可能未通过或超时。详见输出面板 OpenS1，稍后可手动登录重试。"
        );
      }
    })();
  }
}

// this method is called when your extension is deactivated
export function deactivate() {}
