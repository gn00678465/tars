import { z } from "zod";

// Gate 3 (入庫核可) from the page. The local end renders the review text the owner's terminal
// shows; the page shows it as text and confirms with the digest that came with it and the name
// the owner typed. Only a browser connection whose Access login the local end checked sends
// these: no model, tool or form reaches them.

/** A script's name as the local end's SLUG allows, bounded. */
export const SCRIPT_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The review text as JSON encodes it, in bytes: a longer one is reviewed in the terminal. */
export const SCRIPT_REVIEW_BYTES = 200_000;
export const SCRIPT_PENDING = 100;
export const SCRIPT_SUMMARY = 200;
export const SCRIPT_MESSAGE = 500;
export const SCRIPT_TYPED = 128;

const name = z.string().regex(SCRIPT_NAME);
const version = z.string().regex(/^[0-9a-f]{16}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const message = z.string().max(SCRIPT_MESSAGE);

export const scriptReviewRequest = z.strictObject({ name });

/**
 * Read only: what the local end holds of one script now, for a page that lost a decision's
 * answer. version: the one the page decided on.
 */
export const scriptStateRequest = z.strictObject({ name, version });

export const scriptDecideRequest = z.discriminatedUnion("decision", [
  z.strictObject({
    decision: z.literal("approve"),
    name,
    digest,
    typed: z.string().max(SCRIPT_TYPED),
  }),
  z.strictObject({ decision: z.literal("decline"), name }),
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
    z.strictObject({
      kind: z.literal("ready"),
      version,
      digest,
      text: z.string().max(SCRIPT_REVIEW_BYTES),
    }),
    /** An earlier approval of the same bytes; the local end finished it. */
    z.strictObject({ kind: z.literal("already-approved"), version }),
    z.strictObject({ kind: z.literal("too-large"), bytes: z.number().int().positive() }),
    z.strictObject({ kind: z.literal("refused"), message }),
  ]),
});

export const scriptDecideResult = z.strictObject({
  name,
  outcome: z.discriminatedUnion("kind", [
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
    /** Nothing changed: the submission is still pending. */
    z.strictObject({ kind: z.literal("declined"), reason: z.enum(["declined", "name_mismatch"]) }),
    /** What the page showed is no longer what is submitted, or what surrounds it moved. */
    z.strictObject({ kind: z.literal("changed") }),
    /** This connection showed no review of it, or too long ago. */
    z.strictObject({ kind: z.literal("expired") }),
    z.strictObject({ kind: z.literal("refused"), message }),
  ]),
});

export const scriptStateResult = z.strictObject({
  name,
  state: z.discriminatedUnion("kind", [
    /** An approval of it runs on the local end; ask again later. */
    z.strictObject({ kind: z.literal("approving") }),
    /**
     * The library's current version and the submission waiting; null: none. installed: the
     * library holds the version asked about as an approval left it, though another may be current.
     */
    z.strictObject({
      kind: z.literal("idle"),
      current: version.nullable(),
      pending: version.nullable(),
      installed: z.boolean(),
    }),
  ]),
});

export type ScriptPendingResult = z.infer<typeof scriptPendingResult>;
export type ScriptReview = z.infer<typeof scriptReviewResult>["review"];
export type ScriptDecideOutcome = z.infer<typeof scriptDecideResult>["outcome"];
export type ScriptState = z.infer<typeof scriptStateResult>["state"];
