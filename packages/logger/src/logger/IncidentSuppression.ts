import { Firestore, Timestamp } from "@google-cloud/firestore";
import { createHash } from "crypto";

export type SuppressionConfig = {
  projectId: string;
  databaseId: string;
  service: "acx" | "uma";
  policyVersion: 1;
};
type Event = Record<string, any>;
type Match = (event: Event, summary: string) => boolean;
export type Rule = {
  id: string;
  matches: Match;
  action: "counter" | "suppress" | "native-monitor";
  threshold?: number;
  windowMs?: number;
  annotation?: string;
};
export type Decision = { action: "pass" | "suppress"; rule: string; count?: number; annotation?: string };
export interface CounterStore {
  record(config: SuppressionConfig, rule: Rule, occurrenceId: string): Promise<Decision>;
}

// PCL `matches part` is case-insensitive; `matches part exactly` is a
// case-sensitive substring. PCL stringifies non-null scalars/objects/lists.
const pclString = (value: unknown): string | undefined => {
  if (value === null || value === undefined) return undefined;
  return typeof value === "string" ? value : JSON.stringify(value);
};
const part = (field: string, text: string, exact = true): Match => (event) => {
  const value = pclString(field.split(".").reduce<any>((value, key) => value?.[key], event));
  return typeof value === "string" && (exact ? value.includes(text) : value.toLowerCase().includes(text.toLowerCase()));
};
const all = (...conditions: Match[]): Match => (event, summary) => conditions.every((test) => test(event, summary));
const counter = (id: string, matches: Match, threshold = 1, minutes = 60, annotation?: string): Rule => ({
  id,
  matches,
  action: "counter",
  threshold,
  windowMs: minutes * 60_000,
  ...(annotation ? { annotation } : {}),
});
const suppress = (id: string, matches: Match): Rule => ({ id, matches, action: "suppress" });
const health = (text: string) => all(part("errorOutputs.0", text), part("at", "HealthCheckRunner"));
const healthAnnotation = "This incident has occurred at least 2 times in the past 120 minutes";

// Snapshot of the reviewed 2026-12-01 service orchestration. First match wins;
// counters are per service/rule, never per title, process, bot or destination.
export const rules: Record<SuppressionConfig["service"], readonly Rule[]> = {
  acx: [
    counter("1", part("error", "TypeError: fetch failed", false)),
    counter("2", part("error", "ECONNRESET", false)),
    counter("3", part("error", "could not extract error from", false)),
    counter("4", part("message", "Proof generation errored on ZK API side. Requesting again.", false), 2),
    counter("5", all(part("bot-identifier", "finalizer", false), part("at", "TxUtil#runTransaction", false))),
  ],
  uma: [
    counter("1", part("message", "Some spoke calls returned errors")),
    counter("2", part("error", "Error: Invalid JSON RPC response", false)),
    counter("3", part("message", "A fatal error occurred in the hub"), 2),
    suppress("4", part("bot-identifier", "polymarket-polygon-notifier")),
    counter(
      "5",
      all(part("at", "PolymarketNotifier"), part("error", "Error: GraphQL Error (Code: 520)")),
      7,
      60,
      "This incident has happened more than 8 times in 1 hour"
    ),
    counter("6", health("Invalid JSON-RPC response received"), 1, 120, healthAnnotation),
    counter("7", health("ProviderError: request failed or timed out"), 1, 120, healthAnnotation),
    counter(
      "8",
      all(
        part(
          "errorOutputs.0",
          "Error: Client network socket disconnected before secure TLS connection was established"
        ),
        part("message", "Health check command failed")
      ),
      1,
      120,
      healthAnnotation
    ),
    counter(
      "9",
      all(part("message", "Error occurred while logging to Slack transport"), part("at", "TransportErrorHandler"))
    ),
    counter("10", all(part("at", "PolymarketMonitor"), part("error", "GraphQL Error")), 2),
    counter("11", health("ProviderError: execution aborted")),
    counter("12", health("TransactionExecutionError: Headers Timeout Error")),
    counter("13", health("read ECONNRESET")),
    counter("14", part("message", "Market proposal event not found for proposed market"), 1, 30),
    // This producer belongs to the native GCP source with a cancellable 600s
    // escalation delay. Refuse misrouting instead of paging it immediately.
    {
      id: "15",
      matches: part("incident.metric.displayName", "logging/user/uma-bots-metric/all-calls-correctly", false),
      action: "native-monitor",
    },
    suppress(
      "16",
      part(
        "error",
        "Error: Total timeout of API google.logging.v2.LoggingServiceV2 exceeded 60000 milliseconds before any response was received.",
        false
      )
    ),
    counter(
      "17",
      part(
        "error",
        "Error: Transaction was not mined within 750 seconds, please make sure your transaction was properly sent. Be aware that it might still be mined!",
        false
      ),
      1,
      30
    ),
    suppress(
      "18",
      (event, summary) =>
        typeof event["bot-identifier"] === "string" &&
        event["bot-identifier"].toLowerCase() === "fx-tunnel-relayer" &&
        [
          "error: TransportErrorHandler ⭢ Error occurred during log execution",
          "error: Relayer#relayMessage ⭢ Failed to submit proof to root tunnel🚨",
        ].some((text) => summary.toLowerCase() === text.toLowerCase())
    ),
  ],
};

