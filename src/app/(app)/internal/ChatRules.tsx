"use client";

import { Glyph, LaunchSheet, mainButton, quietButton } from "@/components/LaunchSheet";

/** Asked once, before the first Team chat message: the rules as a short list. */
export function ChatRules({
  title,
  rules,
  agree,
  cancel,
  onAgree,
  onClose,
  frame: Frame = LaunchSheet,
}: {
  title: string;
  rules: readonly string[];
  agree: string;
  cancel: string;
  onAgree: () => void;
  onClose: () => void;
  /** Tests render the panel without the portal. */
  frame?: typeof LaunchSheet;
}) {
  return (
    <Frame label={title} title={title} icon="chat" onClose={onClose}>
      <ul className="mt-4 space-y-3">
        {rules.map((rule) => (
          <li key={rule} className="flex gap-3 text-[16px] leading-snug text-[var(--color-ink)]">
            <span className="mt-0.5 text-[var(--color-accent)]">
              <Glyph icon="check" size={18} />
            </span>
            {rule}
          </li>
        ))}
      </ul>
      <button type="button" autoFocus onClick={onAgree} className={`${mainButton} mt-6`}>
        {agree}
      </button>
      <button type="button" onClick={onClose} className={`${quietButton} mt-2`}>
        {cancel}
      </button>
    </Frame>
  );
}
