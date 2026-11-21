/** Thrown when a run has used up its outgoing-request budget. */
export class BudgetExceededError extends Error {
  constructor() {
    super("subrequest budget exhausted");
    this.name = "BudgetExceededError";
  }
}

/** Wraps fetch so every outgoing request counts against a fixed budget. */
export class SubrequestBudget {
  used = 0;

  constructor(
    readonly limit: number,
    private readonly fetchFn: typeof fetch,
  ) {}

  get remaining(): number {
    return this.limit - this.used;
  }

  readonly fetch: typeof fetch = (input, init) => {
    if (this.used >= this.limit) return Promise.reject(new BudgetExceededError());
    this.used++;
    return this.fetchFn(input, init);
  };
}

/** Wraps fetch so at most `max` requests are in flight at once; the rest wait their turn. */
export function limitConcurrency(fetchFn: typeof fetch, max: number): typeof fetch {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (input, init) => {
    // A finishing request hands its slot straight to the next waiter, so the count never overshoots.
    if (active >= max) await new Promise<void>((resolve) => waiting.push(resolve));
    else active++;
    try {
      return await fetchFn(input, init);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}
