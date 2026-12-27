"use client";

// Inside the phone app there is no second tab and no back button: a file opened
// "in a new tab" replaced the whole screen. There it opens over the page with a
// close button; in a browser the caller does what it always did.

import { useState, type ReactNode } from "react";
import { FileViewer, type PreviewView } from "@/components/FilePreview";
import { useShell } from "@/components/shell/ShellProvider";
import { signInDevice } from "@/lib/sign-in-device";

export function useAppViewer(): {
  /** True when the viewer took the file: the caller then opens nothing else. */
  openInApp: (src: string, view: PreviewView | null, name?: string | null) => boolean;
  viewer: ReactNode;
} {
  const { t } = useShell();
  const s = t.service;
  const [file, setFile] = useState<{ src: string; view: PreviewView | null; name?: string | null } | null>(null);
  return {
    openInApp: (src, view, name) => {
      if (signInDevice(window) !== "app") return false;
      setFile({ src, view, name });
      return true;
    },
    viewer: file && (
      <FileViewer
        {...file}
        labels={{ download: s.mediaDownload, noPreview: s.mediaNoPreview, close: s.mediaClose }}
        onClose={() => setFile(null)}
      />
    ),
  };
}
