import Transport from "winston-transport";
import axios from "axios";
import { createHash, randomUUID } from "crypto";
import * as ss from "superstruct";
import { TransportError } from "./TransportError";
import { delay } from "../helpers/delay";
import { CounterStore, FirestoreCounterStore, evaluateSuppression } from "./IncidentSuppression";
import { removeAnchorTextFromLinks } from "./Formatters";

const Destination = ss.object({
  url: ss.pattern(ss.string(), /^https:\/\/api\.incident\.io\/v2\/alert_events\/http\/[A-Za-z0-9_-]+$/),
  token: ss.size(ss.string(), 1, Infinity),
  suppression: ss.optional(
    ss.object({
      projectId: ss.pattern(ss.string(), /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
      databaseId: ss.pattern(ss.string(), /^[a-z][a-z0-9-]{2,61}[a-z0-9]$/),
      service: ss.enums(["acx", "uma"]),
      policyVersion: ss.literal(1),
    })
  ),
  urgency: ss.optional(ss.enums(["high", "low", "severity_based"])),
  supportHours: ss.optional(
    ss.object({
      timeZone: ss.string(),
      startHour: ss.min(ss.max(ss.integer(), 23), 0),
      endHour: ss.min(ss.max(ss.integer(), 24), 1),
    })
  ),
});
const ConfigSchema = ss.object({
  destination: Destination,
  customServices: ss.optional(ss.record(ss.string(), Destination)),
});
export type Config = ss.Infer<typeof ConfigSchema>;
export function createConfig(value: unknown): Config {
  const config = ss.create(value, ConfigSchema);
  for (const destination of [config.destination, ...Object.values(config.customServices ?? {})]) {
    if (destination.supportHours) {
      const { timeZone, startHour, endHour } = destination.supportHours;
      new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date());
      if (startHour >= endHour) throw new Error("supportHours requires startHour < endHour");
    }
  }
  return config;
}

export function pagingUrgency(destination: Config["destination"], level: string, now = new Date()): string {
  if (destination.supportHours) {
    const { timeZone, startHour, endHour } = destination.supportHours;
    const hour = Number(new Intl.DateTimeFormat("en-US", { timeZone, hour: "numeric", hourCycle: "h23" }).format(now));
    return hour >= startHour && hour < endHour ? "high" : "low";
  }
  const urgency = destination.urgency ?? "high";
  return urgency === "severity_based" ? (["warn", "warning"].includes(level) ? "low" : "high") : urgency;
}

function shouldDeliver(destination: Config["destination"], level: unknown): boolean {
  const normalizedLevel = String(level).toLowerCase();
  if (["error", "fatal", "critical"].includes(normalizedLevel)) return true;
  const severityBased = destination.supportHours === undefined && destination.urgency === "severity_based";
  return severityBased && ["warn", "warning"].includes(normalizedLevel);
}

const MAX_ATTEMPTS = 3;

// incident.io sends Retry-After in seconds with a 429. Honour it, capped at the logger's default 30s flush timeout:
// a longer wait cannot deliver before a shutting-down bot exits. Without it, back off exponentially.
export function retryDelay(retryAfter: unknown, attempt: number): number {
  if (typeof retryAfter === "string" && /^\d+$/.test(retryAfter.trim())) return Math.min(Number(retryAfter), 30);
  return 0.25 * 2 ** (attempt - 1);
}

// An independent Winston transport: PagerDuty keeps its existing destination,
// delivery and failure handling. No PagerDuty webhook or API result is used.
export class IncidentIOTransport extends Transport {
  private pending = 0;
  get isFlushed(): boolean {
    return this.pending === 0 && this.writableLength === 0;
  }
  async flush(): Promise<void> {
    // Mark this transport for waitForLogger's mandatory drain window and support direct draining in tests/callers.
    while (!this.isFlushed) await delay(0.05);
  }
  constructor(
    options: ConstructorParameters<typeof Transport>[0],
    private readonly config: Config,
    private readonly counterStore: CounterStore = new FirestoreCounterStore()
  ) {
    super(options);
  }

