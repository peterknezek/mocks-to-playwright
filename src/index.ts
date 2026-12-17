import type { BrowserContext, Page, Route } from "@playwright/test";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
type Path = `${string}/${Method}`;

/**
 * Extracts the base URL from a path by removing the method suffix
 */
type ExtractBaseUrl<T extends Path> = T extends `${infer U}/${Method}` ? U : never;

/**
 * Maps methods to their allowed paths
 */
type MethodToPath<P extends Path> = {
  [M in Method]: ExtractBaseUrl<Extract<P, `${string}/${M}`>>;
};

export interface ReplyOptions {
  /**
   * HTTP status of the response, 200 by default.
   */
  status?: number;
  headers?: Record<string, string>;
  /**
   * Sent instead of the JSON, for example a PDF or HTML. Set its `Content-Type` in `headers`.
   */
  body?: string | Uint8Array;
}

/**
 * What `reply` returns. A class, so that it cannot be mistaken for JSON with a `status` of its own.
 */
class Reply {
  constructor(
    readonly json: unknown,
    readonly options: ReplyOptions
  ) {}
}

/**
 * Creates the whole response, where the JSON alone is not enough.
 * Without `json` and `body` the response is empty.
 */
export type ReplyFn = (json?: unknown, options?: ReplyOptions) => Reply;

const reply: ReplyFn = (json, options = {}) => new Reply(json, options);

const fulfill = (route: Route, json: unknown, { status = 200, headers, body }: ReplyOptions = {}) => {
  if (json === undefined || body !== undefined) {
    return route.fulfill({ status, headers, body: typeof body === "string" ? body : Buffer.from(body ?? "") });
  }
  // Playwright sets the type of most JSONs itself, but not of null, false, 0 and ""
  const withType = new Headers(headers);
  if (!withType.has("content-type")) {
    withType.set("content-type", "application/json");
  }
  return route.fulfill({ status, headers: Object.fromEntries(withType), json });
};

/**
 * Function that modifies the response data.
 * It returns the new JSON, or `reply(json, { status, headers, body })` for the whole response. It may be async.
 */
type ModifierFn<R> = (json: R, reply: ReplyFn) => any;

type MockImport = Promise<{ default: any }>;

/**
 * Registers a mock on a page or a browser context.
 * @example
 * ```ts
 * await mock.get('/api/user')(page)
 * await mock.get('/api/user')(context)
 * ```
 */
export type MockRoute = (target: Page | BrowserContext) => Promise<void>;

// "/client/" is the same endpoint as "/client", as it is for MSW
const withoutLastSlash = (pathname: string) => pathname.replace(/\/$/, "");

/**
 * A copy, because a modifier may change the JSON in place and the next request reads it again.
 * Generated mocks can always be copied; a handwritten one with a function cannot, and is passed as it is.
 */
const copyOf = (json: any) => {
  try {
    return structuredClone(json);
  } catch {
    return json;
  }
};

const createMocksRequest =
  <P extends Path>(options: CreateMockRoutesOptions<P>) =>
  <Res>(method: Method, pathname: string, modifier?: ModifierFn<Res>): MockRoute => {
    const { mocks, debug, origin } = options;
    const getMock = async (route: Route) => {
      const request = route.request();
      // page.route() does not filter by method, so other methods are left to the other routes.
      // Navigations are left alone too, so a page whose URL equals an API path still loads the app.
      if (request.method() !== method || request.isNavigationRequest()) {
        return route.fallback();
      }

      let data: any;
      try {
        const mockPath = `${pathname}/${method}` as P;
        data = await mocks[mockPath].then((res) => res.default);
        if (debug) {
          console.info(`[mocks-to-playwright] Mock file was loaded. [${method}]: "${pathname}"`);
        }
      } catch (error) {
        if (debug) {
          console.error(`[mocks-to-playwright] Mock file was not found. [${method}]: "${pathname}"`, error);
        }
        return route.fallback();
      }

      if (typeof modifier !== "function") {
        return fulfill(route, data);
      }

      // An error in the modifier is left to Playwright, which fails the test with it.
      const result = await modifier(copyOf(data), reply);
      return result instanceof Reply ? fulfill(route, result.json, result.options) : fulfill(route, result);
    };

    // Construct the URL from the given pathname and domain.
    const url = ((): { origin?: string; pathname: string } => {
      if (origin) {
        try {
          return new URL(pathname, origin);
        } catch (e) {
          if (debug) {
            console.error(
              `[mocks-to-playwright] Invalid URL. The provided option for a createMockRoutes, the URL's origin, has the issue. Values: [origin]: "${origin}" [pathname]: "${pathname}"`,
              e
            );
          }
        }
      }
      // Without an origin any origin matches; the base only normalizes the pathname the way the browser does.
      return { pathname: new URL(pathname, "http://localhost").pathname };
    })();

    // A predicate rather than a glob, because a glob matches the full URL, query string included.
    const matchesUrl = (requestUrl: URL) =>
      withoutLastSlash(requestUrl.pathname) === withoutLastSlash(url.pathname) &&
      (url.origin === undefined || requestUrl.origin === url.origin);

    return async (target) => {
      await target.route(matchesUrl, getMock);
    };
  };

