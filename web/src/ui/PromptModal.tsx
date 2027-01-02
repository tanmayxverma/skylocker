import { useEffect, useRef, useState, type FormEvent } from "react";
import { RollText } from "./RollText";

export interface PromptModalState {
  mode: "prompt" | "confirm";
  title: string;
  description?: string;
  placeholder?: string;
  initialValue?: string;
  confirmLabel: string;
  danger?: boolean;
  checkbox?: {
    label: string;
    defaultChecked?: boolean;
  };
  onSubmit: (value: string, checked?: boolean) => void | Promise<void>;
}

interface PromptModalProps {
  state: PromptModalState;
  onClose: () => void;
}

export function PromptModal({ state, onClose }: PromptModalProps) {
  const [value, setValue] = useState(state.initialValue ?? "");
  const [checked, setChecked] = useState(Boolean(state.checkbox?.defaultChecked));
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    setValue(state.initialValue ?? "");
    setChecked(Boolean(state.checkbox?.defaultChecked));
    if (state.mode === "prompt") {
      setTimeout(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      }, 20);
    }
  }, [state]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  async function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const trimmed = value.trim();
    if (state.mode === "prompt" && !trimmed) return;
    setSubmitting(true);
    try {
      await state.onSubmit(trimmed, checked);
      onClose();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="sl-modal-title"
      onClick={onClose}
      className="fixed inset-0 z-50 bg-[#0B0B0B]/70 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={(e) => void handleSubmit(e)}
        className="w-full max-w-[420px] rounded-[24px] border border-[var(--color-border-subtle)] bg-[#161616] p-6 shadow-2xl space-y-5 sl-slide-in"
      >
        <div className="space-y-1.5">
          <h2
            id="sl-modal-title"
            className="font-display font-semibold text-xl text-[#F2F2F2]"
          >
            {state.title}
          </h2>
          {state.description ? (
            <p className="text-sm text-[#9A9A9A] leading-relaxed">
              {state.description}
            </p>
          ) : null}
        </div>

        {state.mode === "prompt" ? (
          <input
            ref={inputRef}
            type="text"
            required
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={state.placeholder}
            className="w-full rounded-[14px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-4 py-3 text-base text-[#F2F2F2] placeholder:text-[#9A9A9A]/60 focus:border-[#0A66F5] focus:outline-none transition-colors"
          />
        ) : null}

        {state.checkbox ? (
          <label className="flex items-start gap-2.5 rounded-[12px] border border-[var(--color-border-subtle)] bg-[#0B0B0B] px-3.5 py-2.5 text-xs text-[#D4D4D4] cursor-pointer hover:border-[#3A3A3A] transition-colors">
            <input
              type="checkbox"
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
              className="mt-0.5 shrink-0 accent-[#FF5C5C]"
            />
            <span className="leading-relaxed">{state.checkbox.label}</span>
          </label>
        ) : null}

        <div className="flex items-center justify-end gap-2.5 pt-1">
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            className="rounded-[12px] border border-[var(--color-border-subtle)] bg-transparent px-4 py-2.5 text-sm font-medium text-[#9A9A9A] hover:text-[#F2F2F2] hover:bg-[#242424] transition-colors cursor-pointer"
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || (state.mode === "prompt" && !value.trim())}
            className={`rounded-[12px] px-5 py-2.5 text-sm font-medium transition-colors cursor-pointer disabled:opacity-50 ${
              state.danger
                ? "bg-[#FF5C5C] text-[#0B0B0B] hover:bg-[#FF7373]"
                : "bg-[#0A66F5] text-[#F2F2F2] hover:bg-[#0A66F5]/90"
            }`}
          >
            <RollText>{submitting ? "Working..." : state.confirmLabel}</RollText>
          </button>
        </div>
      </form>
    </div>
  );
}
