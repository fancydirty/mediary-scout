// Explicit connector configuration for standalone live diagnostics only.
// The app itself uses the account registry, not these environment variables.
import { ExternalConnectorProvider, isRetiredDiscoveryBaseUrl, normalizeDiscoveryBaseUrl } from "@media-track/workflow";

/** @param {import('@media-track/workflow').DiscoveryMediaChannel[]} [channels] */
export function createConnectorFromEnv(channels) {
  const rawUrl = process.env.MEDIARY_CONNECTOR_URL?.trim();
  if (!rawUrl) throw new Error("Set MEDIARY_CONNECTOR_URL to your Mediary Connector v1 service.");
  const baseUrl = normalizeDiscoveryBaseUrl(rawUrl);
  if (isRetiredDiscoveryBaseUrl(baseUrl)) throw new Error("The old default discovery address is retired.");
  const bearerToken = process.env.MEDIARY_CONNECTOR_TOKEN?.trim();
  return new ExternalConnectorProvider({
    baseUrl, expectedOrigin: new URL(baseUrl).origin, connectorLabel: "Diagnostic connector",
    ...(bearerToken ? { bearerToken } : {}),
    ...(channels ? { channels } : {}),
  });
}
