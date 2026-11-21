import type { SummaryQuery } from "../ipr/client";

/** What a watch looks for. Stored as watches.criteria_json. */
export interface WatchCriteria {
  municipalityId: number;
  organizationId?: number;
  professionCode?: number;
  specialistId?: number;
  /** 0 = all payment types. */
  paymentType?: number;
  /** 0 = no referral restriction. */
  referralNeedType?: number;
  /** Children's services are ignored unless this is true. */
  includeChildren?: boolean;
  /** Human label shown in notifications, e.g. "Dermatovenerologas". Not part of query_key. */
  label?: string;
  /** Organization name for titles, e.g. "VšĮ Kauno klinikos". Not part of query_key. */
  organizationName?: string;
  /** Municipality name for titles when no organization is chosen, e.g. "Kauno m.". Not part of query_key. */
  municipalityName?: string;
}

/** The IPR summary query for a watch. Only these fields go into query_key. */
export function summaryQuery(c: WatchCriteria): SummaryQuery {
  const q: SummaryQuery = {
    municipalityId: c.municipalityId,
    paymentType: c.paymentType ?? 0,
    referralNeedType: c.referralNeedType ?? 0,
  };
  if (c.organizationId != null) q.organizationId = c.organizationId;
  if (c.professionCode != null) q.professionCode = c.professionCode;
  if (c.specialistId != null) q.specialistId = c.specialistId;
  return q;
}

/** Stable hash of the summary query params; watches with equal keys share one IPR summary call. */
export async function queryKey(c: WatchCriteria): Promise<string> {
  const q = summaryQuery(c) as unknown as Record<string, number>;
  const canonical = Object.keys(q)
    .sort()
    .map((k) => `${k}=${q[k]}`)
    .join("&");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  return [...new Uint8Array(digest).slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const CHILDREN = /vaikams|vaikų/iu;

export function isChildrenService(name: string): boolean {
  return CHILDREN.test(name);
}
