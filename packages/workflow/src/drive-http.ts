export interface DriveManualGetInput {
  url: string;
  headers: Record<string, string>;
  timeoutMs: number;
  errorPrefix: string;
  readTextBody?: boolean;
  maxBodyBytes?: number;
}

export interface DriveManualGetResponse {
  status: number;
  location: string | null;
  contentType: string | null;
  text: string;
}

/** One GET, without automatically following redirects. On a server the
 * transport must also validate and pin DNS at TCP connect time. */
export type DriveManualGet = (input: DriveManualGetInput) => Promise<DriveManualGetResponse>;
