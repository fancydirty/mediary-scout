import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { shouldOfferCinemaSetup } from "../lib/cinema-start";
import { AcquiringPoller } from "../components/acquiring-poller";
import { CinemaLibraryClient, type InitialOpenMediaTarget } from "../components/cinema-library-client";
import { CinemaShell } from "../components/cinema-shell";
import { DemoSessionLibrary } from "../components/demo-session-library";
import { parseWallQueryState } from "../lib/library-wall";
import { getCinemaLibraryData } from "../lib/cinema-library";
import { getWorkflowRepository, resolveGlobalWorkspace } from "../lib/workflow-runtime";

export default function Page({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  return <HomeView searchParams={searchParams} />;
}

export function HomeView({
  searchParams,
  storageId,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>> | undefined;
  storageId?: string | undefined;
}) {
  return (
    <Suspense fallback={<HomeShell />}>
      <HomeSurface searchParams={searchParams} storageId={storageId} />
    </Suspense>
  );
}

function HomeShell() {
  return (
    <CinemaShell active="library">
      <div className="m2-container" aria-busy="true">
        <div className="m2-poster-grid">
          {Array.from({ length: 12 }, (_, i) =>
            <div key={i} className="aspect-[2/3] rounded-xl bg-[var(--m2-paper-1)]" />
          )}
        </div>
      </div>
    </CinemaShell>
  );
}

async function HomeSurface({
  searchParams,
  storageId,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>> | undefined;
  storageId?: string | undefined;
}) {
  await connection();
  const params = (await searchParams) ?? {};
  const query = stringParam(params.q);
  const requestedW = storageId ?? (stringParam(params.w) || undefined);
  const workspace = await resolveGlobalWorkspace(requestedW);
  const activeStorageId = workspace.activeStorageId ?? undefined;

  const openRaw = stringParam(params.open).trim();
  const parsedOpen = /^\d+$/.test(openRaw) ? Number(openRaw) : NaN;
  const openTmdbId = Number.isSafeInteger(parsedOpen) && parsedOpen > 0 ? parsedOpen : null;
  const typeRaw = stringParam(params.t).trim();
  const openMediaType: "movie" | "tv" | "anime" | undefined =
    typeRaw === "movie" || typeRaw === "tv" || typeRaw === "anime" ? typeRaw : undefined;
  const initialOpen: InitialOpenMediaTarget | null =
    openTmdbId !== null
      ? openMediaType
        ? { tmdbId: openTmdbId, mediaType: openMediaType }
        : { tmdbId: openTmdbId }
      : null;

  const data = await getCinemaLibraryData(activeStorageId);
  if (!requestedW && !query && !initialOpen && !data.posterEntries.length && !data.inProgress.length &&
      await shouldOfferCinemaSetup(getWorkflowRepository(), workspace.accountId)) redirect("/welcome");

  return (
    <CinemaShell
      active="library"
      hasSpaceAttention={data.hasSpaceAttention}
    >
      {data.inProgress.length > 0 ? <AcquiringPoller /> : null}
      <div className="mx-auto max-w-[var(--m2-page-max)] px-[var(--m2-page-gutter)]">
        <DemoSessionLibrary />
      </div>
      <CinemaLibraryClient
        data={{
          continueWatching: data.continueWatching,
          recentlyAdded: data.recentlyAdded ?? [],
          posterEntries: data.posterEntries,
          inProgress: data.inProgress,
        }}
        initialWallFilters={parseWallQueryState({
          type: stringParam(params.type), state: stringParam(params.state), sort: stringParam(params.sort),
        })}
        initialQuery={query}
        initialOpen={initialOpen}
      />
    </CinemaShell>
  );
}

function stringParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}
