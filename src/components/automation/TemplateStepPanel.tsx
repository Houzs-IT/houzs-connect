"use client";

// The "Send template" step's panel: which approved template goes out, what fills its
// blanks, and where each of its buttons leads. What a choice does to the step and to its
// lines is decided in lib/automation/template-step.ts; this file only shows and asks.
//
// Both lists here grow (templates, contact fields), so both are the searchable select.

import Link from "next/link";
import { useEffect, useState } from "react";
import type { Edge, Node } from "@xyflow/react";
import { listStepTemplates } from "@/app/(app)/automations/actions";
import type { TemplateStepOptions } from "@/app/(app)/automations/template-options";
import { SlotSelect } from "@/app/(app)/templates/SlotSelect";
import { TemplateBubble } from "@/app/(app)/templates/TemplateBubble";
import { SearchableSelect } from "@/components/SearchableSelect";
import { useShell } from "@/components/shell/ShellProvider";
import type { HcData } from "@/lib/automation/flow-canvas";
import {
  bindingFromParam,
  buttonIds,
  chooseTemplate,
  emptyBlanks,
  hasTemplate,
  matchTemplate,
  moveLines,
  outOfStep,
  paramFromBinding,
  setTemplateParam,
  stepExits,
  type LineChange,
  type TemplateChoice,
} from "@/lib/automation/template-step";
import { positionalSlots, type VarBinding } from "@/lib/automation/vars";
import { fmt } from "@/lib/i18n/dict";
import { isHeaderMediaFormat } from "@/lib/template-media-limits";
import { Field, Note, inputCls } from "./inspector-fields";

/** The lists the panel offers: null while they load. Read once per canvas, the first time a step needs them. */
export function useStepTemplates(needed: boolean) {
  const [list, setList] = useState<TemplateStepOptions | null>(null);
  useEffect(() => {
    if (!needed || list) return;
    let active = true;
    listStepTemplates().then(
      (r) => active && setList(r),
      () => active && setList({ ok: false })
    );
    return () => {
      active = false;
    };
  }, [needed, list]);
  return { list, retry: () => setList(null) };
}

const fingerprint = (d: HcData, lines: Edge[]) =>
  JSON.stringify([d.templateName, d.templateLang, lines.map((l) => [l.sourceHandle, l.target])]);

/**
 * Put another template on the selected step, and keep the lines behind it in step with
 * its buttons. `moved` says what that did to them for as long as nobody changed them
 * again, so `undo` always puts back exactly what was there.
 */
export function useTemplateStep(canvas: {
  step: string | null;
  nodes: Node[];
  edges: Edge[];
  setNodes: (to: (nodes: Node[]) => Node[]) => void;
  setEdges: (to: (edges: Edge[]) => Edge[]) => void;
  /** Something changed that is not saved yet. */
  touched: () => void;
}) {
  const { step, nodes, edges, setNodes, setEdges, touched } = canvas;
  const [last, setLast] = useState<{ step: string; change: LineChange; data: HcData; lines: Edge[]; after: string } | null>(null);

  const data = nodes.find((n) => n.id === step)?.data as HcData | undefined;
  const lines = edges.filter((e) => e.source === step);
  const put = (next: HcData) => setNodes((all) => all.map((n) => (n.id === step ? { ...n, data: next } : n)));

  return {
    moved: last && data && last.step === step && last.after === fingerprint(data, lines) ? last.change : null,
    change(next: HcData) {
      if (!step || !data) return;
      const to = moveLines(edges, step, buttonIds(data), buttonIds(next));
      const after = fingerprint(next, to.lines.filter((l) => l.source === step));
      put(next);
      setEdges(() => to.lines);
      setLast(to.change && { step, change: to.change, data, lines, after });
      touched();
    },
    undo() {
      if (!last) return;
      const there = new Set(nodes.map((n) => n.id));
      put(last.data);
      setEdges((all) => [...all.filter((e) => e.source !== step), ...last.lines.filter((l) => there.has(l.target))]);
      setLast(null);
      touched();
    },
  };
}