type MockNamespace<P extends Path> = {
  get: <ResponseType = Record<string, any>>(
    uri: MethodToPath<P>["GET"],
    modifier?: ModifierFn<ResponseType>
  ) => MockRoute;
  post: <ResponseType = Record<string, any>>(
    uri: MethodToPath<P>["POST"],
    modifier?: ModifierFn<ResponseType>
  ) => MockRoute;
  put: <ResponseType = Record<string, any>>(
    uri: MethodToPath<P>["PUT"],
    modifier?: ModifierFn<ResponseType>
  ) => MockRoute;
  patch: <ResponseType = Record<string, any>>(
    uri: MethodToPath<P>["PATCH"],
    modifier?: ModifierFn<ResponseType>
  ) => MockRoute;
  delete: <ResponseType = Record<string, any>>(
    uri: MethodToPath<P>["DELETE"],
    modifier?: ModifierFn<ResponseType>
  ) => MockRoute;
};

const createMockNamespace = <P extends Path>(options: CreateMockRoutesOptions<P>): MockNamespace<P> => {
  const mocksRequest = createMocksRequest(options);
  return {
    /**
     * Mocks a GET request to the given URI.
     * @param uri The URI to intercept.
     * @param modifier A function that modifies the response data.
     * @returns A function that registers the mock on a page or a browser context.
     * @example
     * ```ts
     * await mock.get('/api/user')(page)
     * await mock.get('/api/user', (json) => ({ ...json, data: 'modified' }))(page)
     * await mock.get('/api/user', (json, reply) => reply({ ...json, data: 'modified' }, { status: 400 }))(page)
     * await mock.get('/api/user', (_json, reply) => reply(undefined, { status: 401 }))(page)
     * ```
     */
    get: <ResponseType = Record<string, any>>(uri: MethodToPath<P>["GET"], modifier?: ModifierFn<ResponseType>) =>
      mocksRequest("GET", uri, modifier),
    /**
     * Mocks a POST request to the given URI.
     * @param uri The URI to intercept.
     * @param modifier A function that modifies the response data.
     * @returns A function that registers the mock on a page or a browser context.
     * @example
     * ```ts
     * await mock.post('/api/user')(page)
     * await mock.post('/api/user', (json) => ({ ...json, data: 'modified' }))(page)
     * ```
     */
    post: <ResponseType = Record<string, any>>(uri: MethodToPath<P>["POST"], modifier?: ModifierFn<ResponseType>) =>
      mocksRequest("POST", uri, modifier),
    /**
     * Mocks a PUT request to the given URI.
     * @param uri The URI to intercept.
     * @param modifier A function that modifies the response data.
     * @returns A function that registers the mock on a page or a browser context.
     * @example
     * ```ts
     * await mock.put('/api/user')(page)
     * await mock.put('/api/user', (json) => ({ ...json, data: 'modified' }))(page)
     * ```
     */
    put: <ResponseType = Record<string, any>>(uri: MethodToPath<P>["PUT"], modifier?: ModifierFn<ResponseType>) =>
      mocksRequest("PUT", uri, modifier),
    /**
     * Mocks a PATCH request to the given URI.
     * @param uri The URI to intercept.
     * @param modifier A function that modifies the response data.
     * @returns A function that registers the mock on a page or a browser context.
     * @example
     * ```ts
     * await mock.patch('/api/user')(page)
     * await mock.patch('/api/user', (json) => ({ ...json, data: 'modified' }))(page)
     * ```
     */
    patch: <ResponseType = Record<string, any>>(uri: MethodToPath<P>["PATCH"], modifier?: ModifierFn<ResponseType>) =>
      mocksRequest("PATCH", uri, modifier),
    /**
     * Mocks a DELETE request to the given URI.
     * @param uri The URI to intercept.
     * @param modifier A function that modifies the response data.
     * @returns A function that registers the mock on a page or a browser context.
     * @example
     * ```ts
     * await mock.delete('/api/user')(page)
     * await mock.delete('/api/user', (json) => ({ ...json, data: 'modified' }))(page)
     * ```
     */
    delete: <ResponseType = Record<string, any>>(uri: MethodToPath<P>["DELETE"], modifier?: ModifierFn<ResponseType>) =>
      mocksRequest("DELETE", uri, modifier),
  };
};

