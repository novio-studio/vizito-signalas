import { BudgetExceededError } from "../budget";

export const IPR_ORIGIN = "https://ipr.esveikata.lt";
const USER_AGENT = "VizitoSignalas/1.0 (+https://vizitosignalas.lt; labas@vizitosignalas.lt)";
const TIMEOUT_MS = 15_000;
const PAGE_SIZE = 50;
const MAX_PAGES = 20;

export type IprErrorType = "network" | "timeout" | "http_status" | "bad_shape";

export class IprError extends Error {
  constructor(
    readonly type: IprErrorType,
    message: string,
    readonly httpStatus?: number,
  ) {
    super(message);
    this.name = "IprError";
  }
}

export type Query = Record<string, string | number>;

export interface SummaryQuery {
  municipalityId: number;
  organizationId?: number;
  professionCode?: number;
  specialistId?: number;
  paymentType: number;
  referralNeedType: number;
  /** Only this service (the portal's own filter). */
  healthcareServiceId?: number | string;
  /** Only slots from leftBound to rightBound (epoch ms, inclusive): counts and earliest time cover just this range. */
  leftBound?: number;
  rightBound?: number;
}

export interface SummaryGroup {
  organizationId: number | string;
  organizationName?: string;
  practitionerId?: number | string | null;
  fundType?: { type?: string } | null;
  referralNeed?: { type?: string } | null;
  healthcareServiceId: number | string;
  healthcareServiceName: string;
  appointmentMethodId: number | string;
  earliestTime: number;
  periodTimesCount: number;
  [key: string]: unknown;
}

export interface CalendarQuery {
  organizationId: number;
  healthCareServiceId: number | string;
  appointmentMethodId: number | string;
  paymentType: number;
  referralNeedType: number;
  leftBound: number;
  rightBound: number;
  practitionerId?: number;
}

export interface CalendarDate {
  appointmentDate: number;
  [key: string]: unknown;
}

export interface AppointmentSlot {
  id: number | string;
  date: number;
  specialist: { id: number | string; fullName: string } | null;
  [key: string]: unknown;
}

export interface ClientOptions {
  fetch?: typeof fetch;
  /** Lower the pagination cap (never above MAX_PAGES). */
  maxPages?: number;
}

export interface JsonResult<T> {
  status: number;
  body: T;
}

export class IprClient {
  private readonly fetchFn: typeof fetch;
  private readonly maxPages: number;

  constructor(options: ClientOptions = {}) {
    this.fetchFn = options.fetch ?? ((input, init) => fetch(input, init));
    this.maxPages = Math.min(options.maxPages ?? MAX_PAGES, MAX_PAGES);
  }

  async getJson(path: string, query: Query): Promise<JsonResult<unknown>> {
    // The unfiltered specialists list is ~18 MB: never request it.
    if (path === "searchesNew/specialists" && !query.organizationId) throw new RangeError("specialists need an organizationId");
    const url = new URL("/api/" + path, IPR_ORIGIN);
    for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
    let response: Response;
    try {
      response = await this.fetchFn(url.href, {
        method: "GET",
        headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      if (error instanceof BudgetExceededError) throw error;
      const name = (error as { name?: string } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new IprError("timeout", `IPR did not respond within ${TIMEOUT_MS / 1000} s`);
      }
      throw new IprError("network", "IPR request failed: " + String((error as Error)?.message ?? error));
    }
    if (!response.ok) {
      throw new IprError("http_status", `IPR returned HTTP ${response.status}`, response.status);
    }
    try {
      return { status: response.status, body: await response.json() };
    } catch {
      throw new IprError("bad_shape", "IPR response is not valid JSON", response.status);
    }
  }

  /** Fetches pages of `{ data: [...] }` until a short page or the page cap. */
  async getPages(path: string, query: Query): Promise<JsonResult<unknown[]>> {
    const items: unknown[] = [];
    let status = 0;
    for (let page = 0; page < this.maxPages; page++) {
      const result = await this.getJson(path, { ...query, page, size: PAGE_SIZE });
      status = result.status;
      const data = (result.body as { data?: unknown } | null)?.data;
      if (!Array.isArray(data)) throw new IprError("bad_shape", `${path}: expected { data: [] }`, status);
      items.push(...data);
      if (data.length < PAGE_SIZE) return { status, body: items };
    }
    throw new IprError("bad_shape", `${path}: more than ${this.maxPages} pages`, status);
  }

  /** GET /api/searches/appointments/times */
  async searchSummary(query: SummaryQuery): Promise<JsonResult<SummaryGroup[]>> {
    const result = await this.getPages("searches/appointments/times", compact(query));
    for (const group of result.body) {
      if (!isSummaryGroup(group)) throw new IprError("bad_shape", "summary group is missing fields", result.status);
    }
    return result as JsonResult<SummaryGroup[]>;
  }

  /** GET /api/appointments/dates/public */
  async calendarDates(query: CalendarQuery): Promise<JsonResult<CalendarDate[]>> {
    const result = await this.getJson("appointments/dates/public", compact(query));
    const body = result.body;
    if (!Array.isArray(body) || !body.every((d) => isRecord(d) && Number.isFinite(d.appointmentDate))) {
      throw new IprError("bad_shape", "calendar: expected [{ appointmentDate }]", result.status);
    }
    return { status: result.status, body: body as CalendarDate[] };
  }

  /** GET /api/appointments/public */
  async daySlots(query: CalendarQuery & { date: number }): Promise<JsonResult<AppointmentSlot[]>> {
    const result = await this.getPages("appointments/public", { ...compact(query), attribute: 0 });
    for (const slot of result.body) {
      if (!isRecord(slot) || slot.id == null || !Number.isFinite(slot.date)) {
        throw new IprError("bad_shape", "slot is missing id or date", result.status);
      }
    }
    return result as JsonResult<AppointmentSlot[]>;
  }
}

function compact(query: object): Query {
  const out: Query = {};
  for (const [key, value] of Object.entries(query)) {
    if (typeof value === "string" || typeof value === "number") out[key] = value;
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isSummaryGroup(value: unknown): value is SummaryGroup {
  return (
    isRecord(value) &&
    typeof value.healthcareServiceName === "string" &&
    Number.isFinite(value.earliestTime) &&
    Number.isFinite(value.periodTimesCount) &&
    value.healthcareServiceId != null &&
    value.appointmentMethodId != null
  );
}

const vilniusFormat = new Intl.DateTimeFormat("sv-SE", {
  timeZone: "Europe/Vilnius",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});

/** Formats epoch milliseconds as "YYYY-MM-DD HH:mm" in Europe/Vilnius. */
export function formatVilnius(ms: number): string {
  return vilniusFormat.format(ms);
}
