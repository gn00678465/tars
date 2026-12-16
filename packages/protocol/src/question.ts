import { z } from "zod";
import { id } from "./envelope.ts";

/**
 * A structured question card (M5-D15): the model's ask_owner, checked by the local end before it
 * is sent, so these limits only bound the message. The local end's own rules live in
 * src/features/agent/question.ts.
 */
export const QUESTION_TITLE_CHARS = 24;
export const QUESTION_TEXT_CHARS = 200;
export const QUESTION_LABEL_CHARS = 60;
export const QUESTION_DESCRIPTION_CHARS = 120;
export const QUESTIONS = 3;
export const QUESTION_OPTIONS = 4;
/** A written answer, in characters. */
export const QUESTION_ANSWER_CHARS = 500;

export const wireQuestionItem = z.strictObject({
  question: z.string().min(1).max(QUESTION_TEXT_CHARS),
  multiple: z.boolean().optional(),
  options: z
    .array(
      z.strictObject({
        label: z.string().min(1).max(QUESTION_LABEL_CHARS),
        description: z.string().max(QUESTION_DESCRIPTION_CHARS).optional(),
        recommended: z.boolean().optional(),
      }),
    )
    .min(2)
    .max(QUESTION_OPTIONS),
});

/** A pending question as every page gets it; callId is its ask_owner tool_call. */
export const wireQuestion = z.strictObject({
  questionId: id,
  conv: id,
  callId: id,
  title: z.string().min(1).max(QUESTION_TITLE_CHARS),
  questions: z.array(wireQuestionItem).min(1).max(QUESTIONS),
  expiresAt: z.number(),
});

/** One question's answer: chosen options by index, the owner's own words, or skipped. */
export const questionAnswer = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("choice"),
    choices: z
      .array(
        z
          .number()
          .int()
          .min(0)
          .max(QUESTION_OPTIONS - 1),
      )
      .min(1)
      .max(QUESTION_OPTIONS),
  }),
  z.strictObject({ kind: z.literal("text"), text: z.string().min(1).max(QUESTION_ANSWER_CHARS) }),
  z.strictObject({ kind: z.literal("skip") }),
]);

export const questionAnswerRequest = z.strictObject({
  questionId: id,
  answers: z.array(questionAnswer).min(1).max(QUESTIONS),
});

export const QUESTION_STATES = ["answered", "expired", "cancelled"] as const;

export type WireQuestion = z.infer<typeof wireQuestion>;
export type QuestionAnswer = z.infer<typeof questionAnswer>;
