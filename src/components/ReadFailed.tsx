/** Said where a list, a count or a setting could not be read: never shown as empty, zero or off. */
export function ReadFailed({ text }: { text: string }) {
  return (
    <p role="alert" data-testid="read-failed" className="rounded-[12px] border border-[#f0c9c9] bg-[#fbeeee] px-4 py-3 text-[13px] text-[var(--color-danger)]">
      {text}
    </p>
  );
}
