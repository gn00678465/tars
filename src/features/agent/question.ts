// ask_owner's input check and the text the model reads back (M5-D15).
import {
  QUESTION_DESCRIPTION_CHARS,
  QUESTION_LABEL_CHARS,
  QUESTION_OPTIONS,
  QUESTION_TEXT_CHARS,
  QUESTION_TITLE_CHARS,
  QUESTIONS,
  type QuestionAnswer,
} from "@tars/protocol";

export interface QuestionOption {
  readonly label: string;
  readonly description?: string;
  readonly recommended?: true;
}

export interface QuestionItem {
  readonly question: string;
  readonly multiple?: true;
  readonly options: readonly QuestionOption[];
}

/** The checked input, trimmed: what the questions row keeps as body and the page is sent. */
export interface QuestionBody {
  readonly title: string;
  readonly questions: readonly QuestionItem[];
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === "object" && x !== null && !Array.isArray(x);

const extra = (o: Record<string, unknown>, keys: readonly string[]) =>
  Object.keys(o).find((k) => !keys.includes(k));

/** A text field, trimmed, within [min, max] UTF-16 units; a string saying what is wrong when not. */
function textOf(x: unknown, what: string, min: number, max: number): string | { problem: string } {
  if (typeof x !== "string") return { problem: `${what} 要是字串` };
  const t = x.trim();
  if (t.length < min || t.length > max)
    return { problem: min === 0 ? `${what} 最多 ${max} 個字` : `${what} 要 ${min} 到 ${max} 個字` };
  return t;
}

function optionOf(x: unknown, where: string): QuestionOption | { problem: string } {
  if (!isObject(x)) return { problem: `${where}要是物件` };
  const bad = extra(x, ["label", "description", "recommended"]);
  if (bad !== undefined) return { problem: `${where}有不認得的欄位 ${bad}` };
  const label = textOf(x.label, `${where}的 label`, 1, QUESTION_LABEL_CHARS);
  if (typeof label !== "string") return label;
  let description: string | undefined;
  if (x.description !== undefined) {
    const d = textOf(x.description, `${where}的 description`, 0, QUESTION_DESCRIPTION_CHARS);
    if (typeof d !== "string") return d;
    if (d !== "") description = d;
  }
  if (x.recommended !== undefined && typeof x.recommended !== "boolean")
    return { problem: `${where}的 recommended 要是 true 或 false` };
  return {
    label,
    ...(description === undefined ? {} : { description }),
    ...(x.recommended === true ? { recommended: true as const } : {}),
  };
}

function itemOf(x: unknown, n: number): QuestionItem | { problem: string } {
  const where = `第 ${n} 題`;
  if (!isObject(x)) return { problem: `${where}要是物件` };
  const bad = extra(x, ["question", "multiple", "options"]);
  if (bad !== undefined) return { problem: `${where}有不認得的欄位 ${bad}` };
  const question = textOf(x.question, `${where}的 question`, 1, QUESTION_TEXT_CHARS);
  if (typeof question !== "string") return question;
  if (x.multiple !== undefined && typeof x.multiple !== "boolean")
    return { problem: `${where}的 multiple 要是 true 或 false` };
  if (!Array.isArray(x.options) || x.options.length < 2 || x.options.length > QUESTION_OPTIONS)
    return { problem: `${where}的 options 要有 2 到 ${QUESTION_OPTIONS} 個` };
  const options: QuestionOption[] = [];
  for (const [i, o] of x.options.entries()) {
    const opt = optionOf(o, `${where}第 ${i + 1} 個選項`);
    if ("problem" in opt) return opt;
    if (options.some((p) => p.label === opt.label))
      return { problem: `${where}的選項「${opt.label}」重複` };
    options.push(opt);
  }
  if (options.filter((o) => o.recommended === true).length > 1)
    return { problem: `${where}最多一個 recommended` };
  return { question, ...(x.multiple === true ? { multiple: true as const } : {}), options };
}

/** The input as the card shows it, or the failed result's text. */
export function checkQuestion(input: unknown): QuestionBody | { problem: string } {
  const out = ((): QuestionBody | { problem: string } => {
    if (!isObject(input)) return { problem: "輸入要是物件" };
    const bad = extra(input, ["title", "questions"]);
    if (bad !== undefined) return { problem: `有不認得的欄位 ${bad}` };
    const title = textOf(input.title, "title", 1, QUESTION_TITLE_CHARS);
    if (typeof title !== "string") return title;
    const qs = input.questions;
    if (!Array.isArray(qs) || qs.length < 1 || qs.length > QUESTIONS)
      return { problem: `questions 要有 1 到 ${QUESTIONS} 題` };
    const questions: QuestionItem[] = [];
    for (const [i, q] of qs.entries()) {
      const item = itemOf(q, i + 1);
      if ("problem" in item) return item;
      questions.push(item);
    }
    return { title, questions };
  })();
  return "problem" in out
    ? { problem: `提問卡沒有顯示：${out.problem}。改好再呼叫 ask_owner。` }
    : out;
}

/** Answers that fit the card: one per question, indexes in range and unique, one for single. */
export function answersFit(body: QuestionBody, answers: readonly QuestionAnswer[]): boolean {
  if (answers.length !== body.questions.length) return false;
  return answers.every((a, i) => {
    if (a.kind !== "choice") return true;
    const q = body.questions[i] as QuestionItem;
    if (new Set(a.choices).size !== a.choices.length) return false;
    if (q.multiple !== true && a.choices.length !== 1) return false;
    return a.choices.every((c) => c < q.options.length);
  });
}

/** What the model reads: each question with its answer, in the card's order. */
export function answerText(body: QuestionBody, answers: readonly QuestionAnswer[]): string {
  const skipped = answers.every((a) => a.kind === "skip");
  const lines = [skipped ? "擁有者略過了這些問題，沒有回答。" : "擁有者的回答："];
  for (const [i, q] of body.questions.entries()) {
    const a = answers[i] ?? { kind: "skip" as const };
    lines.push(`${i + 1}. ${q.question}`);
    if (a.kind === "choice")
      lines.push(`   回答：${a.choices.map((c) => q.options[c]?.label ?? "").join("、")}`);
    else if (a.kind === "text") lines.push(`   自填：${a.text}`);
    else lines.push("   略過");
  }
  return lines.join("\n");
}
