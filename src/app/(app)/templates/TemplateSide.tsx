"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { ActionConfirm } from "@/components/ActionConfirm";
import { useShell } from "@/components/shell/ShellProvider";
import { viewOfName } from "@/components/FilePreview";
import { useAppViewer } from "@/components/useAppViewer";
import { positionalSlots, type VarBinding } from "@/lib/automation/vars";
import { fmt } from "@/lib/i18n/dict";
import { HEADER_MEDIA, headerFileProblem, isHeaderMediaFormat } from "@/lib/template-media-limits";
import type { TemplateCounts } from "@/lib/whatsapp/templates";
import type { TemplateOwner } from "@/lib/whatsapp/templateCompany";
import { removeTemplate, saveBindingAction, setTemplateHeaderFile, setTemplateOwnerAction } from "./actions";
import { SlotSelect } from "./SlotSelect";
import { TemplateBubble } from "./TemplateBubble";
import type { FieldOption, SampleContact, TemplateRowData } from "./types";

/** The selected template beside the list: preview, its variable mapping, its counts. */
export function TemplateSide({
  template,
  fields,
  stats,
  statsOff,
  days,
  ownerOverride,
  ownerOptions,
  detectedLabel,
  canChange,
}: {
  template: TemplateRowData;
  fields: FieldOption[];
  sample: SampleContact | null;
  stats: TemplateCounts | null;
  statsOff: boolean;
  days: number;
  /** The pinned company, or null when the owner is inferred from the wording. */
  ownerOverride: TemplateOwner | null;
  /** Assignable companies (+ Shared) for the picker. */
  ownerOptions: { value: string; label: string }[];
  /** What the wording-based guess resolves to — shown on the "Auto" option. */
  detectedLabel: string;
  /** May edit, delete, re-pin it or change its header file (lib/whatsapp/template-scope.ts, CN-05). */
  canChange: boolean;
}) {
  const router = useRouter();
  const { t } = useShell();
  const { openInApp, viewer } = useAppViewer();
  const L = t.tf;
  const [bindings, setBindings] = useState<VarBinding[]>(template.bindings);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [ownerNote, setOwnerNote] = useState<{ ok: boolean; text: string } | null>(null);
  const slots = positionalSlots(template.body);
  const byIndex = new Map(bindings.map((b) => [b.index, b]));
  const headerFormat = template.headerFormat;
  const mediaFormat = isHeaderMediaFormat(headerFormat) ? headerFormat : null;
  const file = template.headerFile ?? null;
  const [fileNote, setFileNote] = useState<{ ok: boolean; text: string } | null>(null);

  function uploadHeader(f: File) {
    if (!mediaFormat) return;
    const problem = headerFileProblem(mediaFormat, f);
    if (problem) return setFileNote({ ok: false, text: problem });
    setFileNote(null);
    start(async () => {
      const fd = new FormData();
      fd.set("name", template.name);
      fd.set("language", template.language);
      fd.set("format", mediaFormat);
      fd.set("file", f);
      const res = await setTemplateHeaderFile(fd);
      setFileNote(res.ok ? { ok: true, text: L.hfSaved } : { ok: false, text: res.error ?? "Could not save." });
      if (res.ok) router.refresh();
    });
  }

  const change = (n: number, next: VarBinding | null) => {
    const rest = bindings.filter((b) => b.index !== n);
    const all = next ? [...rest, next].sort((a, b) => a.index - b.index) : rest;
    setBindings(all);
    setNote(null);
    // A fixed text is saved when the field loses focus, not on every keystroke.
    if (next?.source === "literal") return;
    save(all);
  };

  const save = (all: VarBinding[]) =>
    start(async () => {
      const res = await saveBindingAction(template.name, template.language, all);
      setNote(res.ok ? { ok: true, text: L.savedMap } : { ok: false, text: res.error ?? "Could not save." });
      if (res.ok) router.refresh();
    });

  // "" = Auto (clear the override and fall back to the wording-based guess).
  const saveOwner = (value: string) =>
    start(async () => {
      setOwnerNote(null);
      const res = await setTemplateOwnerAction(template.name, value || null);
      setOwnerNote(res.ok ? { ok: true, text: L.ownerSaved } : { ok: false, text: res.error ?? "Could not save." });
      if (res.ok) router.refresh();
    });

  const tiles: [string, number | null, string, string][] = [
    [L.sentT, stats?.sent ?? null, "var(--color-pastel-blue)", "var(--color-pastel-blue-ink)"],
    [L.deliveredT, stats?.delivered ?? null, "var(--color-pastel-green)", "var(--color-pastel-green-ink)"],
    [L.readT, stats?.read ?? null, "var(--color-pastel-purple)", "var(--color-pastel-purple-ink)"],
  ];

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex items-start gap-3">
        <span className="grid h-9 w-9 shrink-0 place-items-center rounded-full bg-[var(--color-pastel-green)] text-[var(--color-pastel-green-ink)]">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinejoin="round" aria-hidden>
            <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
            <path d="M8.5 12h7M8.5 9h4" />
          </svg>
        </span>
        <div className="min-w-0 flex-1">
          <div className="truncate text-[14px] font-semibold text-[var(--color-ink)]">{template.name}</div>
          <div className="text-[11.5px] text-[var(--color-faint)]">
            {template.language} · {template.category}
          </div>
        </div>
        {canChange && (
          <Link
            href={`/settings/templates/${template.id}`}
            className="flex h-[30px] items-center rounded-[8px] border border-[var(--color-border)] px-2.5 text-[12.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]"
          >
            {L.edit}
          </Link>
        )}
      </div>

      {/* Which company this template belongs to — drives the list's per-company
          scoping. Auto = inferred from the wording; pick one to pin it. */}
      <div>
        <label className="flex items-center gap-2">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--color-faint)]">
            {L.ownerPick}
          </span>
          <select
            value={ownerOverride ?? ""}
            disabled={pending || !canChange}
            onChange={(e) => saveOwner(e.target.value)}
            className="h-[30px] min-w-0 flex-1 rounded-[8px] border border-[var(--color-border)] bg-[var(--color-surface)] px-2 text-[12.5px] text-[var(--color-ink)] disabled:opacity-50"
          >
            <option value="">{`${L.ownerAuto} → ${detectedLabel}`}</option>
            {ownerOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        {ownerNote && (
          <p className={`mt-1 text-[11.5px] ${ownerNote.ok ? "text-[var(--color-faint)]" : "text-[var(--color-danger)]"}`}>
            {ownerNote.text}
          </p>
        )}
      </div>

      <div className="rounded-[12px] bg-[#ebe4d8] p-3">
        <TemplateBubble
          media={mediaFormat ? { kind: mediaFormat, src: mediaFormat === "IMAGE" ? file?.url : null, name: file?.fileName } : null}
          header={template.header}
          body={template.body}
          footer={template.footer}
          buttons={template.buttons}
        />
      </div>

      {mediaFormat && (
        <div>
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--color-faint)]">{L.hfTitle}</div>
          <div
            className={`flex items-center gap-2.5 rounded-[10px] border px-3 py-2.5 ${
              file ? "border-[var(--color-border)]" : "border-[var(--color-warning)] bg-[var(--color-pastel-orange)]"
            }`}
          >
            <p className="min-w-0 flex-1 text-[12px] leading-snug text-[var(--color-ink)]">
              {file ? (
                <>
                  <a
                    href={file.url}
                    target="_blank"
                    rel="noreferrer"
                    onClick={(e) => openInApp(file.url, viewOfName(file.fileName), file.fileName) && e.preventDefault()}
                    className="block truncate font-semibold hover:underline"
                  >
                    {file.fileName}
                  </a>
                  <span className="text-[var(--color-faint)]">{L.hfSent}</span>
                </>
              ) : (
                fmt(L.hfMissing, {
                  kind: (mediaFormat === "IMAGE" ? L.hImage : mediaFormat === "VIDEO" ? L.hVideo : L.hDocument).toLowerCase(),
                })
              )}
            </p>
            {canChange && <label
              className={`shrink-0 cursor-pointer rounded-[8px] px-2.5 py-1.5 text-[12px] font-semibold ${
                file ? "border border-[var(--color-border)] text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]" : "bg-[var(--color-accent)] text-white"
              } ${pending ? "pointer-events-none opacity-50" : ""}`}
            >
              {file ? L.hReplace : L.hfAdd}
              <input
                type="file"
                accept={HEADER_MEDIA[mediaFormat].accept}
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  e.target.value = "";
                  if (f) uploadHeader(f);
                }}
              />
            </label>}
          </div>
          {fileNote && (
            <p className={`mt-1.5 text-[11.5px] ${fileNote.ok ? "text-[var(--color-faint)]" : "text-[var(--color-danger)]"}`}>{fileNote.text}</p>
          )}
        </div>
      )}

      {slots.length > 0 && (
        <div>
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.1em] text-[var(--color-faint)]">{L.varMapping}</div>
          <div className="flex flex-col gap-2">
            {slots.map((n) => (
              <div key={n} className="flex items-start gap-2">
                <span className="mt-1.5 rounded-[6px] bg-[var(--color-pastel-purple)] px-1.5 py-0.5 text-[11.5px] font-semibold text-[var(--color-pastel-purple-ink)]">
                  {`{{${n}}}`}
                </span>
                <SlotSelect
                  className="flex-1"
                  index={n}
                  binding={byIndex.get(n)}
                  fields={fields}
                  onChange={(next) => change(n, next)}
                />
              </div>
            ))}
          </div>
          {bindings.some((b) => b.source === "literal") && (
            <button
              type="button"
              disabled={pending}
              onClick={() => save(bindings)}
              className="mt-2 h-[30px] rounded-[8px] bg-[var(--color-accent)] px-3 text-[12.5px] font-semibold text-white disabled:opacity-40"
            >
              {pending ? L.saving : t.tf.save}
            </button>
          )}
          {(note || pending) && (
            <p className={`mt-1.5 text-[11.5px] ${note && !note.ok ? "text-[var(--color-danger)]" : "text-[var(--color-faint)]"}`}>
              {pending ? L.saving : note?.text}
            </p>
          )}
        </div>
      )}

      <div className="grid grid-cols-3 gap-2">
        {tiles.map(([k, v, bg, ink]) => (
          <div key={k} className="rounded-[10px] px-2.5 py-2" style={{ background: bg }}>
            <div className="text-[11px] text-[var(--color-muted)]">{k}</div>
            <div className="text-[18px] font-semibold tabular-nums" style={{ color: ink }}>
              {v == null ? "—" : v.toLocaleString("en-US")}
            </div>
          </div>
        ))}
      </div>
      <p className="text-[11px] text-[var(--color-faint)]">{statsOff ? L.statsOff : fmt(L.statsNote, { d: days })}</p>

      {template.editBlocked && (
        <p className="rounded-[8px] bg-[var(--color-surface-2)] px-3 py-2 text-[11.5px] text-[var(--color-muted)]">
          <b className="font-semibold text-[var(--color-ink)]">{L.cantEdit}</b> {template.editBlocked}
        </p>
      )}

      {canChange && (
        <button
          type="button"
          onClick={() => setConfirm(true)}
          className="self-start text-[12px] font-semibold text-[var(--color-danger)] hover:underline"
        >
          {L.delete}
        </button>
      )}
      {deleteError !== null && (
        <p role="alert" className="text-[11.5px] text-[var(--color-danger)]">
          {L.deleteFailed} {deleteError}
        </p>
      )}
      <ActionConfirm
        open={confirm}
        title={fmt(L.deleteTitle, { name: template.name })}
        confirmLabel={L.delete}
        busy={pending}
        danger
        onCancel={() => setConfirm(false)}
        onConfirm={() =>
          start(async () => {
            const fd = new FormData();
            fd.set("name", template.name);
            const r = await removeTemplate(fd);
            setConfirm(false);
            if (!r.ok) return setDeleteError(r.error ?? "");
            router.push("/settings/templates");
            router.refresh();
          })
        }
      >
        <p>{L.deleteBody}</p>
      </ActionConfirm>
      {viewer}
    </div>
  );
}
