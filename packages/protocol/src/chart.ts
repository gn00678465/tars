import { z } from "zod";
import { withinBytes } from "./bytes.ts";

/**
 * Only data, no markup, link or event: the model writes the chart and a prompt injection can steer
 * the model. Four series is as many as the neutral line styles keep apart; 260 points is a year of
 * trading days.
 */
export const CHART_TYPES = ["line", "bar"] as const;
export const CHART_SERIES = 4;
export const CHART_POINTS = 260;
export const CHART_TITLE_CHARS = 60;
export const CHART_LABEL_CHARS = 20;
export const CHART_NAME_CHARS = 20;
export const CHART_UNIT_CHARS = 8;
/** Larger values lose integer precision and no amount the owner charts comes near it. */
export const CHART_VALUE_ABS = 1e15;
export const CHART_VALUE_MIN = 1e-6;
/**
 * The input as JSON, above the largest chart the other limits allow (chart.test.ts). Its tool_call
 * item is cut at TOOL_TEXT_BYTES; the page asks for the whole input with tool.input.
 */
export const CHART_BYTES = 64 * 1024;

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

export function readChart(
  input: unknown,
): { ok: true; chart: Chart } | { ok: false; problem: string } {
  const json = JSON.stringify(input) ?? "";
  if (!withinBytes(json, CHART_BYTES))
    return { ok: false, problem: `輸入超過 ${CHART_BYTES} 位元組` };
  const parsed = chart.safeParse(input);
  if (parsed.success) return { ok: true, chart: parsed.data };
  const issue = parsed.error.issues[0];
  const at = issue === undefined || issue.path.length === 0 ? "" : `${issue.path.join(".")}：`;
  return { ok: false, problem: `${at}${issue?.message ?? "格式不對"}` };
}
