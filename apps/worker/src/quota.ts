import { DEFAULT_PORTRAITS_PER_DAY, DEFAULT_PORTRAITS_PER_USER } from "@charviz/shared";
import type { PortraitQuota } from "@charviz/shared";
import type { WorkerEnv } from "./env";
import { ApiError } from "./utils";

const TOTAL_KEY = "total";
const DAY_MS = 86_400_000;
const CLIENT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Portraits painted on one UTC day: by everyone (TOTAL_KEY), or by one install (its own key). */
interface DayCount {
  day: number;
  count: number;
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
  deleteAll?(): Promise<void>;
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
    const clientKey = `client:${client}`;
    const [everyone, own] = await Promise.all([
      this.storage.get<DayCount>(TOTAL_KEY),
      this.storage.get<DayCount>(clientKey),
    ]);
    let total = everyone?.day === day ? everyone.count : 0;
    let used = own?.day === day ? own.count : 0;
    const before = { total, used };

    const granted = used < this.perUser && total < this.perDay;
    if (action === "take" && granted) {
      used += 1;
      total += 1;
    } else if (action === "refund" && takenOn === day && used > 0) {
      used -= 1;
      total -= 1;
    } else if (action === "exhaust") {
      total = Math.max(total, this.perDay);
    }
    // The first change of a new day drops yesterday's rows.
    if (action !== "peek" && ((everyone && everyone.day !== day) || (own && own.day !== day))) {
      await this.storage.deleteAll?.();
    }
    if (total !== before.total) await this.storage.put(TOTAL_KEY, { day, count: total });
    if (used !== before.used) await this.storage.put(clientKey, { day, count: used });

    const quota: PortraitQuota = {
      used,
      limit: this.perUser,
      left: Math.max(0, Math.min(this.perUser - used, this.perDay - total)),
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

async function send(env: WorkerEnv, command: QuotaCommand): Promise<QuotaReply> {
  const counter = env.QUOTA.get(env.QUOTA.idFromName("portraits"));
  const response = await counter.fetch("https://quota/", {
    method: "POST",
    body: JSON.stringify(command),
  });
  return (await response.json()) as QuotaReply;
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
): Promise<T> {
  const client = clientOf(request);
  const { granted, day, quota } = await send(env, { action: "take", client });
  if (!granted) throw limitError(quota);
  try {
    return await render();
  } catch (error) {
    await send(env, { action: "refund", client, day });
    // Cloudflare's own allowance ran out first, so nobody has any portraits left today.
    if (error instanceof ApiError && error.code === "SERVICE_LIMIT_REACHED") {
      await send(env, { action: "exhaust", client });
    }
    throw error;
  }
}
