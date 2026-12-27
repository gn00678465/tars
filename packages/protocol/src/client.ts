import { z } from "zod";
import {
  byokKeyDelete,
  byokKeySet,
  byokModelsRefresh,
  byokModelsSave,
  byokProviderSave,
} from "./byok.ts";
import { envelope, id, inConv } from "./envelope.ts";
import {
  COMPACT_FOCUS_CHARS,
  DATA_KEYS,
  PENDING_IDS,
  TEXT_BYTES,
  UI_CHOICES,
  UI_KEY,
  UI_VALUE,
} from "./limits.ts";
import { mcpAdd, mcpServerRequest, mcpSignInComplete, mcpToolPolicy } from "./plugin.ts";
import { questionAnswerRequest } from "./question.ts";
import { scriptDecideRequest, scriptReviewRequest, scriptStateRequest } from "./script.ts";
import { voiceAudio, voiceStart, voiceStop } from "./voice.ts";
import { toolInputRequest, wireEffort, wireModelRef } from "./wire.ts";
import { WIKI_PATH, wikiSearchRequest, wikiSourceRequest } from "./wiki.ts";

const empty = z.strictObject({});

/**
 * What an A2UI form's button sends back: its action's context, each value bound to a field. Only
 * strings and lists of them, as the basic catalog's inputs give; the local end checks each one
 * again, so this only keeps the message small.
 */
export const uiContext = z
  .record(
    z.string().min(1).max(UI_KEY),
    z.union([z.string().max(UI_VALUE), z.array(z.string().max(UI_VALUE)).max(UI_CHOICES)]),
  )
  .refine((c) => Object.keys(c).length <= DATA_KEYS, "too many keys");

export type UiContext = z.infer<typeof uiContext>;