// Retain only threshold+1 timestamps: enough to decide `count > threshold`.
// This is a rolling window, not a reset-on-page counter. The current occurrence
// counts, and a timestamp exactly one window old is expired: (now-window, now].
export function advanceCounter(
  previous: unknown,
  now: number,
  rule: Rule
): { timestamps: number[]; decision: Decision } {
  if (
    !rule.threshold ||
    !rule.windowMs ||
    !Number.isFinite(now) ||
    !Array.isArray(previous) ||
    previous.some((t) => typeof t !== "number" || !Number.isFinite(t) || t > now)
  ) {
    throw new Error("Invalid incident.io suppression counter state");
  }
  const timestamps = [...previous.filter((t) => t > now - rule.windowMs!), now]
    .sort((a, b) => a - b)
    .slice(-(rule.threshold + 1));
  const action = timestamps.length > rule.threshold ? "pass" : "suppress";
  return {
    timestamps,
    decision: {
      action,
      rule: rule.id,
      count: timestamps.length,
      ...(action === "pass" && rule.annotation ? { annotation: rule.annotation } : {}),
    },
  };
}

export class FirestoreCounterStore implements CounterStore {
  private readonly clients = new Map<string, Firestore>();
  private client(config: SuppressionConfig): Firestore {
    const key = `${config.projectId}/${config.databaseId}`;
    if (!this.clients.has(key))
      this.clients.set(key, new Firestore({ projectId: config.projectId, databaseId: config.databaseId }));
    return this.clients.get(key)!;
  }
  async record(config: SuppressionConfig, rule: Rule, occurrenceId: string): Promise<Decision> {
    const db = this.client(config);
    const namespace = `${config.service}-v${config.policyVersion}-${rule.id}`;
    const counterRef = db.collection("counters").doc(namespace);
    const receiptRef = db
      .collection("receipts")
      .doc(createHash("sha256").update(`${namespace}/${occurrenceId}`).digest("hex"));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        db.runTransaction(
          async (tx) => {
            const [receipt, counterSnapshot] = await tx.getAll(receiptRef, counterRef);
            if (receipt.exists) {
              const decision = receipt.get("decision");
              if (!decision || !["pass", "suppress"].includes(decision.action) || decision.rule !== rule.id) {
                throw new Error("Invalid suppression receipt");
              }
              return decision as Decision;
            }
            // Use the database clock, not the clocks of independent bot hosts.
            const now = counterSnapshot.readTime.toMillis();
            const { timestamps, decision } = advanceCounter(
              counterSnapshot.exists ? counterSnapshot.get("timestamps") : [],
              now,
              rule
            );
            tx.set(counterRef, { timestamps });
            tx.create(receiptRef, { decision, expiresAt: Timestamp.fromMillis(now + 7 * 86400_000) });
            return decision;
          },
          { maxAttempts: 3 }
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Suppression timeout")), 10_000);
        }),
      ]);
    } catch {
      // SDK errors can include credentials or request details. An unknown store
      // outcome never authorizes a page. The transaction may still commit after
      // the deadline; its receipt makes a repeat of this occurrence idempotent.
      throw new Error("incident.io suppression unavailable; page withheld (PagerDuty delivery is independent)");
    } finally {
      clearTimeout(timer);
    }
  }
}

export async function evaluateSuppression(
  config: SuppressionConfig,
  event: Event,
  summary: string,
  occurrenceId: string,
  store: CounterStore
): Promise<Decision> {
  const rule = rules[config.service].find((rule) => rule.matches(event, summary));
  if (!rule) return { action: "pass", rule: "default" };
  if (rule.action === "native-monitor")
    throw new Error("UMA monitor must use its native GCP source with the 600-second delay");
  if (rule.action === "suppress") return { action: "suppress", rule: rule.id };
  return store.record(config, rule, occurrenceId);
}
