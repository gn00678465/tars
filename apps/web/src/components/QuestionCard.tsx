import { Button } from "@base-ui/react/button";
import { QUESTION_ANSWER_CHARS, type QuestionAnswer } from "@tars/protocol";
import { useEffect, useId, useRef, useState } from "react";
import type { QuestionCard as Question } from "../state.ts";
import { seen } from "./approval-risk.ts";
import "./dock.css";
import { Icon } from "./Icon.tsx";

/**
 * The question card in the dock (M5-D15, mobile-13): one question at a time. A single-choice
 * question is answered by its option and the next one shows; a multiple-choice one by 送出; the
 * dashed row takes the owner's own words, Enter sending them; 略過 skips it. The last answer sends
 * them all, in order, as question.answer takes them.
 */
export function QuestionCard(props: {
  card: Question;
  onAnswer: (answers: QuestionAnswer[]) => void;
  /** Why an answer cannot be sent now (offline); every control is off while it is set. */
  blocked?: string;
}) {
  const { question: q } = props.card;
  const busy =
    props.card.answering !== undefined ||
    props.card.acked === true ||
    props.card.resolved !== undefined ||
    props.blocked !== undefined;
  const [answers, setAnswers] = useState<readonly QuestionAnswer[]>([]);
  // All sent and nothing waits on them (the send failed): it starts again from the first.
  const sent = answers.length >= q.questions.length;
  useEffect(() => {
    if (sent && !busy) setAnswers([]);
  }, [sent, busy]);
  const step = Math.min(answers.length, q.questions.length - 1);
  const item = q.questions[step];
  const [open, setOpen] = useState(true);
  const [picked, setPicked] = useState<readonly number[]>([]);
  const [writing, setWriting] = useState(false);
  const [text, setText] = useState("");
  const heading = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const bodyId = useId();
  // A new question takes the focus to its text, not to the option in the place pressed: a second
  // press there would answer one not read.
  const shownStep = useRef(step);
  useEffect(() => {
    if (shownStep.current === step) return;
    shownStep.current = step;
    setPicked([]);
    setWriting(false);
    setText("");
    const at = document.activeElement;
    if (at === null || at === document.body || heading.current?.closest(".question")?.contains(at))
      heading.current?.focus({ preventScroll: true });
  }, [step]);
  useEffect(() => {
    if (writing) field.current?.focus({ preventScroll: true });
  }, [writing]);
  if (item === undefined) return null;
  const answer = (a: QuestionAnswer) => {
    if (busy || sent) return;
    const all = [...answers, a];
    setAnswers(all);
    if (all.length === q.questions.length) props.onAnswer(all);
  };
  const multiple = item.multiple === true;
  const toggle = (i: number) =>
    setPicked((p) => (p.includes(i) ? p.filter((x) => x !== i) : [...p, i].sort((x, y) => x - y)));
  const n = q.questions.length;
  return (
    <article className="question" role="region" aria-label={`提問卡：${seen(q.title)}`}>
      <div className="qhead">
        <span className="qmark" aria-hidden="true">
          ?
        </span>
        <div className="qt" ref={heading} tabIndex={-1}>
          {seen(item.question)}
        </div>
        <button
          type="button"
          className="icon-btn qfold"
          aria-label={open ? "收合提問" : "展開提問"}
          aria-expanded={open}
          aria-controls={bodyId}
          onClick={() => setOpen(!open)}
        >
          <Icon name={open ? "chevron" : "chevron-up"} size={16} />
        </button>
      </div>
      <div id={bodyId} className="qbody" hidden={!open}>
        <div className="qopts" role="group" aria-label={seen(item.question)}>
          {item.options.map((o, i) => (
            <Button
              // Keyed by the step too: each question's options are new buttons.
              key={`${step}-${i}`}
              className={o.recommended === true ? "qopt rec" : "qopt"}
              disabled={busy || sent}
              {...(multiple ? { "aria-pressed": picked.includes(i) } : {})}
              onClick={() => (multiple ? toggle(i) : answer({ kind: "choice", choices: [i] }))}
            >
              <span className="num-b" aria-hidden="true">
                {i + 1}
              </span>
              <span className="qb">
                <span className="qrow">
                  {seen(o.label)}
                  {o.recommended === true ? <span className="tag ok">推薦</span> : null}
                </span>
                {o.description === undefined || o.description === "" ? null : (
                  <span className="qdesc">{seen(o.description)}</span>
                )}
              </span>
            </Button>
          ))}
        </div>
        {writing ? (
          <input
            ref={field}
            className="qfree-input"
            aria-label="自填其他做法或補充條件"
            placeholder="自填其他做法或補充條件…"
            maxLength={QUESTION_ANSWER_CHARS}
            value={text}
            disabled={busy || sent}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              // Enter that ends an IME composition picks the characters, it does not send.
              if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
              e.preventDefault();
              const t = text.trim();
              if (t !== "") answer({ kind: "text", text: t });
            }}
          />
        ) : (
          <Button className="qfree" disabled={busy || sent} onClick={() => setWriting(true)}>
            <Icon name="pen" size={14} />
            自填其他做法或補充條件…
          </Button>
        )}
        <div className="qfoot">
          <span>{`第 ${step + 1} ／ ${n} 題 · ${multiple ? "可複選" : "點選即送出"}`}</span>
          <span className="qacts">
            <Button
              className="btn ghost slim"
              disabled={busy || sent}
              onClick={() => answer({ kind: "skip" })}
            >
              略過
            </Button>
            {multiple ? (
              <Button
                className="btn go slim"
                disabled={busy || sent || picked.length === 0}
                onClick={() => answer({ kind: "choice", choices: [...picked] })}
              >
                送出
              </Button>
            ) : null}
          </span>
        </div>
      </div>
      {props.blocked === undefined ? null : (
        <p className="note" role="status">
          {props.blocked}
        </p>
      )}
      {props.card.error === undefined ? null : (
        <p className="card-err" role="alert">
          {props.card.error}
        </p>
      )}
    </article>
  );
}