const choice = (name: string, language: string) => `${language} ${name}`;
const smallBtn =
  "rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-2 py-0.5 text-[11.5px] font-semibold text-[var(--color-ink)] hover:bg-[var(--color-surface-2)]";

const TONE = {
  danger: "bg-[var(--color-danger-soft)] text-[var(--color-danger)]",
  warning: "bg-[var(--color-warning-soft)] text-[var(--color-warning)]",
  info: "bg-[var(--color-accent-soft)] text-[var(--color-accent-ink)]",
};

/** Something about the chosen template that somebody has to know, with a way to deal with it. */
function Notice({ tone, children }: { tone: keyof typeof TONE; children: React.ReactNode }) {
  return (
    <div role={tone === "danger" ? "alert" : "status"} className={`mt-2 flex flex-col items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11.5px] leading-snug ${TONE[tone]}`}>
      {children}
    </div>
  );
}

export function TemplateStepPanel({
  d,
  patch,
  templates: { list, retry },
  step: { change, moved, undo },
  lines,
  onRemoveLines,
}: {
  d: HcData;
  /** Merge a filled blank into the step. */
  patch: (p: Partial<HcData>) => void;
  templates: ReturnType<typeof useStepTemplates>;
  step: ReturnType<typeof useTemplateStep>;
  /** The lines that leave this step: the way out each one uses, and the name of the step it leads to. */
  lines: { handle: string; to: string }[];
  onRemoveLines: (handle: string) => void;
}) {
  const { t } = useShell();
  const L = t.flow.tpl;
  // Blanks set to "Fixed text" here: an empty text cannot be told from nothing chosen.
  const [typed, setTyped] = useState<number[]>([]);

  const chosen = hasTemplate(d);
  const name = d.templateName ?? "";
  const language = d.templateLang ?? "en"; // what the engine reads when a step holds none
  const key = chosen ? choice(name, language) : "";
  const all = list?.ok ? list.templates : [];
  const current = all.find((x) => choice(x.name, x.language) === key) ?? null;
  const whose = (x: TemplateChoice) => x.owner.label ?? t.tf.companyShared;

  const options = all.map((x) => ({
    value: choice(x.name, x.language),
    label: x.name,
    // The wording and the buttons are in the line, so a search finds a template by what it says.
    sub: x.unsendable ? L.unsendable : [whose(x), x.language, x.body.replace(/\s+/g, " "), ...x.buttons].join(" · "),
    disabled: x.unsendable,
  }));
  if (chosen && !current) options.unshift({ value: key, label: name, sub: language, disabled: false });

  const pick = (value: string) => {
    const next = all.find((x) => choice(x.name, x.language) === value);
    if (!next || value === key) return;
    setTyped([]);
    change(chooseTemplate(d, next));
  };

  return (
    <>
      <Field label={L.template}>
        <SearchableSelect
          value={key}
          onChange={pick}
          options={options}
          disabled={!all.length}
          placeholder={L.choose}
          searchPlaceholder={t.tf.search}
          emptyLabel={t.tf.noMatch}
          className={`${inputCls} disabled:cursor-not-allowed`}
          menuClassName="max-w-[268px]"
          aria-label={L.template}
        />
        {!list && (
          <p role="status" className="mt-1.5 text-[11.5px] text-[var(--color-faint)]">
            {L.loading}
          </p>
        )}
        {list && !list.ok && (
          <Notice tone="danger">
            {L.listFailed}
            <button type="button" onClick={retry} className={smallBtn}>
              {L.retry}
            </button>
          </Notice>
        )}
        {list?.ok && !all.length && (
          <Notice tone="warning">
            {list.connected ? L.empty : `${t.tf.notConnected}.`}
            <TemplatesLink label={L.openTemplates} />
          </Notice>
        )}
        {all.length > 0 && !chosen && <Notice tone="danger">{L.needed}</Notice>}
        {all.length > 0 && chosen && !current && (
          <Notice tone="warning">
            {L.gone}
            <TemplatesLink label={L.openTemplates} />
          </Notice>
        )}
        {moved && (
          <Notice tone="info">
            {moved.kind === "moved" ? fmt(L.lineMoved, { button: moved.to }) : fmt(L.linesRemoved, { buttons: moved.from.join(", ") })}
            <button type="button" onClick={undo} className={smallBtn}>
              {L.undo}
            </button>
          </Notice>
        )}
        {current && <TemplateWarnings x={current} d={d} whose={whose(current)} onMatch={() => change(matchTemplate(d, current))} />}
      </Field>

      {current ? (
        <Blanks
          x={current}
          d={d}
          fields={list?.ok ? list.fields : []}
          typed={typed}
          onFill={(n, next) => {
            setTyped((was) => (next?.source === "literal" ? [...was, n] : was.filter((i) => i !== n)));
            patch(setTemplateParam(d, current.body, n, paramFromBinding(next)));
          }}
        />
      ) : (
        chosen &&
        d.message?.trim() && (
          <Field label={L.savedWords}>
            <Bubble body={d.message} />
          </Field>
        )
      )}

      <NextSteps d={d} lines={lines} onRemoveLines={onRemoveLines} />
    </>
  );
}

