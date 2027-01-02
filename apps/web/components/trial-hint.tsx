"use client";

import { useEffect, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { ArrowRight, MonitorSmartphone, X } from "lucide-react";
import { isDemoModeClient } from "../lib/demo-mode";
import { useCinemaAccount, type Status } from "./settings/sync-client";

const HINT_KEY = "mediary.sync.trialHint.v1";

export function canOfferTrial(s: Status) {
  return !!s && s.surface !== "mobile" && s.phase === "standalone" && s.role === "standalone" &&
    s.access.view === "solo" && !s.enabled && !s.holder && !s.hasCinema && !s.needsEmail &&
    !s.legacy && !s.upgradeRequired && !s.deletionPending;
}

export function claimTrialHint() {
  try {
    if (window.localStorage.getItem(HINT_KEY) !== null) return false;
    window.localStorage.setItem(HINT_KEY, "shown");
    return true;
  } catch { return false; } // No durable marker means we cannot promise a one-off hint.
}

export function dismissTrialHint() {
  try { window.localStorage.setItem(HINT_KEY, "dismissed"); } catch { /* Already shown. */ }
}

export function revealTrialHintWhenVisible(
  onClaim: () => void,
  doc: Pick<Document, "hidden" | "addEventListener" | "removeEventListener"> = document,
): (() => void) | undefined {
  const tryClaim = () => {
    if (doc.hidden) return false;
    if (claimTrialHint()) onClaim();
    return true;
  };
  if (tryClaim()) return undefined;
  const onVisible = () => {
    if (tryClaim()) doc.removeEventListener("visibilitychange", onVisible);
  };
  doc.addEventListener("visibilitychange", onVisible);
  return () => doc.removeEventListener("visibilitychange", onVisible);
}

export type ReleaseForSync = (open: () => void) => void;

export function TrialHint({ kind, visible, release }: {
  kind: "library" | "pause"; visible: boolean; release?: ReleaseForSync | undefined;
}) {
  const account = useCinemaAccount();
  const reduce = useReducedMotion();
  const [shown, setShown] = useState(false);
  const eligible = visible && !account?.screen && canOfferTrial(account?.summary) && !isDemoModeClient();
  const pause = kind === "pause";
  useEffect(() => {
    if (!eligible) { setShown(false); return; }
    return revealTrialHintWhenVisible(() => setShown(true));
  }, [eligible]);

  const start = () => {
    setShown(false);
    const open = () => account.open("email", document.querySelector<HTMLElement>(".m2-devices"));
    if (release) release(open);
    else open();
  };
  return <AnimatePresence>
    {eligible && shown && <motion.aside className="m2-trial-hint" data-kind={kind}
      initial={reduce ? false : { opacity: 0, y: -8, scale: .985 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      exit={{ opacity: 0, transition: { duration: reduce ? 0 : .12 } }}
      transition={reduce ? { duration: 0 } : { type: "spring", stiffness: 380, damping: 34, mass: .8 }}>
      <MonitorSmartphone size={20} aria-hidden />
      <span role="status">{pause ? "看到这儿想换到手机或电视？进度和双语字幕都能直接跟过去。" :
        "第一部片子入库啦——想躺回沙发用手机或客厅电视直接点开看？"}</span>
      <button type="button" className="m2-hint-start" onClick={start}>免费试 7 天<ArrowRight size={15} aria-hidden /></button>
      <button type="button" className="m2-hint-close" aria-label={pause ? "关闭" : "不再提示"}
        onClick={() => { dismissTrialHint(); setShown(false); }}>
        {pause ? <X size={17} aria-hidden /> : "不再提示"}
      </button>
    </motion.aside>}
  </AnimatePresence>;
}
