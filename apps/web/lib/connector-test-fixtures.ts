import type { StoredConnectorItem } from "./connector-registry";

const now = "2026-06-01T00:00:00.000Z";

export function connectorFixture({ enabled = true, status, message }: {
  enabled?: boolean;
  status?: NonNullable<StoredConnectorItem["lastHealth"]>["status"] | undefined;
  message?: string;
} = {}): StoredConnectorItem {
  return {
    id: "b329abf5-3297-489a-9d30-b11dca9ea8ea", rev: 1,
    baseUrl: "http://127.0.0.1:8787", origin: "http://127.0.0.1:8787", enabled,
    manifest: {
      protocol: "mediary-connector", protocolVersion: 1, name: "家庭连接器", version: "1.2.3",
      capabilities: { media: ["115", "quark", "uc", "guangya", "123", "tianyi", "magnet"], subtitles: "text-v1" },
    },
    hasToken: true,
    ...(status ? { lastHealth: { status, observedAt: now, ...(message ? { message } : {}) } } : {}),
    createdAt: now, updatedAt: now,
  };
}
