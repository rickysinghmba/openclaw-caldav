import { hostTimeZone, isValidTimeZone } from "./time.js";

export type CaldavConfig = {
  server?: string;
  username?: string;
  password?: string;
  calendars?: string[];
  defaultCalendar?: string;
  access?: string;
  timezone?: string;
  allowInsecureHttp?: boolean;
  timeoutSeconds?: number;
};

export type CaldavAccess = "read" | "create" | "full";

export type CaldavSettings = {
  server: URL;
  username: string;
  password: string;
  /** Calendar names the agent may use. Empty means every calendar on the account. */
  calendars: string[];
  defaultCalendar?: string;
  access: CaldavAccess;
  timezone: string;
  timeoutMs: number;
};

export class CaldavError extends Error {
  readonly code: string;
  readonly status?: number;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.name = "CaldavError";
    this.code = code;
    if (status !== undefined) {
      this.status = status;
    }
  }
}

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

export function resolveSettings(config: CaldavConfig | undefined, env: NodeJS.ProcessEnv = process.env): CaldavSettings {
  const raw = String(config?.server ?? "").trim();
  if (!raw) {
    throw new CaldavError("not_configured", "The calendar server is not set. Set plugins.entries.caldav.config.server.");
  }
  let server: URL;
  try {
    server = new URL(raw);
  } catch {
    throw new CaldavError("bad_config", "The calendar server address is not a valid URL.");
  }
  if (server.username || server.password) {
    throw new CaldavError("bad_config", "Put the user name and password in their own settings, not in the server address.");
  }
  if (server.protocol !== "https:") {
    const allowed = server.protocol === "http:" && (LOOPBACK.test(server.hostname) || config?.allowInsecureHttp === true);
    if (!allowed) {
      throw new CaldavError(
        "bad_config",
        "The calendar server address must start with https://. Plain http is accepted only for a server on this machine, or with allowInsecureHttp.",
      );
    }
  }
  server.hash = "";
  const username = String(config?.username ?? env.CALDAV_USERNAME ?? "").trim();
  const password = String(config?.password ?? env.CALDAV_PASSWORD ?? "");
  if (!username || !password) {
    throw new CaldavError(
      "not_configured",
      "The calendar user name or password is not set. Set username and password, or the CALDAV_USERNAME and CALDAV_PASSWORD environment variables.",
    );
  }
  const access: CaldavAccess = config?.access === "create" || config?.access === "full" ? config.access : "read";
  const timezone = isValidTimeZone(config?.timezone) ? config.timezone : hostTimeZone();
  const seconds = Number(config?.timeoutSeconds);
  const timeoutMs = Number.isFinite(seconds) && seconds >= 1 ? Math.min(seconds, 120) * 1000 : 20_000;
  const calendars = [...new Set((config?.calendars ?? []).map((name) => String(name).trim()).filter(Boolean))];
  const defaultCalendar = String(config?.defaultCalendar ?? "").trim();
  return {
    server,
    username,
    password,
    calendars,
    ...(defaultCalendar ? { defaultCalendar } : {}),
    access,
    timezone,
    timeoutMs,
  };
}
