import { Suspense } from "react";
import { connection } from "next/server";
import { AcquiringPoller } from "../components/acquiring-poller";
import { AccountIdentityLoader } from "../components/account-identity-loader";
import { CinemaLibraryClient } from "../components/cinema-library-client";
import { CinemaShell } from "../components/cinema-shell";
import { ConnectNoticeBanner } from "../components/connect-notice-banner";
import { DemoSessionLibrary } from "../components/demo-session-library";
import { getCinemaLibraryData } from "../lib/cinema-library";
import { resolveConnectNoticeConditions } from "../lib/connect-notice-server";
import { shouldShowConnectNotice } from "../lib/connect-notice";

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
        <div className="h-[460px] rounded-[24px] bg-[var(--m2-paper-1)]" />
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

  const [data, connectConditions] = await Promise.all([
    getCinemaLibraryData(storageId),
    resolveConnectNoticeConditions(),
  ]);

  const showConnectNotice = !storageId && shouldShowConnectNotice(connectConditions);

  return (
    <CinemaShell
      active="library"
      storageId={storageId}
      libraryCount={data.libraryCount}
      hasSpaceAttention={data.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      {data.inProgress.length > 0 ? <AcquiringPoller /> : null}
      {showConnectNotice ? (
        <div className="mx-auto max-w-[var(--m2-page-max)] px-[var(--m2-page-gutter)] pt-4">
          <ConnectNoticeBanner hasTunnelToken={connectConditions.hasTunnelToken} />
        </div>
      ) : null}
      <div className="mx-auto max-w-[var(--m2-page-max)] px-[var(--m2-page-gutter)]">
        <DemoSessionLibrary />
      </div>
      <CinemaLibraryClient data={data} initialQuery={query} />
    </CinemaShell>
  );
}

function stringParam(value: string | string[] | undefined): string {
  return Array.isArray(value) ? (value[0] ?? "") : (value ?? "");
}
