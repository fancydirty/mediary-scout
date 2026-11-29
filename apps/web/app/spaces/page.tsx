import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { SpacesClient } from "../../components/spaces/spaces-client";
import { getSpacesPageData } from "../../lib/spaces/server-data";

export default function SpacesPage() {
  return (
    <Suspense
      fallback={
        <CinemaShell active="spaces">
          <div className="m2-container" aria-busy="true" />
        </CinemaShell>
      }
    >
      <SpacesSurface />
    </Suspense>
  );
}

async function SpacesSurface() {
  await connection();
  const data = await getSpacesPageData();
  return (
    <CinemaShell
      active="spaces"
      libraryCount={data.libraryCount}
      hasSpaceAttention={data.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <SpacesClient data={data} />
    </CinemaShell>
  );
}
