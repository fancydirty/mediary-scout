/** Copy to the clipboard. Plain http on the LAN — a common self-hosted setup — has no
 *  Clipboard API, so fall back to a hidden textarea and execCommand. */
export async function copyText(text: string): Promise<boolean> {
  if (window.isSecureContext && navigator.clipboard) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back below.
    }
  }
  // Plain http on the LAN — a common self-hosted setup — has no Clipboard API.
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Keep the temporary field inside Radix's focus scope (or the fullscreen
  // element) so selecting it doesn't dismiss the playback popover or sheet.
  const host = previous?.closest('[role="dialog"]') ?? document.fullscreenElement ?? document.body;
  const area = document.createElement("textarea");
  area.value = text;
  area.readOnly = true;
  area.tabIndex = -1;
  area.style.position = "fixed";
  area.style.opacity = "0";
  host.append(area);
  try {
    area.select();
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    area.remove();
    previous?.focus({ preventScroll: true });
  }
}
