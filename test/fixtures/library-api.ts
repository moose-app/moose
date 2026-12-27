import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import type { Config } from "../../src/config/index.js";
import { ApiDocument } from "../../src/apis/document.js";
import { ApiRules, lockText } from "../../src/apis/rules.js";

// An invented library service: its OpenAPI document, its rules file and a server, for the tests of src/apis.

const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: object) => ({ content: { "application/json": { schema } } });
const ok = (schema?: object) => ({ "200": { description: "ok", ...(schema && json(schema)) } });
const branch = { name: "branch", in: "path", required: true, schema: { type: "string" } };
const id = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });

export const document = (): Record<string, any> => ({
  openapi: "3.0.3",
  info: { title: "Library", version: "1" },
  paths: {
    "/v1/branches/{branch}/books": {
      parameters: [branch],
      get: {
        operationId: "ListBooks",
        tags: ["Catalog"],
        summary: "List books",
        parameters: [
          { name: "limit", in: "query", schema: { type: "integer", maximum: 100 } },
          { name: "genre", in: "query", schema: { type: "array", items: { type: "string", enum: ["novel", "poetry"] } } },
          { name: "X-Trace", in: "header", schema: { type: "string" } },
        ],
        responses: ok({ type: "object", properties: { items: { type: "array", items: ref("Book") }, next_page_token: { type: "string" } } }),
      },
      post: { operationId: "AddBook", tags: ["Catalog"], summary: "Add a book", requestBody: { required: true, ...json(ref("Book")) }, responses: ok(ref("Book")) },
    },
    "/v1/branches/{branch}/cards": {
      parameters: [branch],
      get: { operationId: "ListCards", tags: ["Cards"], summary: "List reader cards", responses: ok({ type: "object", properties: { cards: { type: "array", items: ref("Card") } } }) },
      post: { operationId: "CreateCard", tags: ["Cards"], summary: "Create a reader card", requestBody: { required: true, ...json(ref("NewCard")) }, responses: ok({ type: "object", properties: { id: { type: "string" }, key: { type: "string" } } }) },
    },
    "/v1/branches/{branch}/cards/{card}": {
      parameters: [branch, id("card")],
      get: { operationId: "GetCard", tags: ["Cards"], summary: "Get one card", responses: ok({ type: "object", properties: { holder: { type: "string" }, updated_at: { type: "string" } } }) },
      delete: { operationId: "DeleteCard", tags: ["Cards"], summary: "Delete a card", responses: { "204": { description: "gone" } } },
    },
    // A fixed path beside the template: `batch` as a card's id would lead here.
    "/v1/branches/{branch}/cards/batch": { parameters: [branch], delete: { operationId: "DeleteAllCards", tags: ["Cards"], summary: "Delete all cards", responses: { "204": { description: "gone" } } } },
    "/v1/branches/{branch}/shelves/{shelf}": {
      parameters: [branch, id("shelf")],
      get: { operationId: "GetShelf", tags: ["Shelves"], summary: "Get a shelf", responses: ok(ref("Shelf")) },
      put: { operationId: "UpdateShelf", tags: ["Shelves"], summary: "Update a shelf", requestBody: { required: true, ...json(ref("ShelfUpdate")) }, responses: ok({ type: "object", properties: { ok: { type: "boolean" } } }) },
    },
    "/v1/branches/{branch}/shelves/{shelf}/lend": {
      parameters: [branch, id("shelf")],
      post: { operationId: "LendShelf", tags: ["Shelves"], summary: "Lend a shelf", responses: ok({ type: "object", properties: { ok: { type: "boolean" } } }) },
    },
    "/v1/branches/{branch}/reset-link": { parameters: [branch], get: { operationId: "GetResetLink", tags: ["Cards"], summary: "Get a reset link", responses: ok({ type: "object", properties: { url: { type: "string" } } }) } },
    "/v1/branches/{branch}/stats": { parameters: [branch], get: { operationId: "GetStats", tags: ["Catalog"], summary: "Statistics", responses: { "200": { description: "numbers" } } } },
    "/v1/branches/{branch}/search": {
      parameters: [branch],
      post: { operationId: "SearchBooks", tags: ["Catalog"], summary: "Search books", "x-library": { readOnly: true }, responses: ok({ type: "object", properties: { items: { type: "array", items: ref("Book") } } }) },
    },
    "/v1/branches/{branch}/import": { parameters: [branch], post: { operationId: "ImportBooks", tags: ["Imports"], summary: "Import", requestBody: { content: { "application/json": {} } }, responses: ok() } },
    "/v1/health": { get: { operationId: "Health", tags: ["Catalog"], summary: "Health", responses: ok({ type: "object", properties: { status: { type: "string" } } }) } },
  },
  components: {
    schemas: {
      Book: { type: "object", required: ["title"], properties: { title: { type: "string" }, example: { type: "string", nullable: true }, branch: { type: "string" }, next: ref("Book") } },
      Card: { type: "object", properties: { holder: { type: "string" }, access_token: { type: "string" } } },
      NewCard: { type: "object", required: ["holder"], properties: { holder: { type: "string" }, note: { type: "string", nullable: true }, labels: { type: "object" }, password: { type: "string" } } },
      Shelf: { type: "object", properties: { description: { type: "string" }, readers: { type: "array", items: { type: "string" } }, permissions: { type: "array", items: { type: "string" } }, updated_at: { type: "string" } } },
      ShelfUpdate: { allOf: [{ type: "object", properties: { description: { type: "string" } } }, { type: "object", properties: { readers: { type: "array", items: { type: "string" } }, permissions: { type: "array", items: { type: "string" } } } }] },
    },
  },
});

