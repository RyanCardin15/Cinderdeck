// oxlint-disable effecttsgo/node-builtin-import -- session ids are hashed in synchronous helpers
// Read-only external agent visibility registry for Cinderdeck sessions.
import * as NodeCrypto from "node:crypto";
import {
  ExternalSessionError,
  type ExternalSessionErrorReason,
  type ExternalSessionId,
  type ExternalSessionRole,
  type ExternalSessionView,
} from "@t3tools/contracts/excel";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";

const LEASE_SECONDS = 120;
const LEASE_MS = LEASE_SECONDS * 1000;
const MAX_SESSIONS_PER_ACTOR = 200;

export interface ExternalSessionRegisterInput {
  readonly operationKey: string;
  readonly workspaceId: string;
  readonly providerName: string;
  readonly providerSessionId: string;
  readonly title: string;
  readonly role: ExternalSessionRole;
}

export interface ExternalSessionHeartbeatInput {
  readonly sessionId: ExternalSessionId;
  readonly expectedSequence: number;
  readonly sequence: number;
}

export interface ExternalSessionListInput {
  readonly workspaceId?: string | undefined;
  readonly includeArchived?: boolean | undefined;
  readonly limit?: number | undefined;
}

export interface ExternalSessionArchiveInput {
  readonly sessionId: ExternalSessionId;
  readonly expectedSequence: number;
  readonly archived: boolean;
}

export class ExternalSessions extends Context.Service<
  ExternalSessions,
  {
    readonly changes: Stream.Stream<void>;
    readonly register: (
      actor: string,
      input: ExternalSessionRegisterInput,
    ) => Effect.Effect<ExternalSessionView, ExternalSessionError>;
    readonly heartbeat: (
      actor: string,
      input: ExternalSessionHeartbeatInput,
    ) => Effect.Effect<ExternalSessionView, ExternalSessionError>;
    readonly archive: (
      actor: string,
      input: ExternalSessionArchiveInput,
    ) => Effect.Effect<ExternalSessionView, ExternalSessionError>;
    readonly get: (
      sessionId: ExternalSessionId,
    ) => Effect.Effect<ExternalSessionView, ExternalSessionError>;
    readonly list: (
      input?: ExternalSessionListInput,
    ) => Effect.Effect<ReadonlyArray<ExternalSessionView>, ExternalSessionError>;
  }
>()("t3/excel/ExternalSessions") {}

const fail = (reason: ExternalSessionErrorReason, detail: string) =>
  new ExternalSessionError({ reason, detail });

const actorValid = (actor: string) => actor.length > 0 && actor.length <= 256;

const hashInput = (value: unknown) =>
  NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");

interface StoredExternalSession {
  readonly actor: string;
  readonly operationKey: string;
  readonly argumentHash: string;
  reportHash: string | null;
  readonly sessionId: ExternalSessionId;
  readonly workspaceId: string;
  readonly providerName: string;
  readonly providerSessionId: string;
  readonly title: string;
  readonly role: ExternalSessionRole;
  lastSequence: number;
  readonly registeredAt: number;
  lastSeenAt: number;
  expiresAt: number;
  archivedAt: number | null;
}

const toView = (entry: StoredExternalSession, nowMs: number): ExternalSessionView => ({
  sessionId: entry.sessionId,
  workspaceId: entry.workspaceId,
  providerName: entry.providerName,
  providerSessionId: entry.providerSessionId,
  title: entry.title,
  role: entry.role,
  connection: nowMs < entry.expiresAt ? "connected" : "stale",
  leaseSeconds: LEASE_SECONDS,
  lastSequence: entry.lastSequence,
  registeredAt: entry.registeredAt,
  lastSeenAt: entry.lastSeenAt,
  expiresAt: entry.expiresAt,
  archivedAt: entry.archivedAt,
  control: {
    transcript: false,
    interrupt: false,
    resume: false,
    approvals: false,
  },
});