/** What a browser sends. */
export const clientMessage = z.discriminatedUnion("kind", [
  /** pending: the cards the page shows waiting, for the local end to say how each ended. */
  envelope("hello", z.strictObject({ pending: z.array(id).max(PENDING_IDS).optional() })),
  envelope("conv.list", empty),
  inConv("conv.open", z.strictObject({ before: z.number().int().positive().optional() })),
  /**
   * No conv: a new conversation. The text's byte limit is checked by parseClient.
   *
   * model and fork are only for a new conversation (no conv): model picks its model instead of
   * [chat]'s default; fork starts it from that conversation's reply at Pi entry `entry`, or its
   * last complete one without it, as the terminal's /model does, so fork needs model. Optional:
   * a local end older than them refuses a turn.submit that has one (strictObject), so the page
   * offers them only after models.result came. The page can then go out before the local end is
   * updated, which status's optional fields need (see wireStatus).
   *
   * effort is the level from this turn on, as the terminal's /effort: kept on the conversation.
   * It must be one the model takes. Optional and offered only when models.result lists levels,
   * for the same reason.
   */
  envelope(
    "turn.submit",
    z
      .strictObject({
        requestId: id,
        text: z.string().min(1).max(TEXT_BYTES),
        model: wireModelRef.optional(),
        fork: z
          .strictObject({ conv: id, entry: z.number().int().nonnegative().optional() })
          .optional(),
        effort: wireEffort.optional(),
        /**
         * Full access for the conversation this turn starts (M5-D2): only a new one, a fork
         * included, and only for it; never a default. Offered only when status has access.
         */
        fullAccess: z.literal(true).optional(),
      })
      .refine((p) => p.fork === undefined || p.model !== undefined, "fork needs model"),
  ).refine(
    (m) => m.conv === undefined || m.p.fullAccess === undefined,
    "fullAccess needs a new conversation",
  ),
  inConv("turn.abort", empty),
  /**
   * An A2UI form sent from the page: callId is its ui_show tool_call. Only the context goes: the
   * action's name and the form are what the local end stored, not what the browser says. Taken
   * as turn.submit is, with the same requestId resending. A local end older than it answers
   * bad_message, and none sends ui_show before it takes this.
   */
  inConv("ui.submit", z.strictObject({ requestId: id, callId: id, context: uiContext })),
  /**
   * Archives the conversation, or with archived false takes back the one this connection archived
   * last: the local end refuses any other (not_allowed). A local end older than it answers
   * bad_message, so the page offers it only when status says archive.
   */
  inConv("conv.archive", z.strictObject({ archived: z.boolean() })),
  /**
   * Compacts the conversation now, as the terminal's /compact: a model request that is billed
   * and goes through the same budget and the same one-at-a-time as a turn; turn.abort stops it.
   */
  inConv(
    "conv.compact",
    z.strictObject({ focus: z.string().min(1).max(COMPACT_FOCUS_CHARS).optional() }),
  ),
  envelope(
    "approval.decide",
    z
      .strictObject({
        approvalId: id,
        decision: z.enum(["approved", "denied"]),
        hash: z.string().length(64),
        /**
         * Approve this one and, in this conversation, the same script version and subcommand, or
         * the same MCP server, tool and definitions, from now on (M5-D9). Only with approved; the
         * local end decides whether the card may take it.
         */
        scope: z.literal("conversation").optional(),
      })
      .refine((p) => p.scope === undefined || p.decision === "approved", "scope needs approved"),
  ),
  /**
   * Full access for an existing conversation, on or off (M5-D2); answered by ack and a
   * conv.access to every page. Offered only when status has access.
   */
  inConv("conv.access.set", z.strictObject({ full: z.boolean() })),
  /** Takes back one of the conversation's allow-for-this-conversation rules, or all of them. */
  inConv("conv.allow.revoke", z.strictObject({ ruleId: z.union([id, z.literal("all")]) })),
  /** The owner's answers to a question card (M5-D15), one per question in order. */
  envelope("question.answer", questionAnswerRequest),
  /**
   * The page's waiting cards past hello.pending's room: the local end sends how each ended that
   * has, then ack. Sent in turn, the next after the ack; only when status has access.
   */
  envelope("pending.check", z.strictObject({ ids: z.array(id).min(1).max(PENDING_IDS) })),
  /**
   * Voice input (voice.ts). voice.start opens a session, answered by voice.ready, voice.text and
   * voice.end with re = its id, or a nack (busy: this connection has one); conv is where the page
   * was, for the books only. voice.audio and voice.stop name the session by that id; voice.audio
   * is never answered.
   */
  envelope("voice.start", voiceStart),
  envelope("voice.audio", voiceAudio),
  envelope("voice.stop", voiceStop),
  /**
   * Switches the page's approval mode (M5 story 3), one for every device; the local end keeps it
   * and says it in status. A local end older than it answers bad_message, so the page offers the
   * switch only when status has approvalMode.
   */
  envelope("approval.mode", z.strictObject({ mode: z.enum(["manual", "auto"]) })),
  envelope("status.get", empty),
  /** The models a new conversation can be started on; answered by models.result. */
  envelope("models.get", empty),
  /**
   * The knowledge base, read only (wiki.ts). A local end older than these answers bad_message:
   * the page offers the knowledge base only after wiki.status.result came.
   */
  envelope("wiki.status", empty),
  envelope("wiki.list", empty),
  envelope("wiki.page", z.strictObject({ path: z.string().regex(WIKI_PATH) })),
  envelope("wiki.search", wikiSearchRequest),
  envelope("wiki.source", wikiSourceRequest),
  /**
   * The Plugin page (plugin.ts). A local end older than these answers bad_message: the page
   * offers the Plugin page only after plugin.list.result came.
   */
  envelope("plugin.list", empty),
  envelope("mcp.list", empty),
  envelope("mcp.add", mcpAdd),
  envelope("mcp.signin.start", mcpServerRequest),
  envelope("mcp.signin.complete", mcpSignInComplete),
  envelope("mcp.reconnect", mcpServerRequest),
  envelope("mcp.refresh", mcpServerRequest),
  envelope("mcp.unlink", mcpServerRequest),
  envelope("mcp.remove", mcpServerRequest),
  /** One server's pinned tools and the owner's setting for each. */
  envelope("mcp.tools", mcpServerRequest),
  envelope("mcp.tool.policy", mcpToolPolicy),
  /**
   * Gate 3 from the page (script.ts): the submissions waiting, one's review text, the owner's
   * decision, and what became of a decision whose answer was lost. A local end older than these
   * answers bad_message: the page offers them only when status has scriptsAwaiting.
   */
  envelope("script.pending", empty),
  envelope("script.review", scriptReviewRequest),
  envelope("script.decide", scriptDecideRequest),
  envelope("script.state", scriptStateRequest),
  /**
   * What a drawn call draws: a ui_show screen with its data filled in, or the whole input of a
   * chart_show or dashboard_show call from before ui_show drew screens. A local end older than it
   * answers bad_message, and the page says it cannot draw that call.
   */
  inConv("tool.input", toolInputRequest),
  /**
   * Model providers, their keys, models and aliases (byok.ts), answered by byok.result,
   * byok.seal.result or byok.done.
   */
  envelope("byok.get", empty),
  envelope("byok.seal", empty),
  envelope("byok.key.set", byokKeySet),
  envelope("byok.key.delete", byokKeyDelete),
  envelope("byok.models.refresh", byokModelsRefresh),
  envelope("byok.models.save", byokModelsSave),
  envelope("byok.provider.save", byokProviderSave),
]);

export type ClientMessage = z.infer<typeof clientMessage>;
export type ClientKind = ClientMessage["kind"];
