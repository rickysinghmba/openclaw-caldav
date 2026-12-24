import { parse as parseXml, type Element } from "ltx";
import { CaldavError, type CaldavSettings } from "./settings.js";

const NS_DAV = "DAV:";
const NS_CALDAV = "urn:ietf:params:xml:ns:caldav";
/** Largest response body read from the server. */
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export type DavResponse = { status: number; body: string; url: URL; etag?: string };

type DavRequest = {
  method: string;
  url: URL;
  depth?: "0" | "1";
  body?: string;
  contentType?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
};

/**
 * One request to the calendar server. Redirects are followed only within the same
 * origin, so the password is never sent to another host. Error responses are reduced
 * to a status code: nothing the server writes in an error reaches the caller.
 */
export async function davRequest(settings: CaldavSettings, request: DavRequest): Promise<DavResponse> {
  let url = request.url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (url.origin !== settings.server.origin) {
      throw new CaldavError("redirect_refused", "The calendar server pointed to a different host. The request was not sent there.");
    }
    const timeout = AbortSignal.timeout(settings.timeoutMs);
    const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
    let response: Response;
    try {
      response = await fetch(url, {
        method: request.method,
        redirect: "manual",
        signal,
        headers: {
          Authorization: `Basic ${Buffer.from(`${settings.username}:${settings.password}`, "utf8").toString("base64")}`,
          Accept: "text/xml, application/xml, text/calendar",
          ...(request.depth ? { Depth: request.depth } : {}),
          ...(request.body !== undefined ? { "Content-Type": request.contentType ?? "application/xml; charset=utf-8" } : {}),
          ...request.headers,
        },
        ...(request.body !== undefined ? { body: request.body } : {}),
      });
    } catch (error) {
      if (request.signal?.aborted) {
        throw error;
      }
      const name = (error as { name?: string } | null)?.name;
      throw new CaldavError(
        name === "TimeoutError" ? "timeout" : "unreachable",
        name === "TimeoutError" ? "The calendar server did not answer in time." : "The calendar server could not be reached.",
      );
    }
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel().catch(() => undefined);
      if (!location) {
        throw new CaldavError("bad_response", "The calendar server sent a redirect without a target.", response.status);
      }
      url = new URL(location, url);
      continue;
    }
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => undefined);
      throw new CaldavError(
        response.status === 401 ? "auth_failed" : "forbidden",
        response.status === 401
          ? "The calendar server rejected the user name or password."
          : "The calendar server does not allow this for the account.",
        response.status,
      );
    }
    const length = Number(response.headers.get("content-length") ?? "0");
    if (length > MAX_RESPONSE_BYTES) {
      await response.body?.cancel().catch(() => undefined);
      throw new CaldavError("too_large", "The calendar server's answer is too large. Ask for a shorter time range.");
    }
    const body = await readBounded(response, MAX_RESPONSE_BYTES);
    const etag = response.headers.get("etag") ?? undefined;
    return { status: response.status, body, url, ...(etag ? { etag } : {}) };
  }
  throw new CaldavError("redirect_refused", "The calendar server redirected too many times.");
}

/**
 * Reads a response body while counting bytes, and stops the transfer as soon as the limit
 * is passed. A server that sends more than it should (or never stops) cannot make the
 * gateway hold the whole body in memory.
 */
