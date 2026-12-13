import { Suspense } from "react";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { CinemaWelcome } from "../../components/settings/cinema-welcome";
import { shouldOfferCinemaSetup } from "../../lib/cinema-start";
import { resolveIsDesktop } from "../../lib/playback-mode";
import { getSyncStatusSnapshot } from "../../lib/sync";
import { getCurrentAccountId, getWorkflowRepository } from "../../lib/workflow-runtime";

export default function Welcome() {
  return <Suspense fallback={null}><WelcomeContent /></Suspense>;
}

async function WelcomeContent() {
  await connection();
  const accountId = await getCurrentAccountId();
  if (!accountId || accountId === "acct_unauthenticated") redirect("/login");
  if (!await shouldOfferCinemaSetup(getWorkflowRepository(), accountId)) redirect("/");
  const status = await getSyncStatusSnapshot(accountId);
  return <CinemaWelcome status={status} desktop={resolveIsDesktop()} />;
}
