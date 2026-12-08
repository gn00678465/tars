import { z } from "zod";
import { withinBytes } from "./bytes.ts";
import { TOOL_TEXT_BYTES } from "./limits.ts";

/**
 * Only data, no markup, link or event: the model writes the chart and a prompt injection can steer
 * the model. Four series is as many as the neutral line styles keep apart; sixty points is about
 * three months of trading days, as many as fit a phone's width.
 */
export const CHART_TYPES = ["line", "bar"] as const;
export const CHART_SERIES = 4;
export const CHART_POINTS = 60;
export const CHART_TITLE_CHARS = 60;
export const CHART_LABEL_CHARS = 20;
export const CHART_NAME_CHARS = 20;
export const CHART_UNIT_CHARS = 8;
/** Larger values lose integer precision and no amount the owner charts comes near it. */
export const CHART_VALUE_ABS = 1e15;
export const CHART_VALUE_MIN = 1e-6;

const text = (max: number) => z.string().trim().min(1).max(max);

const chart = z
  .strictObject({
    title: text(CHART_TITLE_CHARS),
    type: z.enum(CHART_TYPES),
    labels: z.array(text(CHART_LABEL_CHARS)).min(1).max(CHART_POINTS),
    series: z
      .array(
        z.strictObject({
          name: text(CHART_NAME_CHARS),
          values: z.array(
            z
              .number()
              .min(-CHART_VALUE_ABS)
              .max(CHART_VALUE_ABS)
              .refine((v) => v === 0 || Math.abs(v) >= CHART_VALUE_MIN, {
                message: `不是 0 的值，絕對值至少 ${CHART_VALUE_MIN}`,
              })
              .nullable(),
          ),
        }),
      )
      .min(1)
      .max(CHART_SERIES),
    unit: text(CHART_UNIT_CHARS).optional(),
  })
  .superRefine((c, ctx) => {
    const names = new Set<string>();
    for (const [i, s] of c.series.entries()) {
      if (s.values.length !== c.labels.length)
        ctx.addIssue({
          code: "custom",
          path: ["series", i, "values"],
          message: `有 ${s.values.length} 個值，labels 有 ${c.labels.length} 個，要一樣多`,
        });
      if (names.has(s.name))
        ctx.addIssue({ code: "custom", path: ["series", i, "name"], message: "數列名稱重複" });
      names.add(s.name);
    }
    if (c.series.every((s) => s.values.every((v) => v === null)))
      ctx.addIssue({ code: "custom", path: ["series"], message: "沒有任何數值" });
  });

export type Chart = z.infer<typeof chart>;
export type ChartType = Chart["type"];

/**
 * The input must also fit TOOL_TEXT_BYTES as JSON: the tool_call that carries it to the page is
 * cut there.
 */
export function readChart(
  input: unknown,
): { ok: true; chart: Chart } | { ok: false; problem: string } {
  const json = JSON.stringify(input) ?? "";
  if (!withinBytes(json, TOOL_TEXT_BYTES))
    return { ok: false, problem: `輸入超過 ${TOOL_TEXT_BYTES} 位元組` };
  const parsed = chart.safeParse(input);
  if (parsed.success) return { ok: true, chart: parsed.data };
  const issue = parsed.error.issues[0];
  const at = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}：`;
  return { ok: false, problem: `${at}${issue?.message ?? "格式不對"}` };
}
