export interface BoardRespondPermissionInput {
  readonly workspaceId: string;
  readonly agentId: string;
  readonly requestId: string;
  readonly behavior: "allow" | "deny";
  readonly expectedLabel?: string;
  readonly expectedDescription?: string;
  readonly message?: string;
}

export interface BoardRespondPermissionOutput {
  readonly ok: boolean;
  readonly issue?: "stale" | "sessionMissing" | "actionFailed";
  readonly error?: string | null;
}

export type BoardRespondPermissionRpcFn = (
  input: BoardRespondPermissionInput,
) => Promise<BoardRespondPermissionOutput>;

export type PermissionRespondOutcome =
  | { readonly ok: true; readonly usedFallback: boolean }
  | {
      readonly ok: false;
      readonly issue: "stale" | "sessionMissing" | "actionFailed";
      readonly error: string | null;
      readonly usedFallback: boolean;
    };

export interface RespondPermissionViaBoardRpcOptions {
  readonly rpc?: BoardRespondPermissionRpcFn | null;
  readonly input: BoardRespondPermissionInput;
  readonly fallbackDirect?: () => Promise<boolean>;
}

const UNREGISTERED_RPC_CODE_RE =
  /^(?:method[_ -]?not[_ -]?found|unknown[_ -]?(?:rpc|method|handler)|unregistered[_ -]?(?:rpc|method|handler)|rpc[_ -]?(?:not[_ -]?found|unregistered|missing)|no[_ -]?handler)$/i;

const UNREGISTERED_RPC_MESSAGE_RE =
  /\b(?:rpc|method|handler)\b.*\b(?:not found|not registered|unknown|unregistered|missing)\b|\b(?:unknown|unregistered)\s+(?:rpc|method|handler)\b|\bno handler\b/i;

/**
 * Narrowly detects errors thrown specifically because the host has not registered
 * the `matter.board.respond-permission` RPC handler.
 *
 * Business-level `"not_found"` / `"permission not found"` errors MUST return `false`
 * so callers never bypass server-side validation by falling back to direct writes.
 */
export function isUnregisteredPermissionRpcError(error: unknown): boolean {
  if (!error) return false;
  if (typeof error === "object" && "code" in error) {
    const rawCode = String((error as { code?: unknown }).code ?? "").trim();
    if (rawCode && UNREGISTERED_RPC_CODE_RE.test(rawCode)) {
      return true;
    }
  }
  const msg = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  return Boolean(msg && UNREGISTERED_RPC_MESSAGE_RE.test(msg));
}

/**
 * Shared permission response helper used across Matter Board, Subagent Tree, and Global Inbox.
 *
 * Only falls back to `fallbackDirect` when `rpc` is unavailable or throws an error matching
 * `isUnregisteredPermissionRpcError`. Server-rejected `{ ok: false, issue }` results or
 * business errors never trigger a direct fallback write.
 */
export async function respondPermissionViaBoardRpc(
  options: RespondPermissionViaBoardRpcOptions,
): Promise<PermissionRespondOutcome> {
  const { rpc, input, fallbackDirect } = options;
  let shouldFallback = typeof rpc !== "function";

  if (!shouldFallback && rpc) {
    try {
      const result = await rpc(input);
      if (result?.ok) {
        return { ok: true, usedFallback: false };
      }
      const issue =
        result?.issue === "stale" || result?.issue === "sessionMissing"
          ? result.issue
          : "actionFailed";
      const error =
        typeof result?.error === "string" && result.error.trim().length > 0
          ? result.error
          : null;
      return { ok: false, issue, error, usedFallback: false };
    } catch (error) {
      if (isUnregisteredPermissionRpcError(error)) {
        shouldFallback = true;
      } else {
        return { ok: false, issue: "actionFailed", error: null, usedFallback: false };
      }
    }
  }

  if (shouldFallback && typeof fallbackDirect === "function") {
    try {
      const confirmed = await fallbackDirect();
      if (confirmed) {
        return { ok: true, usedFallback: true };
      }
      return { ok: false, issue: "actionFailed", error: null, usedFallback: true };
    } catch {
      return { ok: false, issue: "actionFailed", error: null, usedFallback: true };
    }
  }

  return { ok: false, issue: "actionFailed", error: null, usedFallback: false };
}
