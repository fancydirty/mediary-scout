import { Suspense } from "react";
import { connection } from "next/server";
import { AccountIdentityLoader } from "../../components/account-identity-loader";
import { CinemaShell } from "../../components/cinema-shell";
import { MuseChatClient } from "../../components/muse/muse-chat-client";
import { getCinemaLibraryData } from "../../lib/cinema-library";

export default function MusePage() {
  return (
    <Suspense
      fallback={
        <CinemaShell active="muse">
          <div className="mx-auto max-w-[820px] px-[var(--m2-page-gutter)] py-8" aria-busy="true" />
        </CinemaShell>
      }
    >
      <MuseSurface />
    </Suspense>
  );
}

async function MuseSurface() {
  await connection();
  const lib = await getCinemaLibraryData();
  return (
    <CinemaShell
      active="muse"
      libraryCount={lib.libraryCount}
      hasSpaceAttention={lib.hasSpaceAttention}
      accountSlot={
        <Suspense fallback={null}>
          <AccountIdentityLoader />
        </Suspense>
      }
    >
      <MuseChatClient />
    </CinemaShell>
  );
}
