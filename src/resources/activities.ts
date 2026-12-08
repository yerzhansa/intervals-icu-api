import * as v from "valibot";
import {
  normalizeActivityStreams,
  type NormalizedActivityStreams,
} from "../analysis/activity-streams.js";
import type {
  BinaryDownload,
  BinaryMetadataOptions,
  BinaryOnlyOptions,
  SensorDownloadMetadataOptions,
  SensorDownloadOptions,
} from "../download.js";
import type { components } from "../generated/schema.js";
import { encodePathSegment } from "../path.js";
import { err, ok, type Result, type ValidationIssue } from "../result.js";
import {
  ActivitySchema,
  ActivityUploadResponseSchema,
  type Activity,
  type ActivityUploadResponseWire,
} from "../schemas/activity.js";
import {
  ActivityStreamSchema,
  type ActivityStream,
  type GetStreamsOptions,
} from "../schemas/activity-stream.js";
import { camelCaseKeys, type CamelCaseKeys } from "../transform.js";
import { ActivityAnalyticsResource } from "./activity-analytics.js";

export type ActivityIntervalsWire = components["schemas"]["IntervalsDTO"];
export type ActivityIntervals = CamelCaseKeys<ActivityIntervalsWire>;

export interface ActivityUploadInput {
  file: Blob | ArrayBuffer | Uint8Array;
  /** Intervals.icu picks the parser from the extension: `.fit`, `.tcx` or `.gpx`, optionally `.gz`, or `.zip`. */
  filename: string;
  name?: string;
  description?: string;
  deviceName?: string;
  /** Your system's id for the activity, e.g. `enduragent:<uuidv7>`. */
  externalId?: string;
  /** Calendar workout event to pair the activity with. */
  pairedEventId?: number;
}

export type ActivityUpload = CamelCaseKeys<ActivityUploadResponseWire> & {
  /** `true` on HTTP 201. `false` means the file already existed when the call finished. */
  created: boolean;
};

const UPLOAD_PATH = "/athlete/{id}/activities";
const UPLOAD_SCOPE = "ACTIVITY:WRITE";
const UPLOAD_FILENAME = /\.(?:(?:fit|tcx|gpx)(?:\.gz)?|zip)$/i;
const INT32_MAX = 2_147_483_647;

export class ActivitiesResource extends ActivityAnalyticsResource {
  /**
   * Upload an activity file. Intervals.icu dedupes by file hash, so this retries like an
   * idempotent call; a retried upload whose first attempt landed returns `created: false`.
   * Reconcile on `externalId`, not `created`. A 403 carries `requiredScope: "ACTIVITY:WRITE"`.
   */
  async upload(input: ActivityUploadInput): Promise<Result<ActivityUpload>> {
    const issues = uploadInputIssues(input);
    if (issues.length > 0) return this.http.rejectValidation("POST", UPLOAD_PATH, issues);

    const file =
      input.file instanceof Blob
        ? input.file
        : new Blob([input.file instanceof ArrayBuffer ? input.file : new Uint8Array(input.file)]);
    const result = await this.http.request(
      `/api/v1/athlete/${encodePathSegment(this.athleteId)}/activities`,
      {
        method: "POST",
        hookPath: UPLOAD_PATH,
        retry: "idempotent",
        query: {
          name: input.name,
          description: input.description,
          device_name: input.deviceName,
          external_id: input.externalId,
          paired_event_id: input.pairedEventId,
        },
        bodyFactory: () => {
          const form = new FormData();
          form.append("file", file, input.filename);
          return form;
        },
        schema: ActivityUploadResponseSchema,
      },
    );
    if (!result.ok) {
      return result.error.kind === "Forbidden"
        ? err({ ...result.error, requiredScope: UPLOAD_SCOPE })
        : result;
    }
    return ok({
      ...camelCaseKeys(result.value.data),
      created: result.value.response.status === 201,
    });
  }

  async list(query: {
    oldest: string;
    newest?: string;
    limit?: number;
    fields?: string[];
  }): Promise<Result<Activity[]>> {
    return this.http.requestJson(
      "GET",
      "/athlete/{id}/activities",
      (signal) =>
        this.api.GET("/api/v1/athlete/{id}/activities", {
          params: { path: { id: this.athleteId }, query },
          signal,
        }),
      v.array(ActivitySchema),
    );
  }

  async get(activityId: string): Promise<Result<Activity>> {
    return this.http.requestJson(
      "GET",
      "/activity/{id}",
      (signal) =>
        this.api.GET("/api/v1/activity/{id}", {
          params: { path: { id: activityId } },
          signal,
        }),
      ActivitySchema,
    );
  }

  /** @deprecated Pass `{ types, includeDefaults }` instead. */
  async getStreams(activityId: string, types: readonly string[]): Promise<Result<ActivityStream[]>>;
  async getStreams(
    activityId: string,
    options?: GetStreamsOptions,
  ): Promise<Result<ActivityStream[]>>;
  async getStreams(
    activityId: string,
    typesOrOptions: readonly string[] | GetStreamsOptions = {},
  ): Promise<Result<ActivityStream[]>> {
    const options: GetStreamsOptions = Array.isArray(typesOrOptions)
      ? { types: typesOrOptions }
      : (typesOrOptions as GetStreamsOptions);
    const query = {
      ...(options.types === undefined ? {} : { types: [...options.types] }),
      ...(options.includeDefaults === undefined
        ? {}
        : { includeDefaults: options.includeDefaults }),
    };

    return this.http.requestJson(
      "GET",
      "/activity/{id}/streams",
      (signal) =>
        this.api.GET("/api/v1/activity/{id}/streams{ext}", {
          params: {
            path: { id: activityId, ext: ".json" },
            query,
          },
          signal,
        }),
      v.array(ActivityStreamSchema),
    );
  }

