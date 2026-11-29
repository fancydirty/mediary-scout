import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { SpacesClient } from "../../components/spaces/spaces-client";
import { getSpacesPageData } from "../../lib/spaces/server-data";

export default function SpacesPage({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string; space?: string }>;
}) {
  return (
    <Suspense
      fallback={
        <CinemaShell active="spaces">
          <div className="m2-container" aria-busy="true" />
        </CinemaShell>
      }
    >
      <SpacesSurface searchParams={searchParams} />
    </Suspense>
  );
}

async function SpacesSurface({
  searchParams,
}: {
  searchParams?: Promise<{ w?: string; space?: string }> | undefined;
}) {
  await connection();
  const params = searchParams ? await searchParams : undefined;
  const storageId = params?.w?.trim() || undefined;
  const data = await getSpacesPageData(storageId);
  return (
    <CinemaShell
      active="spaces"
      storageId={storageId}
      libraryCount={data.libraryCount}
      hasSpaceAttention={data.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <SpacesClient data={data} storageId={storageId} />
    </CinemaShell>
  );
}
