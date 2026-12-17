import { expect, test, type Page } from "@playwright/test";
import { createAnswerRoute, createMockRoutes } from "../src/index.js";
import { API_ORIGIN, APP_ORIGIN, openApp } from "./app.js";
import mocks from "./mocks/mocks.js";
import client from "./mocks/api/client/GET.json" with { type: "json" };

const { mock } = createMockRoutes<keyof typeof mocks>({ mocks, origin: API_ORIGIN });

const send = (page: Page, path: string, init: { method?: string; body?: string } = {}) =>
  page.evaluate(
    async ({ url, init }) => {
      const response = await fetch(url, init);
      return { status: response.status, type: response.headers.get("content-type"), text: await response.text() };
    },
    { url: `${API_ORIGIN}${path}`, init }
  );

test.beforeEach(async ({ page }) => {
  await openApp(page);
});

test.describe("reply", () => {
  test("sends the JSON with a status", async ({ page }) => {
    await mock.get("/client", ({ name }, reply) => reply({ name }, { status: 400 }))(page);

    expect(await send(page, "/client")).toEqual({
      status: 400,
      type: "application/json",
      text: JSON.stringify({ name: client.name }),
    });
  });

  test("without JSON sends an empty body", async ({ page }) => {
    await mock.get("/client", (_client, reply) => reply(undefined, { status: 401 }))(page);
    expect(await send(page, "/client")).toEqual({ status: 401, type: null, text: "" });

    await mock.get("/client", (_client, reply) => reply(undefined, { status: 204 }))(page);
    expect(await send(page, "/client")).toEqual({ status: 204, type: null, text: "" });
  });

  test("keeps null as JSON", async ({ page }) => {
    await mock.get("/client", (_client, reply) => reply(null))(page);

    expect(await send(page, "/client")).toEqual({ status: 200, type: "application/json", text: "null" });
  });

  for (const [name, body] of [
    ["text", "<p>Terms</p>"],
    ["bytes", new TextEncoder().encode("<p>Terms</p>")],
  ] as const) {
    test(`sends a body of ${name} instead of the JSON`, async ({ page }) => {
      const headers = { "Content-Type": "text/html" };
      await mock.get("/client", (json, reply) => reply(json, { body, headers }))(page);

      expect(await send(page, "/client")).toEqual({ status: 200, type: "text/html", text: "<p>Terms</p>" });
    });
  }
});

test("serves a path with a slash at the end", async ({ page }) => {
  await mock.get("/client")(page);

  expect((await send(page, "/client/")).status).toBe(200);
});

test.describe("createAnswerRoute", () => {
  test("asks for every method and path of its origins, with what the app sent", async ({ page }) => {
    const asked: unknown[] = [];
    await createAnswerRoute([API_ORIGIN], (request) => {
      asked.push(request);
      return { status: 501, json: { message: "No mock" } };
    })(page);

    expect(await send(page, "/client/1?page=2")).toEqual({
      status: 501,
      type: "application/json",
      text: '{"message":"No mock"}',
    });
    await send(page, "/", { method: "PATCH", body: '{"age":17}' });
    await send(page, "/", { method: "POST", body: "age=17" });

    expect(asked).toEqual([
      { method: "GET", url: `${API_ORIGIN}/client/1?page=2`, body: undefined },
      { method: "PATCH", url: `${API_ORIGIN}/`, body: { age: 17 } },
      { method: "POST", url: `${API_ORIGIN}/`, body: "age=17" },
    ]);
  });

  test("without an answer, and for other origins, falls back to the other routes", async ({ page }) => {
    await mock.get("/client")(page);
    let asked = 0;
    await createAnswerRoute([API_ORIGIN], async () => {
      asked += 1;
      return undefined;
    })(page);

    expect(JSON.parse((await send(page, "/client")).text)).toEqual(client);
    expect(await page.evaluate(async () => (await fetch("/client")).status)).toBe(404);
    expect(asked).toBe(1);
  });

  test("does not answer navigation requests", async ({ page }) => {
    await createAnswerRoute([APP_ORIGIN], () => ({ status: 200, json: {} }))(page);

    expect((await page.goto(`${APP_ORIGIN}/client`))?.status()).toBe(404);
  });

  test("does not answer the load of an iframe", async ({ page }) => {
    await createAnswerRoute([API_ORIGIN], () => ({ status: 200, json: {} }))(page);

    const [response] = await Promise.all([
      page.waitForResponse(`${API_ORIGIN}/terms`),
      page.evaluate((src) => {
        document.body.append(Object.assign(document.createElement("iframe"), { src }));
      }, `${API_ORIGIN}/terms`),
    ]);
    expect(response.status()).toBe(404);
  });
});
