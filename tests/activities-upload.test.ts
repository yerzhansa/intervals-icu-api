import { afterAll, afterEach, beforeAll, describe, expect, expectTypeOf, it } from "vitest";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { IntervalsClient } from "../src/client.js";
import type { ActivityUpload } from "../src/resources/activities.js";

const BASE = "https://intervals.icu";
const UPLOAD_URL = `${BASE}/api/v1/athlete/synthetic-athlete/activities`;
const server = setupServer();

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const FIT_BYTES = new Uint8Array([0x0e, 0x10, 0x43, 0x08, 0x2e, 0x46, 0x49, 0x54]);
const uploadBody = {
  icu_athlete_id: "synthetic-athlete",
  id: "i1001",
  activities: [{ icu_athlete_id: "synthetic-athlete", id: "i1001" }],
};

function createClient(hooks = {}) {
  return new IntervalsClient({
    apiKey: "synthetic-key",
    athleteId: "synthetic-athlete",
    retry: { initialDelayMs: 1, maxDelayMs: 1, jitterFactor: 0 },
    hooks,
  });
}

interface Captured {
  query: URLSearchParams;
  file: File;
  contentType: string | null;
}

function captureUpload(status: number, body: unknown = uploadBody) {
  const captured: Captured[] = [];
  server.use(
    http.post(UPLOAD_URL, async ({ request }) => {
      const form = await request.formData();
      captured.push({
        query: new URL(request.url).searchParams,
        file: form.get("file") as File,
        contentType: request.headers.get("content-type"),
      });
      return HttpResponse.json(body, { status });
    }),
  );
  return captured;
}

describe("activities.upload", () => {
  it("sends the file as multipart with snake_case query params", async () => {
    const captured = captureUpload(201);

    const result = await createClient().activities.upload({
      file: FIT_BYTES,
      filename: "ride.fit",
      name: "Indoor ride",
      description: "Sweet spot",
      deviceName: "Enduragent Desktop",
      externalId: "enduragent:0193a5e2-7c1b-7000-8000-000000000001",
      pairedEventId: 4242,
    });

    expect(result.ok).toBe(true);
    const [request] = captured;
    expect(request.contentType).toMatch(/^multipart\/form-data; boundary=/);
    expect(request.file.name).toBe("ride.fit");
    expect(new Uint8Array(await request.file.arrayBuffer())).toEqual(FIT_BYTES);
    expect(Object.fromEntries(request.query)).toEqual({
      name: "Indoor ride",
      description: "Sweet spot",
      device_name: "Enduragent Desktop",
      external_id: "enduragent:0193a5e2-7c1b-7000-8000-000000000001",
      paired_event_id: "4242",
    });
  });

  it("omits query params that were not given", async () => {
    const captured = captureUpload(201);

    await createClient().activities.upload({
      file: new Blob(["<gpx/>"]),
      filename: "ride.gpx",
    });

    expect([...captured[0].query.keys()]).toEqual([]);
    expect(await captured[0].file.text()).toBe("<gpx/>");
  });

  it("returns camelCase ids and created: true on 201", async () => {
    captureUpload(201);

    const result = await createClient().activities.upload({
      file: FIT_BYTES.buffer,
      filename: "ride.FIT",
    });

    expect(result).toEqual({
      ok: true,
      value: {
        id: "i1001",
        icuAthleteId: "synthetic-athlete",
        activities: [{ id: "i1001", icuAthleteId: "synthetic-athlete" }],
        created: true,
      },
    });
    if (result.ok) expectTypeOf(result.value).toEqualTypeOf<ActivityUpload>();
  });

  it("returns created: false when the file was a duplicate (200)", async () => {
    captureUpload(200);

    const result = await createClient().activities.upload({ file: FIT_BYTES, filename: "a.tcx" });

    expect(result.ok && result.value.created).toBe(false);
  });

  it("defaults a missing activities list to empty", async () => {
    captureUpload(201, { id: "i1001" });

    const result = await createClient().activities.upload({ file: FIT_BYTES, filename: "a.fit" });

    expect(result.ok && result.value.activities).toEqual([]);
  });

  it("surfaces 403 as Forbidden with the required OAuth scope", async () => {
    captureUpload(403, { status: 403, error: "Access denied" });

    const result = await createClient().activities.upload({ file: FIT_BYTES, filename: "a.fit" });

    expect(result).toEqual({
      ok: false,
      error: {
        kind: "Forbidden",
        status: 403,
        body: { status: 403, error: "Access denied" },
        requiredScope: "ACTIVITY:WRITE",
      },
    });
  });

  it("keeps the server message on 422 decode errors", async () => {
    const body = { status: 422, error: "a.fit: FIT decode error" };
    captureUpload(422, body);

    const result = await createClient().activities.upload({ file: FIT_BYTES, filename: "a.fit" });

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatchObject({ kind: "Http", status: 422, body });
  });

  it("retries a 503 and re-sends the full file", async () => {
    let attempts = 0;
    const files: string[] = [];
    server.use(
      http.post(UPLOAD_URL, async ({ request }) => {
        attempts += 1;
        files.push(await ((await request.formData()).get("file") as File).text());
        return attempts === 1
          ? HttpResponse.json({}, { status: 503 })
          : HttpResponse.json(uploadBody, { status: 201 });
      }),
    );

    const result = await createClient().activities.upload({
      file: new Blob(["fit-bytes"]),
      filename: "a.fit",
    });

    expect(result.ok).toBe(true);
    expect(files).toEqual(["fit-bytes", "fit-bytes"]);
  });

  it("reports the templated path to hooks", async () => {
    captureUpload(201);
    const paths: string[] = [];

    await createClient({
      onRequest: ({ path }: { path: string }) => paths.push(path),
    }).activities.upload({ file: FIT_BYTES, filename: "a.fit.gz" });

    expect(paths).toEqual(["/athlete/{id}/activities"]);
  });

  it.each([
    ["filename", { file: FIT_BYTES, filename: "ride.txt" }],
    ["filename", { file: FIT_BYTES, filename: "ride.gz" }],
    ["pairedEventId", { file: FIT_BYTES, filename: "a.fit", pairedEventId: 1.5 }],
    ["pairedEventId", { file: FIT_BYTES, filename: "a.fit", pairedEventId: 2 ** 31 }],
    ["file", { file: "not-bytes", filename: "a.fit" }],
  ])("rejects a bad %s locally without a request", async (path, input) => {
    const result = await createClient().activities.upload(input as never);

    expect(result.ok).toBe(false);
    if (!result.ok && result.error.kind === "Validation") {
      expect(result.error.issues.map((issue) => issue.path)).toEqual([path]);
    } else {
      expect.fail("expected a Validation error");
    }
  });
});
