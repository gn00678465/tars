import type { ProviderStreams, SimpleStreamOptions } from "@earendil-works/pi-ai";

interface Item {
  readonly type?: string;
  readonly role?: string;
  readonly id?: string;
  readonly encrypted_content?: string | null;
}
interface Params {
  readonly input?: readonly Item[];
  readonly reasoning?: { readonly summary?: unknown };
}

/**
 * OpenAI keeps nothing of a tars request (store: false). It refuses a reasoning item sent back
 * without its encrypted content, which pi-ai asks for only with an effort, and an output item sent
 * back by id without the reasoning before it, which guardApi may have removed. Without an id such
 * an item stands on its own.
 */
export function replayable(input: readonly Item[]): Item[] {
  let reasoned = false;
  return input.flatMap((item) => {
    if (item.type === "reasoning") {
      reasoned = typeof item.encrypted_content === "string";
      return reasoned ? [item] : [];
    }
    if (item.type !== "function_call" && item.role !== "assistant") {
      reasoned = false;
      return [item];
    }
    if (reasoned) return [item];
    const { id: _, ...rest } = item;
    return [rest];
  });
}

/** An OpenAI account that is not verified is refused a reasoning summary, which tars never shows. */
function adjusted(params: Params): Params {
  const { summary: _, ...reasoning } = params.reasoning ?? {};
  return {
    ...params,
    ...(params.input === undefined ? {} : { input: replayable(params.input) }),
    ...(params.reasoning === undefined ? {} : { reasoning }),
  };
}

export function openaiPayload(api: ProviderStreams): ProviderStreams {
  const hooked = (options: SimpleStreamOptions | undefined): SimpleStreamOptions => ({
    ...options,
    onPayload: async (params, model) =>
      adjusted(((await options?.onPayload?.(params, model)) ?? params) as Params),
  });
  return {
    stream: (model, context, options) => api.stream(model, context, hooked(options)),
    streamSimple: (model, context, options) => api.streamSimple(model, context, hooked(options)),
  };
}