export const RULES = `
scope: { branch: [east, west] }
refuse:
  - { tags: [Imports], reason: imported elsewhere }
  - { operations: [UpdateShelf], fields: [permissions], reason: set by a person }
  - { operations: [LendShelf], unless: { shelf: [archive] }, reason: only the archive is lent }
  - { paths: ["*/batch"], reason: too wide for one approval }
refuse_reads:
  - { operations: [GetResetLink], reason: returns a credential }
allow_reads: [ListCards]
protected: ["library-bot*"]
flag:
  - { tags: [Shelves], as: grants_access }
show:
  - { operations: [UpdateShelf], fields: [permissions] }
volatile: [updated_at]
`;

export const parsed = (doc: object = document()) => ApiDocument.parse(JSON.stringify(doc), { readHint: "/x-library/readOnly" });
export const LOCK = lockText(ApiRules.load(RULES, parsed(), undefined));

export interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage["headers"];
}

/** Serves the document and the objects; `answers` replaces what a `METHOD url` gets. */
export async function libraryServer(o: { doc?: () => object; answers?: Record<string, { status?: number; body?: unknown; headers?: Record<string, string>; raw?: string }> } = {}) {
  const seen: Seen[] = [];
  const answers = o.answers ?? {};
  const server = createServer((req, res) => {
    seen.push({ method: req.method!, url: req.url!, headers: req.headers });
    const a = answers[`${req.method} ${req.url}`] ?? (req.url === "/openapi.json" ? { body: (o.doc ?? document)() } : { status: 404, body: { message: "no such thing" } });
    res.writeHead(a.status ?? 200, { "content-type": "application/json", ...a.headers });
    res.end(a.raw ?? (a.body === undefined ? "" : JSON.stringify(a.body)));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, seen, answers, close: () => new Promise((r) => server.close(r)) };
}

export const apiConfig = (url: string): Config["apis"][string] => ({
  environment: "test",
  production: false,
  baseUrl: url,
  spec: `${url}/openapi.json`,
  headersFromEnv: { Authorization: "LIBRARY_READ" },
  readHint: "/x-library/readOnly",
  rules: "library.yaml",
});