  logSlackFailure(error: TransportError, botIdentifier: string, runIdentifier: string): void {
    // UMA rule 9 covers this signal; ACX and destinations without the policy retain their existing behavior.
    if (error.transportName !== "Slack" || this.config.destination.suppression?.service !== "uma") return;
    // Use this transport directly so Slack cannot recursively receive its own failure. log() tracks pending
    // delivery for waitForLogger and reports errors through the existing logger's PD-only error path.
    // Never forward the failed payload, original exception or webhook credentials.
    void this.log(
      {
        level: "error",
        at: "TransportErrorHandler",
        message: "Error occurred while logging to Slack transport",
        "bot-identifier": botIdentifier,
        "run-identifier": runIdentifier,
      },
      () => undefined
    );
  }

  async log(info: any, callback: (error?: unknown) => void): Promise<void> {
    const destination = this.config.customServices?.[info.notificationPath] ?? this.config.destination;
    if (!shouldDeliver(destination, info.level)) {
      callback();
      return;
    }
    this.pending++;
    // Acknowledge the write to Winston before delivery. Returning an async delivery error through this callback
    // strands later buffered records; report it separately through the transport error event instead.
    callback();
    try {
      const title = `${info.level}: ${info.at} ⭢ ${info.message}`;
      const occurrenceId = randomUUID();
      const suppression = destination.suppression
        ? await evaluateSuppression(destination.suppression, info, title, occurrenceId, this.counterStore)
        : undefined;
      if (suppression) this.emit("suppression", { service: destination.suppression!.service, ...suppression });
      if (suppression?.action === "suppress") return;
      const normalizedInfo = {
        ...info,
        ...(typeof info.mrkdwn === "string" ? { mrkdwn: removeAnchorTextFromLinks(info.mrkdwn) } : {}),
      };
      // Reserved receiver contract: only this transport's evaluated decision can supply the marker.
      delete normalizedInfo.paging_suppression;
      // Match the existing trigger-only logger semantics: each log occurrence
      // is separate unless its producer supplies a stable key. Retries of this
      // send always reuse the same key. Never infer recovery from quiet logs.
      const rawKey = typeof info.incidentDeduplicationKey === "string" ? info.incidentDeduplicationKey : occurrenceId;
      const deduplicationKey = createHash("sha256")
        .update(JSON.stringify([info["bot-identifier"] ?? "", info.notificationPath ?? "", rawKey]))
        .digest("hex");
      const payload = {
        title: title.slice(0, 1024),
        description: typeof normalizedInfo.mrkdwn === "string" ? normalizedInfo.mrkdwn : title,
        status: "firing",
        deduplication_key: deduplicationKey,
        metadata: {
          ...normalizedInfo,
          paging_urgency: pagingUrgency(destination, info.level),
          ...(suppression
            ? { paging_suppression: { policyVersion: 1, service: destination.suppression!.service, ...suppression } }
            : {}),
        },
      };
      await this.deliver(destination, payload);
    } catch (error) {
      this.emit("error", new TransportError("incident.io", error, info));
    } finally {
      this.pending--;
    }
  }

  private async deliver(destination: Config["destination"], payload: { deduplication_key: string }): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      // Every HTTP status resolves, so only network errors and timeouts reject. Axios errors contain credentials
      // and payloads, so drop them unread rather than expose them to the logger's error handlers.
      const response = await axios
        .post(destination.url, payload, {
          headers: { Authorization: `Bearer ${destination.token}` },
          timeout: 5000,
          maxRedirects: 0,
          validateStatus: () => true,
        })
        .catch(() => undefined);
      const status = response?.status;
      const ok = status !== undefined && status >= 200 && status < 300;
      if (
        ok &&
        ["accepted", "success"].includes(response?.data?.status) &&
        response?.data?.deduplication_key === payload.deduplication_key
      ) {
        return;
      }
      // Retries reuse the event key, so an unconfirmed 2xx is safe to resend.
      const retryable = status === undefined || ok || status === 429 || status >= 500;
      if (!retryable || attempt === MAX_ATTEMPTS) {
        const reason = ok ? "event key not confirmed" : status ? `HTTP ${status}` : "no response";
        throw new Error(`incident.io delivery failed (${reason})`);
      }
      await delay(retryDelay(response?.headers?.["retry-after"], attempt));
    }
  }
}