interface CreateMockRoutesOptions<Paths extends Path> {
  /**
   * A record of mock imports for each path.
   * @example
   * ```ts
   * const mocks = {
   *   '/api/user/GET': import('./api/user/GET.json', { with: { type: 'json' } }),
   *   '/api/user/POST': import('./api/user/POST.json', { with: { type: 'json' } }),
   * } as const;
   * ```
   */
  mocks: Record<Paths, MockImport>;
  /**
   * A flag to enable debug logs.
   */
  debug?: boolean;
  /**
   * Origin of the URL, that is its scheme, its domain and its port.
   * Without it, requests to any origin are mocked.
   * @example "https://api.example.com"
   */
  origin?: string;
}

/**
 * Creates mock routes for Playwright with the given options.
 * @param options The options to create mock routes.
 * @example
 * ```ts
 * const mocks = {
 *   '/api/user/GET': import('./api/user/GET.json', { with: { type: 'json' } }),
 *   '/api/user/POST': import('./api/user/POST.json', { with: { type: 'json' } }),
 * } as const;
 *
 * const { mock } = createMockRoutes<keyof typeof mocks>({
 *   mocks,
 * });
 * ```
 */
export const createMockRoutes = <P extends Path>(options: CreateMockRoutesOptions<P>) => ({
  /**
   * A namespace to intercept and mock HTTP requests.
   *
   * @example
   * ```ts
   * await mock.get('/api')(page)
   * await mock.post('/api/user', modifier)(context)
   * ```
   */
  mock: createMockNamespace(options),
});

/**
 * Registers several mocks on a page or a browser context, in the given order.
 * Playwright checks the route registered last first, so a later mock wins over an earlier one.
 * @param target The page or the browser context.
 * @param routes The mocks to register.
 * @example
 * ```ts
 * const defaultMocks = [mock.get('/api/user'), mock.get('/api/user/settings')];
 *
 * test.beforeEach(async ({ page }) => {
 *   await applyMocks(page, defaultMocks);
 * });
 * ```
 */
export const applyMocks = async (target: Page | BrowserContext, routes: readonly MockRoute[]) => {
  for (const route of routes) {
    await route(target);
  }
};

/**
 * The whole response to one request. Without `json` and `body` it is empty.
 */
export interface Answer extends ReplyOptions {
  status: number;
  json?: unknown;
}

/**
 * Decides the response to a request. Without an answer, the request falls back to the other routes.
 */
export type AnswerRequest = (request: {
  method: string;
  /** The whole URL, with the query string. */
  url: string;
  /** What the app sent: the parsed JSON, the text when it is not JSON, or undefined for an empty body. */
  body: unknown;
}) => Answer | undefined | Promise<Answer | undefined>;

/**
 * The origin the way the browser writes it. Without a scheme, "localhost:3000" is still a valid URL,
 * but its origin is the text "null", which would match nothing without a word.
 */
const parseOrigin = (text: string) => {
  const origin = URL.canParse(text) ? new URL(text).origin : "null";
  if (origin === "null") {
    throw new TypeError(
      `[mocks-to-playwright] Invalid origin "${text}". Use the scheme, the domain and the port, such as "https://api.example.com".`
    );
  }
  return origin;
};

const parseBody = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return text || undefined;
  }
};

/**
 * Creates one route for every request to the given origins, with any method and path.
 * Unlike `mock.get()`, it needs no mock file: a function decides each response.
 * Navigations, the load of an iframe included, are left alone, as they are by the mocks.
 * @param origins The origins to intercept, that is the scheme, the domain and the port of each.
 * @param answer A function that decides the response.
 * @example
 * ```ts
 * await createAnswerRoute(['https://api.example.com'], ({ method, url }) => {
 *   const { pathname } = new URL(url);
 *   return method === 'GET' && pathname === '/client'
 *     ? { status: 200, json: { name: 'John' } }
 *     : { status: 501, json: { message: `No mock for ${method} ${pathname}` } };
 * })(page);
 * ```
 */
export const createAnswerRoute = (origins: readonly string[], answer: AnswerRequest): MockRoute => {
  const anyOrigin = origins.map(parseOrigin);

  return async (target) => {
    await target.route(
      (url) => anyOrigin.includes(url.origin),
      async (route) => {
        const request = route.request();
        const found = request.isNavigationRequest()
          ? undefined
          : await answer({
              method: request.method(),
              url: request.url(),
              body: parseBody(request.postData() ?? ""),
            });
        return found ? fulfill(route, found.json, found) : route.fallback();
      }
    );
  };
};
