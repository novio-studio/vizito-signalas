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