function TemplatesLink({ label }: { label: string }) {
  return (
    <Link href="/settings/templates" className="font-semibold underline">
      {label}
    </Link>
  );
}

/** What is wrong with the chosen template itself, or with the step it was saved on. */
function TemplateWarnings({ x, d, whose, onMatch }: { x: TemplateChoice; d: HcData; whose: string; onMatch: () => void }) {
  const { t } = useShell();
  const L = t.flow.tpl;
  const off = outOfStep(d, x);
  return (
    <>
      {x.unsendable && <Notice tone="danger">{L.unsendable}</Notice>}
      {x.headerFileMissing && (
        <Notice tone="danger">
          {L.fileMissing}
          <TemplatesLink label={L.openTemplates} />
        </Notice>
      )}
      {x.owner.kind === "other" && <Notice tone="warning">{fmt(L.otherCompany, { company: whose })}</Notice>}
      {off && (
        <Notice tone="warning">
          {off.buttons && fmt(L.buttonsDiffer, { now: x.quickReplies.join(", ") || t.flow.tpl.noButtons, saved: buttonIds(d).join(", ") || t.flow.tpl.noButtons })}
          {off.blanks && <span>{fmt(L.blanksDiffer, { now: positionalSlots(x.body).length, saved: d.templateParams?.length ?? 0 })}</span>}
          <button type="button" onClick={onMatch} className={smallBtn}>
            {L.match}
          </button>
        </Notice>
      )}
    </>
  );
}

function Bubble(props: Omit<Parameters<typeof TemplateBubble>[0], "buttons"> & { buttons?: string[] }) {
  return (
    <div className="rounded-[10px] bg-[var(--color-surface-2)] p-2">
      <TemplateBubble {...props} buttons={props.buttons ?? []} />
    </div>
  );
}

