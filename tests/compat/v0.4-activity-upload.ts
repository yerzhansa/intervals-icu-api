import {
  IntervalsClient,
  type ActivityUpload,
  type ActivityUploadInput,
  type ApiError,
} from "intervals-icu-api";

const client = new IntervalsClient({ apiKey: "synthetic-key", athleteId: "synthetic-athlete" });

async function compileUploadSurface(fit: Uint8Array): Promise<void> {
  const input: ActivityUploadInput = {
    file: fit,
    filename: "ride.fit",
    externalId: "enduragent:0193a5e2-7c1b-7000-8000-000000000001",
    pairedEventId: 4242,
  };
  const result = await client.activities.upload(input);
  if (result.ok) {
    const upload: ActivityUpload = result.value;
    const created: boolean = upload.created;
    const ids: string[] = upload.activities.map((activity) => activity.id);
    void [created, ids];
  } else if (result.error.kind === "Forbidden") {
    const scope: string | undefined = result.error.requiredScope;
    void scope;
  }

  const legacyForbidden: ApiError = { kind: "Forbidden", status: 403, body: null };
  void legacyForbidden;
}

void compileUploadSurface;
