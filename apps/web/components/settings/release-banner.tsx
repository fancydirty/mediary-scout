import { CloudDownload } from "lucide-react";
import type { ReactNode } from "react";

export function ReleaseBanner({ version, status, children }: { version: string; status: ReactNode; children?: ReactNode }) {
  return <div className="system-release">
    <span className="release-logo"><CloudDownload size={31} aria-hidden /></span>
    <div><h3>巡影 · {version}</h3><small role="status">{status}</small></div>
    {children}
  </div>;
}