export async function readBounded(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) {
    return "";
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new CaldavError("too_large", "The calendar server's answer is too large. Ask for a shorter time range.");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

function expectStatus(response: DavResponse, allowed: readonly number[], what: string): void {
  if (!allowed.includes(response.status)) {
    throw new CaldavError(
      response.status === 404 ? "not_found" : "server_error",
      `${what} failed (the calendar server answered ${response.status}).`,
      response.status,
    );
  }
}

function children(element: Element, name: string, ns: string): Element[] {
  return element.children.filter(
    (child): child is Element => typeof child !== "string" && child.getName() === name && child.getNS() === ns,
  );
}

function child(element: Element | undefined, name: string, ns: string): Element | undefined {
  return element ? children(element, name, ns)[0] : undefined;
}

type PropResponse = { href: string; props: Element[] };

/** Reads a WebDAV multistatus body into hrefs and the properties that were found. */
export function parseMultistatus(body: string): PropResponse[] {
  let root: Element;
  try {
    root = parseXml(body) as Element;
  } catch {
    throw new CaldavError("bad_response", "The calendar server sent an answer that could not be read.");
  }
  if (root.getName() !== "multistatus" || root.getNS() !== NS_DAV) {
    throw new CaldavError("bad_response", "The calendar server sent an unexpected answer.");
  }
  const responses: PropResponse[] = [];
  for (const response of children(root, "response", NS_DAV)) {
    const href = child(response, "href", NS_DAV)?.getText().trim() ?? "";
    const props: Element[] = [];
    for (const propstat of children(response, "propstat", NS_DAV)) {
      const status = child(propstat, "status", NS_DAV)?.getText() ?? "";
      if (/\s2\d\d(\s|$)/.test(status)) {
        const prop = child(propstat, "prop", NS_DAV);
        if (prop) {
          props.push(prop);
        }
      }
    }
    if (href) {
      responses.push({ href, props });
    }
  }
  return responses;
}

function findProp(response: PropResponse, name: string, ns: string): Element | undefined {
  for (const prop of response.props) {
    const found = child(prop, name, ns);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Resolves a server-supplied href, refusing anything that leaves the server's origin. */
function resolveHref(settings: CaldavSettings, base: URL, href: string): URL {
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    throw new CaldavError("bad_response", "The calendar server sent an address that could not be read.");
  }
  if (url.origin !== settings.server.origin) {
    throw new CaldavError("redirect_refused", "The calendar server pointed to a different host. It was not followed.");
  }
  return url;
}

function xmlEscape(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

async function propfind(
  settings: CaldavSettings,
  url: URL,
  depth: "0" | "1",
  props: string,
  signal?: AbortSignal,
): Promise<{ responses: PropResponse[]; url: URL }> {
  const response = await davRequest(settings, {
    method: "PROPFIND",
    url,
    depth,
    body: `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="${NS_CALDAV}"><d:prop>${props}</d:prop></d:propfind>`,
    ...(signal ? { signal } : {}),
  });
  expectStatus(response, [207], "Reading the calendar account");
  return { responses: parseMultistatus(response.body), url: response.url };
}

export type DavCalendar = {
  /** Display name, or the last path segment when the server gives none. */
  name: string;
  url: URL;
  writable: boolean;
  components: string[];
};

async function findPrincipal(settings: CaldavSettings, signal?: AbortSignal): Promise<URL> {
  const starts = [settings.server, new URL("/.well-known/caldav", settings.server)];
  let lastError: unknown;
  for (const start of starts) {
    try {
      const { responses, url } = await propfind(settings, start, "0", "<d:current-user-principal/>", signal);
      for (const response of responses) {
        const href = child(findProp(response, "current-user-principal", NS_DAV), "href", NS_DAV)?.getText().trim();
        if (href) {
          return resolveHref(settings, url, href);
        }
      }
    } catch (error) {
      if (error instanceof CaldavError && ["auth_failed", "forbidden", "unreachable", "timeout"].includes(error.code)) {
        throw error;
      }
      lastError = error;
    }
  }
  throw lastError instanceof CaldavError
    ? new CaldavError("not_caldav", "No calendar account was found at the server address. Check the address.", lastError.status)
    : new CaldavError("not_caldav", "No calendar account was found at the server address. Check the address.");
}

/** Finds the account's calendars that can hold events. */
export async function discoverCalendars(settings: CaldavSettings, signal?: AbortSignal): Promise<DavCalendar[]> {
  const principal = await findPrincipal(settings, signal);
  const home = await propfind(settings, principal, "0", "<c:calendar-home-set/>", signal);
  let homeUrl: URL | undefined;
  for (const response of home.responses) {
    const href = child(findProp(response, "calendar-home-set", NS_CALDAV), "href", NS_DAV)?.getText().trim();
    if (href) {
      homeUrl = resolveHref(settings, home.url, href);
      break;
    }
  }
  if (!homeUrl) {
    throw new CaldavError("not_caldav", "The account has no calendar home on this server.");
  }
  const listing = await propfind(
    settings,
    homeUrl,
    "1",
    "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/><d:current-user-privilege-set/>",
    signal,
  );
  const calendars: DavCalendar[] = [];
  for (const response of listing.responses) {
    const type = findProp(response, "resourcetype", NS_DAV);
    if (!type || !child(type, "calendar", NS_CALDAV)) {
      continue;
    }
    const components = findProp(response, "supported-calendar-component-set", NS_CALDAV);
    const componentNames: string[] = [];
    if (components) {
      const names = children(components, "comp", NS_CALDAV).map((comp) => String(comp.attrs.name ?? "").toUpperCase());
      componentNames.push(...names);
      if (names.length > 0 && !names.includes("VEVENT") && !names.includes("VTODO")) {
        continue;
      }
    }
    if (componentNames.length === 0) {
      componentNames.push("VEVENT", "VTODO");
    }
    const url = resolveHref(settings, listing.url, response.href);
    const segment = decodeURIComponent(url.pathname.split("/").filter(Boolean).pop() ?? "calendar");
    const display = findProp(response, "displayname", NS_DAV)?.getText().trim();
    const privileges = findProp(response, "current-user-privilege-set", NS_DAV);
    const writable = privileges
      ? children(privileges, "privilege", NS_DAV).some(
          (privilege) => child(privilege, "write", NS_DAV) || child(privilege, "write-content", NS_DAV) || child(privilege, "all", NS_DAV),
        )
      : true;
    calendars.push({ name: (display || segment).slice(0, 200), url, writable, components: componentNames });
  }
  return calendars;
}

function caldavStamp(instant: Date): string {
  return instant.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

export type DavObject = { url: URL; etag?: string; ics: string };

/** Fetches the calendar objects with an event overlapping the range. */
export async function queryEvents(
  settings: CaldavSettings,
  calendar: DavCalendar,
  range: { start: Date; end: Date },
  signal?: AbortSignal,
): Promise<DavObject[]> {
  const body =
    `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="${NS_CALDAV}">` +
    `<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">` +
    `<c:comp-filter name="VEVENT"><c:time-range start="${caldavStamp(range.start)}" end="${caldavStamp(range.end)}"/>` +
    `</c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  return await report(settings, calendar, body, signal);
}

/** Fetches the calendar object that holds the event with this UID, if any. */
export async function findByUid(
  settings: CaldavSettings,
  calendar: DavCalendar,
  uid: string,
  signal?: AbortSignal,
): Promise<DavObject | undefined> {
  const body =
    `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="${NS_CALDAV}">` +
    `<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">` +
    `<c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match>` +
    `</c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  return (await report(settings, calendar, body, signal))[0];
}

/** Fetches VTODO objects from a task calendar. */
export async function queryTasks(
  settings: CaldavSettings,
  calendar: DavCalendar,
  signal?: AbortSignal,
): Promise<DavObject[]> {
  const body =
    `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="${NS_CALDAV}">` +
    `<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">` +
    `<c:comp-filter name="VTODO"/></c:comp-filter></c:filter></c:calendar-query>`;
  return await report(settings, calendar, body, signal);
}

/** Fetches the task object that holds this UID, if any. */
export async function findTaskByUid(
  settings: CaldavSettings,
  calendar: DavCalendar,
  uid: string,
  signal?: AbortSignal,
): Promise<DavObject | undefined> {
  const body =
    `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="${NS_CALDAV}">` +
    `<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR">` +
    `<c:comp-filter name="VTODO"><c:prop-filter name="UID"><c:text-match collation="i;octet">${xmlEscape(uid)}</c:text-match>` +
    `</c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
  return (await report(settings, calendar, body, signal))[0];
}

async function report(settings: CaldavSettings, calendar: DavCalendar, body: string, signal?: AbortSignal): Promise<DavObject[]> {
  const response = await davRequest(settings, { method: "REPORT", url: calendar.url, depth: "1", body, ...(signal ? { signal } : {}) });
  expectStatus(response, [207], "Reading the calendar");
  const objects: DavObject[] = [];
  for (const item of parseMultistatus(response.body)) {
    const ics = findProp(item, "calendar-data", NS_CALDAV)?.getText();
    if (!ics) {
      continue;
    }
    const etag = findProp(item, "getetag", NS_DAV)?.getText().trim();
    objects.push({ url: resolveHref(settings, response.url, item.href), ics, ...(etag ? { etag } : {}) });
  }
  return objects;
}

/** Stores a new calendar object. Fails if one with the same name already exists. */
export async function createObject(
  settings: CaldavSettings,
  calendar: DavCalendar,
  fileName: string,
  ics: string,
  signal?: AbortSignal,
): Promise<void> {
  const base = calendar.url.href.endsWith("/") ? calendar.url : new URL(`${calendar.url.href}/`);
  const response = await davRequest(settings, {
    method: "PUT",
    url: new URL(encodeURIComponent(fileName), base),
    body: ics,
    contentType: "text/calendar; charset=utf-8",
    headers: { "If-None-Match": "*" },
    ...(signal ? { signal } : {}),
  });
  expectStatus(response, [200, 201, 204], "Saving the event");
}

/** Updates an existing calendar object, only if it has not changed since it was read. */
export async function updateObject(
  settings: CaldavSettings,
  object: DavObject,
  ics: string,
  signal?: AbortSignal,
): Promise<void> {
  const response = await davRequest(settings, {
    method: "PUT",
    url: object.url,
    body: ics,
    contentType: "text/calendar; charset=utf-8",
    ...(object.etag ? { headers: { "If-Match": object.etag } } : {}),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 412) {
    throw new CaldavError("changed", "The task changed on the server since it was read. Nothing was changed.", 412);
  }
  expectStatus(response, [200, 201, 204], "Updating the task");
}

/** Deletes a calendar object, only if it has not changed since it was read. */
export async function deleteObject(settings: CaldavSettings, object: DavObject, signal?: AbortSignal): Promise<void> {
  const response = await davRequest(settings, {
    method: "DELETE",
    url: object.url,
    ...(object.etag ? { headers: { "If-Match": object.etag } } : {}),
    ...(signal ? { signal } : {}),
  });
  if (response.status === 412) {
    throw new CaldavError("changed", "The event changed on the server since it was read. Nothing was deleted.", 412);
  }
  expectStatus(response, [200, 204], "Deleting the event");
}
