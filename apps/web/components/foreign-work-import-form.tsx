"use client";

import { useState, useTransition } from "react";
import { CheckCircle2, Film, LoaderCircle } from "lucide-react";
import { importForeignWorkAction, type ForeignWorkImportActionResult } from "../app/actions";
import { runAction } from "../lib/run-action";
import { Button } from "./ui/button";

export function ForeignWorkImportForm({
  workflowRunId,
  providerFileIds,
  suggestedTitle,
}: {
  workflowRunId: string;
  providerFileIds: string[];
  suggestedTitle?: string;
}) {
  const [movieTitle, setMovieTitle] = useState(suggestedTitle ?? "");
  const [year, setYear] = useState("");
  const [result, setResult] = useState<ForeignWorkImportActionResult | null>(null);
  const [pending, startTransition] = useTransition();

  if (result?.status === "imported") {
    return (
      <div
        role="status"
        className="flex items-center gap-2 rounded-xl border border-[var(--m2-accent-ring)] bg-[var(--m2-ok-soft)] px-3.5 py-2.5 text-xs font-medium text-[var(--m2-accent-text)]"
      >
        <CheckCircle2 size={14} className="shrink-0" aria-hidden />
        <span>{result.message}</span>
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-2.5"
      onSubmit={(event) => {
        event.preventDefault();
        startTransition(async () => {
          const r = await runAction(
            () =>
              importForeignWorkAction({
                workflowRunId,
                providerFileIds,
                movieTitle,
                year: Number(year),
              }),
            (msg) => setResult({ status: "failed", message: msg }),
          );
          if (!r.ok) return;
          setResult(r.value);
        });
      }}
    >
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        <input
          className="m2-input flex-1"
          aria-label="电影名称"
          placeholder="电影名称"
          required
          value={movieTitle}
          onChange={(event) => setMovieTitle(event.target.value)}
        />
        <input
          className="m2-input m2-tabular sm:!w-[110px]"
          aria-label="年份"
          placeholder="年份（如 2024）"
          required
          inputMode="numeric"
          pattern="\d{4}"
          value={year}
          onChange={(event) => setYear(event.target.value)}
        />
        <Button
          variant="primary"
          size="sm"
          type="submit"
          disabled={pending}
          className="shrink-0 self-start sm:self-auto"
        >
          {pending ? (
            <LoaderCircle size={14} className="animate-spin" aria-hidden />
          ) : (
            <Film size={14} aria-hidden />
          )}
          {pending ? "入库中…" : "作为电影入库"}
        </Button>
      </div>
      {result?.status === "failed" ? (
        <p role="alert" className="m-0 text-xs text-[var(--m2-danger)]">
          {result.message}
        </p>
      ) : null}
    </form>
  );
}
