"use client";

import { useState } from "react";
import { Icon } from "refr/app/_components/icon";
import Link from "next/link";
import { api } from "refr/trpc/react";
import { SessionRunner } from "refr/app/_components/session-runner";
import { ConfirmDialog, PromptDialog } from "refr/app/_components/dialog";
import { ContextMenu } from "refr/app/_components/context-menu";
import { useMobileChrome } from "refr/app/_components/mobile-chrome";
import type { HistoryEntry, SessionTemplate } from "refr/server/services/sessions";
import { PracticeStats } from "./_components/practice-stats";

export default function SessionsPage() {
  const mobileChrome = useMobileChrome();
  const [newPrompt, setNewPrompt] = useState(false);
  const [menu, setMenu] = useState<{ name: string; x: number; y: number } | null>(null);
  const [renameOf, setRenameOf] = useState<string | null>(null);
  const [deleteOf, setDeleteOf] = useState<string | null>(null);
  const [run, setRun] = useState<{ template: SessionTemplate; entry: HistoryEntry } | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);

  const utils = api.useUtils();
  const templates = api.sessions.list.useQuery();
  const save = api.sessions.save.useMutation({ onSuccess: () => void utils.sessions.list.invalidate() });
  const del = api.sessions.delete.useMutation({ onSuccess: () => void utils.sessions.list.invalidate() });
  const rename = api.sessions.renameTemplate.useMutation({ onSuccess: () => void utils.sessions.list.invalidate() });
  const generate = api.sessions.generate.useMutation();

  const startSession = async (name: string) => {
    const [template, entry] = await Promise.all([
      utils.sessions.get.fetch({ name }),
      generate.mutateAsync({ name }),
    ]);
    if (template) setRun({ template, entry });
  };

  const replay = async (name: string, historyIndex: number) => {
    const [template, entry] = await Promise.all([
      utils.sessions.get.fetch({ name }),
      utils.sessions.replay.fetch({ name, historyIndex }),
    ]);
    if (template) setRun({ template, entry });
  };

  return (
    <div
      className="scroll-thin flex-1 overflow-y-auto p-3 sm:p-6"
      onScroll={(e) => {
        const el = e.currentTarget;
        mobileChrome.reportScroll(el.scrollTop, el.clientHeight, el.scrollHeight);
      }}
    >
      <header className="page-header page-header-inset">
        <div><h1>Sessions</h1></div>
        <button className="btn primary" onClick={() => setNewPrompt(true)}>New session</button>
      </header>

      <PracticeStats />

      <div className="flex flex-col gap-3">
        {(templates.data ?? []).map((name) => (
          <SessionCard
            key={name}
            name={name}
            expanded={expanded === name}
            onToggle={() => setExpanded(expanded === name ? null : name)}
            onStart={() => void startSession(name)}
            onReplay={(i) => void replay(name, i)}
            onMenu={(x, y) => setMenu({ name, x, y })}
          />
        ))}
        {templates.data?.length === 0 && (
          <p className="empty-state">No sessions yet.</p>
        )}
      </div>

      {run && <SessionRunner template={run.template} entry={run.entry} onClose={() => setRun(null)} />}
      {newPrompt && (
        <PromptDialog
          title="New session"
          label="Template name"
          onSubmit={(name) => save.mutate({ name, blocks: [] })}
          onClose={() => setNewPrompt(false)}
        />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(null)}
          items={[
            { label: "Rename…", onClick: () => setRenameOf(menu.name) },
            { label: "Delete…", onClick: () => setDeleteOf(menu.name), danger: true },
          ]}
        />
      )}
      {renameOf && (
        <PromptDialog
          title="Rename session"
          label="New name"
          initial={renameOf}
          onSubmit={(v) => rename.mutate({ oldName: renameOf, newName: v })}
          onClose={() => setRenameOf(null)}
        />
      )}
      {deleteOf && (
        <ConfirmDialog
          title="Delete session"
          body={<>Delete <b>{deleteOf}</b> and its history?</>}
          confirmLabel="Delete"
          danger
          onConfirm={() => del.mutate({ name: deleteOf })}
          onClose={() => setDeleteOf(null)}
        />
      )}
    </div>
  );
}

function SessionCard({
  name,
  expanded,
  onToggle,
  onStart,
  onReplay,
  onMenu,
}: {
  name: string;
  expanded: boolean;
  onToggle: () => void;
  onStart: () => void;
  onReplay: (historyIndex: number) => void;
  onMenu: (x: number, y: number) => void;
}) {
  const template = api.sessions.get.useQuery({ name });
  const history = api.sessions.history.useQuery({ name }, { enabled: expanded });

  return (
    <div className="card overflow-hidden">
      <div
        className="flex flex-wrap items-center gap-2 px-3 py-3 sm:gap-3 sm:px-4"
        onContextMenu={(e) => { e.preventDefault(); onMenu(e.clientX, e.clientY); }}
      >
        <button className="flex min-w-0 flex-1 items-center gap-2 text-sm font-semibold" onClick={onToggle} aria-expanded={expanded}>
          <span className="text-fg-subtle"><Icon name={expanded ? "down" : "right"} size={16} /></span>
          <span className="truncate">{name}</span>
        </button>
        <span className="chip text-fg-muted" style={{ padding: "2px 9px" }}>
          {template.data?.blocks.length ?? 0} blocks
        </span>
        <div className="ml-auto flex items-center gap-1.5 sm:gap-2">
          <Link href={`/sessions/${encodeURIComponent(name)}`} className="btn sm">Edit</Link>
          <button className="btn primary sm" onClick={onStart} disabled={!template.data?.blocks.length}>
            Start
          </button>
          <button
            type="button"
            className="btn ghost sm"
            aria-label={`Actions for ${name}`}
            title="Rename or delete"
            onClick={(e) => {
              e.stopPropagation();
              const r = e.currentTarget.getBoundingClientRect();
              onMenu(r.left, r.bottom + 4);
            }}
          >
            <Icon name="more" size={16} />
          </button>
        </div>
      </div>
      {expanded && (
        <div className="px-3 pb-3 card-divider sm:px-4">
          <div className="pt-2 text-[11px] font-semibold uppercase tracking-wide text-fg-subtle">
            History
          </div>
          {(history.data ?? []).map((h, i) => (
            <button type="button" key={i} className="trow mt-1 w-full text-left" onClick={() => onReplay(i)}>
              <span className="min-w-0 flex-1 truncate">{new Date(h.date).toLocaleString()}</span>
              <span className="count shrink-0">
                {h.blocks.reduce((n, b) => n + b.fileIds.length, 0)} images
                {h.elapsedSeconds ? ` · ${Math.round(h.elapsedSeconds / 60)} min` : ""}
              </span>
            </button>
          ))}
          {history.data?.length === 0 && (
            <p className="py-2 text-xs text-fg-subtle">No runs yet.</p>
          )}
        </div>
      )}
    </div>
  );
}
