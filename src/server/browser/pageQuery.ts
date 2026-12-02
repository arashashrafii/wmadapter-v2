/**
 * Runs a DOM query inside a provider page without shipping Node-only helpers.
 *
 * Why this exists: Playwright serializes the callback passed to
 * `page.evaluate()` and runs it in the browser, where nothing from Node exists.
 * Any local arrow/function declared inside such a callback is rewritten by
 * tsx/esbuild through a `__name()` helper, so the page throws
 * `ReferenceError: __name is not defined` and every probe fails silently.
 *
 * This helper declares a function through `new Function` instead: esbuild never
 * instruments the created function, closures over the outer parameters still
 * work, and `source` is returned for assertions that the callback stays
 * helper-free. Only use DOM APIs inside the callback - no Node globals.
 */
export class PageQuery<T, A = void> {
  readonly source: string;
  private readonly fn: (document: Document, arg: A) => T;

  constructor(body: (arg: A) => T) {
    this.source = body.toString();
    this.fn = new Function("document", "arg", `return (${this.source})(arg);`) as (
      document: Document,
      arg: A,
    ) => T;
  }

  /** Executes the query against a fake or real document (used by unit tests). */
  async run(documentLike: unknown, arg: A): Promise<T> {
    return this.fn(documentLike as Document, arg);
  }

  /** Serializes to a self-contained function Playwright can evaluate in-page. */
  toPageFunction(): (arg: A) => T {
    return new Function("document", "arg", `return (${this.source})(arg);`) as unknown as (arg: A) => T;
  }
}