/** One choice per {{n}}, and the message as it will read. */
function Blanks({
  x,
  d,
  fields,
  typed,
  onFill,
}: {
  x: TemplateChoice;
  d: HcData;
  fields: { key: string; name: string; builtin?: boolean }[];
  typed: number[];
  onFill: (n: number, next: VarBinding | null) => void;
}) {
  const { t } = useShell();
  const L = t.flow.tpl;
  const slots = positionalSlots(x.body);
  const empty = new Set(emptyBlanks(d, x.body));
  const bindings = new Map(
    slots.map((n) => {
      const param = d.templateParams?.[n - 1];
      return [n, typed.includes(n) ? { index: n, source: "literal" as const, value: param ?? "" } : bindingFromParam(n, param)];
    })
  );
  // A field the ERP sends but nobody added under Contact fields still has to show as what it is.
  const known = new Set(fields.map((f) => f.key));
  const others = [...new Set([...bindings.values()].map((b) => b?.key ?? ""))].filter((k) => k && !known.has(k));
  const offered = [...fields, ...others.map((k) => ({ key: k, name: k }))];
  const nameOf = (k: string) => offered.find((f) => f.key === k)?.name ?? k;

  return (
    <>
      {slots.length > 0 && (
        <Field label={L.blanks}>
          <div className="flex flex-col gap-2.5">
            {slots.map((n) => (
              <div key={n} className="grid grid-cols-[34px_minmax(0,1fr)] items-start gap-x-1.5">
                <span className="pt-2.5 font-code text-[11px] text-[var(--color-pastel-purple-ink)]">{`{{${n}}}`}</span>
                <SlotSelect index={n} binding={bindings.get(n)} fields={offered} onChange={(next) => onFill(n, next)} />
                {empty.has(n) && <p className="col-start-2 mt-1 text-[11px] leading-snug text-[var(--color-danger)]">{L.blankEmpty}</p>}
              </div>
            ))}
          </div>
          {[...bindings.values()].some((b) => b?.key) && <Note>{L.fieldEmpty}</Note>}
        </Field>
      )}
      <Field label={L.preview}>
        <Bubble
          header={x.header}
          body={x.body}
          footer={x.footer}
          buttons={x.buttons}
          media={isHeaderMediaFormat(x.headerFormat) ? { kind: x.headerFormat } : null}
          fill={(n) => {
            const b = bindings.get(n);
            if (!b) return null;
            return b.source === "literal" ? (b.value ?? "") : `[${nameOf(b.key ?? "")}]`;
          }}
        />
      </Field>
    </>
  );
}

/** Where each button leads. A step with one plain way out needs no list. */
function NextSteps({
  d,
  lines,
  onRemoveLines,
}: {
  d: HcData;
  lines: { handle: string; to: string }[];
  onRemoveLines: (handle: string) => void;
}) {
  const { t } = useShell();
  const L = t.flow.tpl;
  const exits = stepExits(d, lines.map((l) => l.handle));
  if (!exits) return null;
  const waits = buttonIds(d).length > 0;
  return (
    <Field label={L.next}>
      <ul className="flex flex-col gap-1.5">
        {exits.map((e) => {
          const to = lines.filter((l) => l.handle === e.id).map((l) => l.to);
          // A line of no button is the ordinary way on, unless the step waits for a tap.
          const extra = e.kind === "old" || (e.kind === "plain" && waits);
          return (
            <li key={e.id} className="rounded-lg border border-[var(--color-border)] px-2.5 py-1.5 text-[12px]">
              <div className="flex items-center gap-2">
                <span className={`min-w-0 truncate font-semibold ${extra ? "text-[var(--color-muted)]" : "text-[var(--color-ink)]"}`}>{e.label || L.noButton}</span>
                <span className={`min-w-0 flex-1 truncate text-right ${to.length ? "text-[var(--color-muted)]" : "text-[var(--color-danger)]"}`}>
                  {to.length ? `→ ${to.join(", ")}` : L.notConnected}
                </span>
                {extra && (
                  <button
                    type="button"
                    onClick={() => onRemoveLines(e.id)}
                    aria-label={t.flow.deleteConnection}
                    title={t.flow.deleteConnection}
                    className="shrink-0 px-1 text-[14px] leading-none text-[var(--color-faint)] hover:text-[var(--color-danger)]"
                  >
                    ×
                  </button>
                )}
              </div>
              {extra && <p className="mt-1 text-[11px] leading-snug text-[var(--color-faint)]">{e.kind === "old" ? L.oldLine : L.deadLine}</p>}
            </li>
          );
        })}
      </ul>
      {waits && <Note>{L.waits}</Note>}
    </Field>
  );
}