const make = Effect.gen(function* () {
  const changes = yield* PubSub.unbounded<void>();
  const sessions = new Map<string, StoredExternalSession>();
  const byActorOperation = new Map<string, StoredExternalSession>();

  const notify = () => PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const register: ExternalSessions["Service"]["register"] = Effect.fn("ExternalSessions.register")(
    function* (actor, input) {
      if (!actorValid(actor)) {
        return yield* fail("unauthorized", "Invalid external session actor.");
      }
      if (
        !input.operationKey.trim() ||
        !input.workspaceId.trim() ||
        !input.providerName.trim() ||
        !input.providerSessionId.trim() ||
        !input.title.trim()
      ) {
        return yield* fail("invalid_request", "Missing required external session fields.");
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const opKey = `${actor}\0${input.operationKey}`;
      const argumentHash = hashInput(input);
      const existing = byActorOperation.get(opKey);
      if (existing) {
        if (existing.argumentHash !== argumentHash) {
          return yield* fail("stale", "Operation key was already used with different parameters.");
        }
        return toView(existing, nowMs);
      }

      let actorCount = 0;
      for (const entry of sessions.values()) {
        if (entry.actor === actor) {
          actorCount += 1;
          if (
            entry.workspaceId === input.workspaceId &&
            entry.providerName === input.providerName &&
            entry.providerSessionId === input.providerSessionId
          ) {
            return yield* fail(
              "stale",
              "Provider session is already registered in this workspace.",
            );
          }
        }
      }
      if (actorCount >= MAX_SESSIONS_PER_ACTOR) {
        return yield* fail("capacity", "External session capacity reached for this actor.");
      }

      const sessionId = `external:${NodeCrypto.randomUUID()}` as ExternalSessionId;
      const entry: StoredExternalSession = {
        actor,
        operationKey: input.operationKey,
        argumentHash,
        reportHash: null,
        sessionId,
        workspaceId: input.workspaceId.trim(),
        providerName: input.providerName.trim().slice(0, 80),
        providerSessionId: input.providerSessionId.trim().slice(0, 160),
        title: input.title.trim().slice(0, 200),
        role: input.role,
        lastSequence: 0,
        registeredAt: nowMs,
        lastSeenAt: nowMs,
        expiresAt: nowMs + LEASE_MS,
        archivedAt: null,
      };
      sessions.set(sessionId, entry);
      byActorOperation.set(opKey, entry);
      yield* notify();
      return toView(entry, nowMs);
    },
  );

  const heartbeat: ExternalSessions["Service"]["heartbeat"] = Effect.fn(
    "ExternalSessions.heartbeat",
  )(function* (actor, input) {
    if (!actorValid(actor)) {
      return yield* fail("unauthorized", "Invalid external session actor.");
    }
    const entry = sessions.get(input.sessionId);
    if (!entry) return yield* fail("missing", "External session not found.");
    if (entry.actor !== actor) {
      return yield* fail("unauthorized", "External session belongs to another actor.");
    }
    if (entry.archivedAt !== null) {
      return yield* fail("stale", "Archived external sessions cannot receive heartbeats.");
    }
    const nowMs = yield* Clock.currentTimeMillis;
    const reportHash = hashInput(input);
    if (entry.lastSequence === input.sequence && entry.reportHash === reportHash) {
      return toView(entry, nowMs);
    }
    if (entry.lastSequence !== input.expectedSequence || input.sequence <= input.expectedSequence) {
      return yield* fail("stale", "Heartbeat sequence mismatch.");
    }
    entry.lastSequence = input.sequence;
    entry.reportHash = reportHash;
    entry.lastSeenAt = nowMs;
    entry.expiresAt = nowMs + LEASE_MS;
    yield* notify();
    return toView(entry, nowMs);
  });

  const archive: ExternalSessions["Service"]["archive"] = Effect.fn("ExternalSessions.archive")(
    function* (actor, input) {
      if (!actorValid(actor)) {
        return yield* fail("unauthorized", "Invalid external session actor.");
      }
      const entry = sessions.get(input.sessionId);
      if (!entry) return yield* fail("missing", "External session not found.");
      if (entry.actor !== actor) {
        return yield* fail("unauthorized", "External session belongs to another actor.");
      }
      const nowMs = yield* Clock.currentTimeMillis;
      const eventHash = hashInput(input);
      if (entry.lastSequence === input.expectedSequence + 1 && entry.reportHash === eventHash) {
        return toView(entry, nowMs);
      }
      if (entry.lastSequence !== input.expectedSequence) {
        return yield* fail("stale", "Archive sequence mismatch.");
      }
      if (Boolean(entry.archivedAt) === input.archived) {
        return toView(entry, nowMs);
      }
      entry.archivedAt = input.archived ? nowMs : null;
      entry.lastSequence += 1;
      entry.reportHash = eventHash;
      yield* notify();
      return toView(entry, nowMs);
    },
  );

  const get: ExternalSessions["Service"]["get"] = Effect.fn("ExternalSessions.get")(
    function* (sessionId) {
      const entry = sessions.get(sessionId);
      if (!entry) return yield* fail("missing", "External session not found.");
      const nowMs = yield* Clock.currentTimeMillis;
      return toView(entry, nowMs);
    },
  );

  const list: ExternalSessions["Service"]["list"] = Effect.fn("ExternalSessions.list")(function* (
    input = {},
  ) {
    const nowMs = yield* Clock.currentTimeMillis;
    const limit = Math.max(1, Math.min(200, input.limit ?? 100));
    const items: ExternalSessionView[] = [];
    for (const entry of [...sessions.values()].toReversed()) {
      if (input.workspaceId && entry.workspaceId !== input.workspaceId) continue;
      if (!input.includeArchived && entry.archivedAt !== null) continue;
      items.push(toView(entry, nowMs));
      if (items.length >= limit) break;
    }
    return items;
  });

  return ExternalSessions.of({
    changes: Stream.fromPubSub(changes),
    register,
    heartbeat,
    archive,
    get,
    list,
  });
});

export const layer = Layer.effect(ExternalSessions, make);
