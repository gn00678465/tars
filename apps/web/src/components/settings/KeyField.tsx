import { type RefObject, useEffect, useId, useState } from "react";

/**
 * A key as the owner pastes it. The input holds it and nothing else: `onFilled` says only whether
 * there is one, and leaving the page or the dialog empties the element.
 */
export function KeyField(props: {
  field: RefObject<HTMLInputElement | null>;
  label: string;
  placeholder: string;
  disabled: boolean;
  describedBy: string;
  invalid: boolean;
  onFilled: (filled: boolean) => void;
}) {
  const { field } = props;
  const id = useId();
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const el = field.current;
    return () => {
      if (el !== null) el.value = "";
    };
  }, [field]);
  return (
    <div className="mcp-field">
      <label className="mcp-field-label" htmlFor={id}>
        {props.label}
      </label>
      <div className="set-key">
        <input
          id={id}
          ref={field}
          className="mcp-input"
          type={shown ? "text" : "password"}
          placeholder={props.placeholder}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          data-1p-ignore=""
          disabled={props.disabled}
          aria-invalid={props.invalid}
          aria-describedby={props.describedBy}
          onChange={(e) => props.onFilled(e.target.value.trim() !== "")}
        />
        <button
          className="mcp-btn"
          type="button"
          aria-pressed={shown}
          aria-label={shown ? "隱藏金鑰" : "顯示金鑰"}
          disabled={props.disabled}
          onClick={() => setShown(!shown)}
        >
          {shown ? "隱藏" : "顯示"}
        </button>
      </div>
    </div>
  );
}
