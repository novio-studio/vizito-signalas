import { IprClient, IprError, formatVilnius, type ClientOptions, type SummaryQuery } from "./client";

export const PROBE_QUERY: SummaryQuery = {
  municipalityId: 6,
  organizationId: 1000097423,
  professionCode: 221210,
  paymentType: 0,
  referralNeedType: 0,
};

export interface ProbeGroup {
  healthcareServiceName: string;
  earliestTime: string;
  periodTimesCount: number;
}

export type ProbeResult =
  | { status: number; groups: ProbeGroup[] }
  | { error: { type: string; message: string; httpStatus?: number } };

/** Runs the single summary query. Pagination is capped at 3 requests. */
export async function runProbe(options: ClientOptions = {}): Promise<ProbeResult> {
  const client = new IprClient({ ...options, maxPages: 3 });
  try {
    const { status, body } = await client.searchSummary(PROBE_QUERY);
    return {
      status,
      groups: body.map((g) => ({
        healthcareServiceName: g.healthcareServiceName,
        earliestTime: formatVilnius(g.earliestTime),
        periodTimesCount: g.periodTimesCount,
      })),
    };
  } catch (error) {
    if (error instanceof IprError) {
      return {
        error: {
          type: error.type,
          message: error.message,
          ...(error.httpStatus !== undefined && { httpStatus: error.httpStatus }),
        },
      };
    }
    return { error: { type: "unknown", message: String(error) } };
  }
}