  async getStreamMap(
    activityId: string,
    options: GetStreamsOptions = {},
  ): Promise<Result<NormalizedActivityStreams>> {
    const result = await this.getStreams(activityId, options);
    return result.ok ? ok(normalizeActivityStreams(result.value)) : result;
  }

  async getIntervals(activityId: string): Promise<Result<ActivityIntervals>> {
    return this.http.requestJson<ActivityIntervalsWire>(
      "GET",
      "/activity/{id}/intervals",
      (signal) =>
        this.api.GET("/api/v1/activity/{id}/intervals", {
          params: { path: { id: activityId } },
          signal,
        }),
    );
  }

  async downloadFile(activityId: string): Promise<Result<ArrayBuffer>>;
  async downloadFile(
    activityId: string,
    options: BinaryMetadataOptions,
  ): Promise<Result<BinaryDownload>>;
  async downloadFile(activityId: string, options?: BinaryOnlyOptions): Promise<Result<ArrayBuffer>>;
  async downloadFile(
    activityId: string,
    options: BinaryOnlyOptions | BinaryMetadataOptions = {},
  ): Promise<Result<ArrayBuffer | BinaryDownload>> {
    const urlPath = `/api/v1/activity/${encodePathSegment(activityId)}/file`;
    return options.includeMetadata
      ? this.http.requestBinaryDownload("GET", "/activity/{id}/file", urlPath)
      : this.http.requestBinary("GET", "/activity/{id}/file", urlPath);
  }

  async downloadFitFile(activityId: string): Promise<Result<ArrayBuffer>>;
  async downloadFitFile(
    activityId: string,
    options: SensorDownloadMetadataOptions,
  ): Promise<Result<BinaryDownload>>;
  async downloadFitFile(
    activityId: string,
    options?: SensorDownloadOptions,
  ): Promise<Result<ArrayBuffer>>;
  async downloadFitFile(
    activityId: string,
    options: SensorDownloadOptions | SensorDownloadMetadataOptions = {},
  ): Promise<Result<ArrayBuffer | BinaryDownload>> {
    const urlPath = withSensorQuery(
      `/api/v1/activity/${encodePathSegment(activityId)}/fit-file`,
      options,
    );
    return options.includeMetadata
      ? this.http.requestBinaryDownload("GET", "/activity/{id}/fit-file", urlPath)
      : this.http.requestBinary("GET", "/activity/{id}/fit-file", urlPath);
  }

  async downloadGpxFile(activityId: string): Promise<Result<ArrayBuffer>>;
  async downloadGpxFile(
    activityId: string,
    options: SensorDownloadMetadataOptions,
  ): Promise<Result<BinaryDownload>>;
  async downloadGpxFile(
    activityId: string,
    options?: SensorDownloadOptions,
  ): Promise<Result<ArrayBuffer>>;
  async downloadGpxFile(
    activityId: string,
    options: SensorDownloadOptions | SensorDownloadMetadataOptions = {},
  ): Promise<Result<ArrayBuffer | BinaryDownload>> {
    const urlPath = withSensorQuery(
      `/api/v1/activity/${encodePathSegment(activityId)}/gpx-file`,
      options,
    );
    return options.includeMetadata
      ? this.http.requestBinaryDownload("GET", "/activity/{id}/gpx-file", urlPath)
      : this.http.requestBinary("GET", "/activity/{id}/gpx-file", urlPath);
  }

  async exportCsv(query?: { oldest?: string; newest?: string }): Promise<Result<string>> {
    const qs = new URLSearchParams();
    if (query?.oldest) qs.set("oldest", query.oldest);
    if (query?.newest) qs.set("newest", query.newest);
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    const result = await this.http.requestBinary(
      "GET",
      "/athlete/{id}/activities.csv",
      `/api/v1/athlete/${encodePathSegment(this.athleteId)}/activities.csv${suffix}`,
    );
    if (!result.ok) return result;
    return { ok: true, value: new TextDecoder().decode(result.value) };
  }
}

function uploadInputIssues(input: ActivityUploadInput): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  if (
    !(
      input.file instanceof Blob ||
      input.file instanceof ArrayBuffer ||
      input.file instanceof Uint8Array
    )
  ) {
    issues.push({
      path: "file",
      message: "Upload file must be binary data",
      expected: "Blob, ArrayBuffer or Uint8Array",
      received: typeof input.file,
    });
  }
  if (typeof input.filename !== "string" || !UPLOAD_FILENAME.test(input.filename)) {
    issues.push({
      path: "filename",
      message: "Upload filename must name a supported activity file",
      expected: ".fit, .tcx or .gpx (optionally .gz), or .zip",
      received: input.filename,
    });
  }
  const eventId = input.pairedEventId;
  if (
    eventId !== undefined &&
    !(Number.isInteger(eventId) && eventId > 0 && eventId <= INT32_MAX)
  ) {
    issues.push({
      path: "pairedEventId",
      message: "Paired event id must be a positive int32",
      expected: "integer between 1 and 2147483647",
      received: eventId,
    });
  }
  return issues;
}

function withSensorQuery(
  urlPath: string,
  options: SensorDownloadOptions | SensorDownloadMetadataOptions,
): string {
  const query = new URLSearchParams();
  if (options.power !== undefined) query.set("power", String(options.power));
  if (options.hr !== undefined) query.set("hr", String(options.hr));
  const suffix = query.toString();
  return suffix ? `${urlPath}?${suffix}` : urlPath;
}
