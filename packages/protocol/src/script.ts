import { z } from "zod";
import { PARTED_BYTES, partCount } from "./part.ts";

// Gate 3 (入庫核可) from the page. The local end renders the review text the owner's terminal
// shows; the page shows it as text and confirms with the digest that came with it and the name
// the owner typed. Only a browser connection whose Access login the local end checked sends
// these: no model, tool or form reaches them.

/** A script's name as the local end's SLUG allows, bounded. */
export const SCRIPT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The review text as JSON encodes it, in bytes: a longer one is reviewed in the terminal. */
export const SCRIPT_REVIEW_BYTES = PARTED_BYTES;
export const SCRIPT_PENDING = 100;
export const SCRIPT_SUMMARY = 200;
export const SCRIPT_MESSAGE = 500;
export const SCRIPT_TYPED = 128;

const name = z.string().regex(SCRIPT_NAME);
const version = z.string().regex(/^[0-9a-f]{16}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const message = z.string().max(SCRIPT_MESSAGE);
/**
 * One decision the page sent, named by the page so that it can ask about it when the answer is
 * lost: crypto.randomUUID(), so another page cannot guess it. It also names a file on the local end.
 */
export const SCRIPT_ACTION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const action = z.string().regex(SCRIPT_ACTION);

export const scriptReviewRequest = z.strictObject({ name });

/** Read only: what became of one decision, for a page that lost its answer. */
export const scriptStateRequest = z.strictObject({ name, action });

/** Sent again with the same action, a decision is not made twice: the first one's outcome comes back. */
export const scriptDecideRequest = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("approve"),
    name,
    action,
    digest,
    typed: z.string().max(SCRIPT_TYPED),
  }),
  z.strictObject({ decision: z.literal("decline"), name, action }),
]);

export const scriptPendingResult = z.strictObject({
  scripts: z
    .array(
      z.strictObject({
        name,
        summary: z.string().max(SCRIPT_SUMMARY),
        version,
        /** awaiting-review: gate 2's report is not attached yet; it can still be decided. */
        state: z.enum(["awaiting-review", "awaiting-approve"]),
      }),
    )
    .max(SCRIPT_PENDING),
  /** Submissions that fail their checks; the terminal's tars script list names them. */
  broken: z.number().int().nonnegative(),
});

export const scriptReviewResult = z.strictObject({
  name,
  review: z.discriminatedUnion("kind", [
    /** The text follows in `parts` text.part messages (part.ts). */
    z.strictObject({ kind: z.literal("ready"), version, digest, parts: partCount }),
    /** An earlier approval of the same bytes; the local end finished it. */
    z.strictObject({ kind: z.literal("already-approved"), version }),
    z.strictObject({ kind: z.literal("too-large"), bytes: z.number().int().positive() }),
    z.strictObject({ kind: z.literal("refused"), message }),
  ]),
});

/** Outcomes that installed nothing. */
const notApproved = [
  /** Nothing changed: the submission is still pending. */
  z.strictObject({ kind: z.literal("declined"), reason: z.enum(["declined", "name_mismatch"]) }),
  /** What the page showed is no longer what is submitted, or what surrounds it moved. */
  z.strictObject({ kind: z.literal("changed") }),
  /** This connection showed no review of it, or too long ago. */
  z.strictObject({ kind: z.literal("expired") }),
  z.strictObject({ kind: z.literal("refused"), message }),
] as const;

const scriptDecideOutcome = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("approved"),
    version,
    /** The version was already in the library: going back to it. */
    reused: z.boolean(),
    /** newer: another submission came meanwhile and waits for its own decision. */
    pending: z.enum(["removed", "newer", "stuck"]),
  }),
  z.strictObject({
    kind: z.literal("already-approved"),
    version,
    pending: z.enum(["removed", "newer"]),
  }),
  ...notApproved,
  /** The local end received this action before: script.state says what became of it. */
  z.strictObject({ kind: z.literal("repeated") }),
]);

/**
 * A decision that installed nothing, as the local end keeps it. interrupted: tars serve stopped
 * before it finished, and it did not make a version current.
 */
export const scriptNotApproved = z.discriminatedUnion("kind", [
  ...notApproved,
  z.strictObject({ kind: z.literal("interrupted") }),
]);

export const scriptDecideResult = z.strictObject({ name, outcome: scriptDecideOutcome });

export const scriptStateResult = z.strictObject({
  name,
  state: z.discriminatedUnion("kind", [
    /** The decision still runs on the local end; ask again later. */
    z.strictObject({ kind: z.literal("approving") }),
    /** The local end never received this decision. */
    z.strictObject({ kind: z.literal("unknown") }),
    /** It put `version` in the library, or found it there; current: the library's version now. */
    z.strictObject({ kind: z.literal("approved"), version, current: version.nullable() }),
    z.strictObject({ kind: z.literal("not-approved"), outcome: scriptNotApproved }),
  ]),
});

export type ScriptPendingResult = z.infer<typeof scriptPendingResult>;
export type ScriptReview = z.infer<typeof scriptReviewResult>["review"];
export type ScriptDecideOutcome = z.infer<typeof scriptDecideResult>["outcome"];
export type ScriptNotApproved = z.infer<typeof scriptNotApproved>;
export type ScriptState = z.infer<typeof scriptStateResult>["state"];
