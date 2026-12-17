/** Browser and server agree on the literal LAN origin copied into the prompt. */
export function isSourceSetupHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]") return true;
  if (!/^(?:\d+\.\d+\.\d+\.\d+|\[f[cd][0-9a-f]{2}:[0-9a-f:]+\])$/.test(host)) return false;
  try {
    if (new URL("http://" + host).hostname !== host) return false;
  } catch { return false; }
  if (host.startsWith("[")) {
    return !host.startsWith("[fd7a:115c:a1e0:") && host !== "[fd00:ec2::254]" && host !== "[fd00:ec2::23]";
  }
  return /^(?:127\.|10\.|172\.(?:1[6-9]|2\d|3[01])\.|192\.168\.)/.test(host);
}
