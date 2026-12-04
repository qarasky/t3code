import {
  EnvironmentId,
  SyncApplyInput,
  SyncApplyResult,
  SyncFetchInput,
  SyncFetchResult,
  SyncManifest,
  type SyncStatusResult,
} from "@t3tools/contracts";
import { syncRound, type SyncEndpoint } from "@t3tools/shared/skillsSyncVersions";
import * as ByteSize from "effect/ByteSize";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import {
  HttpClient,
  HttpClientRequest,
  HttpClientResponse,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PluginManager from "./PluginManager.ts";
import * as SkillsManager from "./SkillsManager.ts";
import * as SkillsState from "./SkillsState.ts";
import * as SyncEngine from "./SyncEngine.ts";

/** Server-to-server sync, on the linked peer: `POST <peer>/api/fork/skills-sync/<op>`. */
export const SKILLS_SYNC_ROUTE_PREFIX = "/api/fork/skills-sync";
/** A skill is at most 20 MB of files, about 27 MB as base64; a batch stays under 24 MB. */
const SYNC_MAX_BODY_BYTES = 64 * 1024 * 1024;
const ROUND_TIMEOUT = Duration.minutes(5);
const PERIOD = Duration.minutes(5);
const DEBOUNCE = Duration.seconds(3);

export class PeerSyncError extends Schema.TaggedError<PeerSyncError>()("PeerSyncError", {
  reason: Schema.Literals(["unreachable", "unsupported", "refused", "bad-response"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Skills sync with a linked machine failed: ${this.reason}.`;
  }
}

export class SkillsSyncPeers extends Context.Service<
  SkillsSyncPeers,
  {
    readonly status: Effect.Effect<SyncStatusResult, SkillsState.SkillsStateError>;
    /** Syncs with every linked machine now, then reports. */
    readonly syncNow: Effect.Effect<SyncStatusResult, SkillsState.SkillsStateError>;
  }
>()("t3/skillsSync/SkillsSyncPeers") {}

/** This machine's engine as one side of a round; peers may carry secrets. */
export const engineEndpoint = (
  engine: SyncEngine.SyncEngine["Service"],
  options: { readonly secrets: boolean },
): SyncEndpoint<SkillsState.SkillsStateError> => ({
  manifest: engine.manifest(options),
  fetch: (ids) => engine.fetch(ids, options),
  apply: (from, entries) => engine.apply(from, entries, options),
});

const make = Effect.gen(function* () {
  const engine = yield* SyncEngine.SyncEngine;
  const state = yield* SkillsState.SkillsState;
  const links = yield* PeerLinks.PeerLinks;
  const httpClient = yield* HttpClient.HttpClient;
  const running = yield* Semaphore.make(1);

  const call = Effect.fn("SkillsSyncPeers.call")(function* <S extends Schema.Top>(
    peer: PeerLinks.ResolvedPeerLink,
    op: string,
    body: unknown,
    schema: S,
  ) {
    const base = peer.url.endsWith("/") ? peer.url : `${peer.url}/`;
    const url = new URL(`${SKILLS_SYNC_ROUTE_PREFIX.slice(1)}/${op}`, base).toString();
    const response = yield* httpClient
      .execute(
        HttpClientRequest.post(url).pipe(
          HttpClientRequest.setHeader("authorization", `Bearer ${peer.token}`),
          HttpClientRequest.bodyJsonUnsafe(body),
        ),
      )
      .pipe(Effect.mapError((cause) => new PeerSyncError({ reason: "unreachable", cause })));
    if (response.status === 404) return yield* new PeerSyncError({ reason: "unsupported" });
    if (response.status === 401 || response.status === 403) {
      return yield* new PeerSyncError({ reason: "refused" });
    }
    if (response.status !== 200) return yield* new PeerSyncError({ reason: "bad-response" });
    return yield* HttpClientResponse.schemaBodyJson(schema)(response).pipe(
      Effect.mapError((cause) => new PeerSyncError({ reason: "bad-response", cause })),
    );
  });

  const peerEndpoint = (peer: PeerLinks.ResolvedPeerLink): SyncEndpoint<PeerSyncError> => ({
    manifest: call(peer, "manifest", {}, SyncManifest),
    fetch: (ids) =>
      call(peer, "fetch", { ids }, SyncFetchResult).pipe(Effect.map((result) => result.entries)),
    apply: (fromEnvironmentId, entries) =>
      call(peer, "apply", { fromEnvironmentId, entries }, SyncApplyResult),
  });

  const recordPeer = Effect.fn("SkillsSyncPeers.recordPeer")(function* (
    environmentId: string,
    lastError: string | null,
  ) {
    const at = DateTime.formatIso(yield* DateTime.now);
    yield* state.withLock(
      Effect.gen(function* () {
        const document = yield* state.read;
        const previous = document.peers?.[environmentId];
        yield* state.write({
          ...document,
          peers: {
            ...document.peers,
            [environmentId]: {
              lastSyncAt: lastError === null ? at : (previous?.lastSyncAt ?? ""),
              lastError,
            },
          },
        });
      }),
    );
  });

  const syncPeer = Effect.fn("SkillsSyncPeers.syncPeer")(function* (environmentId: EnvironmentId) {
    const local = engineEndpoint(engine, { secrets: true });
    const outcome = yield* links.resolve(environmentId).pipe(
      Effect.mapError((cause) => new PeerSyncError({ reason: "unreachable", cause })),
      Effect.flatMap((peer) => syncRound(local, peerEndpoint(peer))),
      Effect.timeout(ROUND_TIMEOUT),
      Effect.map((result) => (result.incompatible ? "unsupported" : null)),
      Effect.catchTags({
        PeerSyncError: (error) => Effect.succeed(error.reason),
        TimeoutError: () => Effect.succeed("unreachable"),
      }),
    );
    yield* recordPeer(environmentId, outcome);
  });

  const peerNames = Effect.gen(function* () {
    if (!(yield* links.enabled)) return [];
    return yield* links.names.pipe(Effect.orElseSucceed(() => []));
  });

  const syncAll = running.withPermits(1)(
    Effect.gen(function* () {
      for (const peer of yield* peerNames) yield* syncPeer(peer.environmentId);
    }),
  );

  const status = Effect.gen(function* () {
    const document = yield* state.read;
    const names = yield* peerNames;
    const result: SyncStatusResult = {
      environmentId: yield* engine.environmentId,
      peers: names.map((peer) => {
        const record = document.peers?.[peer.environmentId];
        return {
          environmentId: peer.environmentId,
          label: peer.label,
          lastSyncAt: record?.lastSyncAt ? record.lastSyncAt : null,
          lastError: record?.lastError ?? null,
        };
      }),
      conflicts: yield* engine.conflicts,
    };
    return result;
  });

  return SkillsSyncPeers.of({ status, syncNow: Effect.andThen(syncAll, status) });
});

/** The background loop: after local changes, after applied remote changes, and every few minutes. */
const loop = Effect.gen(function* () {
  const peers = yield* SkillsSyncPeers;
  const manager = yield* SkillsManager.SkillsManager;
  const engine = yield* SyncEngine.SyncEngine;
  const plugins = yield* PluginManager.PluginManager;
  const syncQuietly = peers.syncNow.pipe(
    Effect.asVoid,
    Effect.catch((error) =>
      Effect.logWarning("skills sync: round failed").pipe(Effect.annotateLogs({ error: error._tag })),
    ),
  );
  yield* Stream.mergeAll([manager.changes, plugins.changes, engine.applied], {
    concurrency: "unbounded",
  }).pipe(
    Stream.debounce(DEBOUNCE),
    Stream.runForEach(() => syncQuietly),
    Effect.forkScoped,
  );
  yield* Effect.sleep(Duration.seconds(20)).pipe(
    Effect.andThen(syncQuietly.pipe(Effect.repeat(Schedule.spaced(PERIOD)))),
    Effect.forkScoped,
  );
});

export const layer = Layer.effect(
  SkillsSyncPeers,
  Effect.gen(function* () {
    const service = yield* make;
    return service;
  }),
);

/** Starts the background loop; leave it out where nothing should sync on its own. */
export const layerLoop = Layer.effectDiscard(loop);

const noStore = { "cache-control": "no-store" };
const deny = (status: number) => HttpServerResponse.empty({ status, headers: noStore });

const decodeFetch = Schema.decodeUnknownEffect(SyncFetchInput);
const decodeApply = Schema.decodeUnknownEffect(SyncApplyInput);

/** The peer side: only a linked environment's full-access session may read or write here. */
const route = (
  op: "manifest" | "fetch" | "apply",
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
  engine: SyncEngine.SyncEngine["Service"],
) =>
  HttpRouter.add(
    "POST",
    `${SKILLS_SYNC_ROUTE_PREFIX}/${op}`,
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // A browser never holds a link's token.
      if (request.headers.origin !== undefined) return deny(403);
      const caller = yield* auth.authenticateMcpClient(request).pipe(Effect.option);
      if (caller._tag === "None") return deny(401);
      if (!caller.value.peerLink || caller.value.access !== "full-access") return deny(403);
      if (Number(request.headers["content-length"] ?? "0") > SYNC_MAX_BODY_BYTES) return deny(413);
      const body = yield* request.json.pipe(
        Effect.provideService(
          HttpIncomingMessage.MaxBodySize,
          ByteSize.bytes(SYNC_MAX_BODY_BYTES),
        ),
        Effect.option,
      );
      if (body._tag === "None") return deny(400);
      const options = { secrets: true };
      const fetchInput = op === "fetch" ? yield* decodeFetch(body.value).pipe(Effect.option) : undefined;
      const applyInput = op === "apply" ? yield* decodeApply(body.value).pipe(Effect.option) : undefined;
      if (fetchInput?._tag === "None" || applyInput?._tag === "None") return deny(400);
      const work: Effect.Effect<unknown, SkillsState.SkillsStateError> =
        fetchInput !== undefined
          ? engine.fetch(fetchInput.value.ids, options).pipe(Effect.map((entries) => ({ entries })))
          : applyInput !== undefined
            ? engine.apply(applyInput.value.fromEnvironmentId, applyInput.value.entries, options)
            : engine.manifest(options);
      const result = yield* work.pipe(Effect.option);
      if (result._tag === "None") return deny(500);
      return HttpServerResponse.jsonUnsafe(result.value, { headers: noStore });
    }),
  );

// The services are taken when the route is built: a handler only gets request-time services.
export const routeLayer = Layer.unwrap(
  Effect.gen(function* () {
    const auth = yield* EnvironmentAuth.EnvironmentAuth;
    const engine = yield* SyncEngine.SyncEngine;
    return Layer.mergeAll(
      route("manifest", auth, engine),
      route("fetch", auth, engine),
      route("apply", auth, engine),
    );
  }),
);
