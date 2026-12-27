"use client";

import { useAppViewer } from "@/components/useAppViewer";

/** The file an AI draft or AI action would send or save, shown to the person deciding it. */
export type AiFileView = { src: string; image: boolean };

export function AiFilePreview({ file }: { file: AiFileView }) {
  const { openInApp, viewer } = useAppViewer();
  return (
    <>
    <a onClick={(e) => openInApp(file.src, file.image ? "image" : null) && e.preventDefault()} href={file.src} target="_blank" rel="noreferrer" className="mt-2 inline-block text-[12.5px] font-semibold text-[var(--color-ink)] underline" data-testid="ai-file">
      {file.image && (
        // eslint-disable-next-line @next/next/no-img-element -- a private, no-store image behind the session
        <img src={file.src} alt="The picture that would be used" className="mb-1 block max-h-[240px] max-w-full rounded-[8px] border border-[var(--color-border)]" />
      )}
      Open the file
    </a>
    {viewer}
    </>
  );
}
