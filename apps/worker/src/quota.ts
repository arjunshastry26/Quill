import { DEFAULT_PORTRAITS_PER_DAY, DEFAULT_PORTRAITS_PER_USER } from "@charviz/shared";
import type { PortraitQuota } from "@charviz/shared";
import type { WorkerEnv } from "./env";
import { ApiError, withTimeout } from "./utils";

const RECORD_KEY = "today";
const DAY_MS = 86_400_000;
const QUOTA_TIMEOUT_MS = 5_000;
const CLIENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Everyone's portraits for one UTC day. Yesterday's record is dropped on the next change. */
interface DayRecord {
  day: number;
  total: number;
  clients: Record<string, number>;
}

type QuotaAction = "peek" | "take" | "refund" | "exhaust";

interface QuotaCommand {
  action: QuotaAction;
  client: string;
  /** For a refund: the day the portrait was taken from. */
  day?: number;
}

interface QuotaReply {
  granted: boolean;
  day: number;
  quota: PortraitQuota;
}

interface QuotaStorage {
  get<T>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
}

function limit(value: string | undefined, fallback: number): number {
  return value !== undefined && /^\d+$/.test(value.trim()) ? Number(value) : fallback;
}

/**
 * Durable Object that counts portraits. There is one instance, and Cloudflare holds back other
 * requests while it reads and writes storage, so two people cannot take the same last portrait.
 */
export class QuotaCounter {
  private readonly storage: QuotaStorage;
  private readonly perUser: number;
  private readonly perDay: number;

  constructor(state: { storage: QuotaStorage }, env: WorkerEnv) {
    this.storage = state.storage;
    this.perUser = limit(env.PORTRAITS_PER_USER, DEFAULT_PORTRAITS_PER_USER);
    this.perDay = limit(env.PORTRAITS_PER_DAY, DEFAULT_PORTRAITS_PER_DAY);
  }

  async fetch(request: Request): Promise<Response> {
    const { action, client, day: takenOn } = (await request.json()) as QuotaCommand;
    const day = Math.floor(Date.now() / DAY_MS);
    const stored = await this.storage.get<DayRecord>(RECORD_KEY);
    const record: DayRecord = stored?.day === day ? stored : { day, total: 0, clients: {} };
    const used = record.clients[client] ?? 0;

    const granted = used < this.perUser && record.total < this.perDay;
    if (action === "take" && granted) {
      record.clients[client] = used + 1;
      record.total += 1;
    } else if (action === "refund" && takenOn === day && used > 0) {
      record.clients[client] = used - 1;
      record.total -= 1;
    } else if (action === "exhaust") {
      record.total = Math.max(record.total, this.perDay);
    }
    if (action !== "peek") await this.storage.put(RECORD_KEY, record);

    const nowUsed = record.clients[client] ?? 0;
    const quota: PortraitQuota = {
      used: nowUsed,
      limit: this.perUser,
      left: Math.max(0, Math.min(this.perUser - nowUsed, this.perDay - record.total)),
      resetsAt: (day + 1) * DAY_MS,
    };
    return Response.json({ granted, day, quota } satisfies QuotaReply);
  }
}

/**
 * The id is a query parameter rather than a header, so it never triggers a CORS preflight.
 * Installs that send none, such as versions before 1.3, share a single allowance.
 */
function clientOf(request: Request): string {
  const id = new URL(request.url).searchParams.get("client") ?? "";
  return CLIENT_ID.test(id) ? id : "unknown";
}

export type WaitUntil = (work: Promise<unknown>) => void;

async function ask(env: WorkerEnv, command: QuotaCommand): Promise<QuotaReply> {
  const counter = env.QUOTA.get(env.QUOTA.idFromName("portraits"));
  const response = await counter.fetch("https://quota/", {
    method: "POST",
    body: JSON.stringify(command),
  });
  return (await response.json()) as QuotaReply;
}

/** Waits up to 5 seconds. The request itself is left running, because it may already have counted. */
function within<T>(work: Promise<T>): Promise<T> {
  return withTimeout("Quota counter", QUOTA_TIMEOUT_MS, () => work);
}

function send(env: WorkerEnv, command: QuotaCommand): Promise<QuotaReply> {
  return within(ask(env, command));
}

function limitError(quota: PortraitQuota): ApiError {
  return quota.used >= quota.limit
    ? new ApiError(
        429,
        "DAILY_LIMIT_REACHED",
        `You have used all ${quota.limit} of today's portraits. They reset at 00:00 UTC.`,
      )
    : new ApiError(
        429,
        "SERVICE_LIMIT_REACHED",
        "CharViz has painted all its portraits for today. They reset at 00:00 UTC.",
      );
}

export async function readQuota(request: Request, env: WorkerEnv): Promise<PortraitQuota> {
  return (await send(env, { action: "peek", client: clientOf(request) })).quota;
}

/** Refuses work that could only lead to a portrait nobody can have today. */
export async function requireQuota(request: Request, env: WorkerEnv): Promise<void> {
  const { granted, quota } = await send(env, { action: "peek", client: clientOf(request) });
  if (!granted) throw limitError(quota);
}

/** Counts one portrait while `render` runs, and gives it back if `render` fails. */
export async function withPortrait<T>(
  request: Request,
  env: WorkerEnv,
  render: () => Promise<T>,
  waitUntil: WaitUntil,
): Promise<T> {
  const client = clientOf(request);
  const taking = ask(env, { action: "take", client });
  const { granted, day, quota } = await within(taking).catch((error: unknown) => {
    // Nobody will get this portrait, so give it back if the count still goes through.
    const giveBack = async (): Promise<void> => {
      const late = await taking;
      if (late.granted) await ask(env, { action: "refund", client, day: late.day });
    };
    waitUntil(giveBack().catch(() => undefined));
    throw error;
  });
  if (!granted) throw limitError(quota);
  try {
    return await render();
  } catch (error) {
    const settle = async (): Promise<void> => {
      await ask(env, { action: "refund", client, day });
      // Cloudflare's own allowance ran out first, so nobody has any portraits left today.
      if (error instanceof ApiError && error.code === "SERVICE_LIMIT_REACHED") {
        await ask(env, { action: "exhaust", client });
      }
    };
    const settling = settle();
    waitUntil(settling.catch(() => undefined));
    // The reader needs to hear why the painting failed, not that the refund was slow.
    await within(settling).catch(() => undefined);
    throw error;
  }
}
