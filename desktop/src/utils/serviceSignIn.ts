import { invoke, isTauri } from "@tauri-apps/api/core";
import { cancelServiceAuth, completeServiceAuth, startServiceAuth, type StreamingProvider } from "../api/server";
import { serverConnectionSignal } from "../api/serverConnection";
import { localServerAction } from "../api/localServer";
import { loginRedirect } from "./serviceLogin";
import { provider as describe, type ProviderLogin } from "./providers";

type AuthTransport = {
  start: typeof startServiceAuth;
  complete: (provider: StreamingProvider, callbackUrl: string, attemptId: string, signal?: AbortSignal) => Promise<void>;
  cancel: typeof cancelServiceAuth;
};
const selectedServer: AuthTransport = { start: startServiceAuth, complete: completeServiceAuth, cancel: cancelServiceAuth };
export const localServiceAuth: AuthTransport = {
  start: provider => localServerAction({ type: "sign-in", provider }),
  complete: (provider, callbackUrl, attemptId) => localServerAction({ type: "complete-sign-in", provider, callbackUrl, attemptId }),
  cancel: (provider, attemptId) => localServerAction({ type: "cancel-sign-in", provider, attemptId }),
};

/** Keep one browser attempt bound to the server selected when sign-in started. */
export async function signInService(provider: StreamingProvider, signal: AbortSignal, onManualCallback?: (submit: ((url: string) => Promise<void>) | null) => void, transport: AuthTransport = selectedServer, login: ProviderLogin | undefined = describe(provider)?.login): Promise<void> {
  if (!isTauri()) throw new Error("Sign in to services from the Ambra desktop app.");
  const connection = transport === selectedServer ? serverConnectionSignal() : undefined;
  const operation = connection ? AbortSignal.any([signal, connection]) : signal;
  operation.throwIfAborted();
  const result = await transport.start(provider, operation);
  if (operation.aborted && result.attemptId && !connection?.aborted) {
    await transport.cancel(provider, result.attemptId, connection).catch(() => {});
  }
  operation.throwIfAborted();
  if (result.status === "connected") return;
  if (!result.loginUrl || !result.attemptId) throw new Error("Update the Ambra server to use automatic sign-in.");
  loginRedirect(result.loginUrl, login);
  const attemptId = result.attemptId;
  const cancel = () => {
    void invoke("cancel_service_login", { attemptId }).catch(() => {});
  };
  operation.addEventListener("abort", cancel, { once: true });
  try {
    operation.throwIfAborted();
    const browser = invoke<string>("open_service_login", { loginUrl: result.loginUrl, attemptId, pages: login?.pages ?? [], redirects: login?.redirects ?? [] });
    if (login?.manualCallback) onManualCallback?.(url => invoke("submit_service_login", { attemptId, callbackUrl: url }));
    const callbackUrl = await browser;
    operation.throwIfAborted();
    if (new URL(callbackUrl).searchParams.has("error")) throw new Error("Service sign-in was declined.");
    await transport.complete(provider, callbackUrl, attemptId, operation);
    operation.throwIfAborted();
  } catch (error) {
    cancel();
    // Never send a late callback or cancellation to a newly selected server.
    if (!connection?.aborted) await transport.cancel(provider, attemptId, connection).catch(() => {});
    throw error;
  } finally {
    onManualCallback?.(null);
    operation.removeEventListener("abort", cancel);
  }
}
