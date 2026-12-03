# @uma/logger

@uma/logger is a specialized logger package optimized for minimal dependencies, ensuring compatibility and ease of integration.

## Installing the package

```bash
yarn add @uma/logger
```

## Importing the package

The [Logger](./src/logger) directory contains helpers and factories for logging with Winston. To get the default
logger:

```js
const { Logger } = require("@uma/logger")

// You can also log directly using the winston logger.
Logger.debug({
  at: "createPriceFeed",
  message: "Creating CryptoWatchPriceFeed",
  otherParam: 5,
})
```

## Helpers

There are two helper files that are available in logger:

- [delay.js](./src/helpers/delay.js): simple file containing a function to "sleep".

## Slack delivery and shutdown

Slack webhook posts are queued in FIFO order per webhook within a process, including across logger
instances. Each HTTP post, including split-message chunks, starts at least one second after the
previous post. HTTP 429 responses impose a shared `Retry-After` cooldown plus up to 250 ms of jitter;
only rejected chunks are retried, at most twice. Successful earlier chunks are never replayed.
Network failures and other HTTP errors are not retried because delivery may already have succeeded.
Requests have a 10-second timeout.

Cooldowns over 60 seconds drop and report the affected message instead of holding the bot indefinitely.
Queued messages encountering more than 60 seconds of remaining cooldown are also dropped. The shared
deadline is retained so later messages cannot post before Slack permits. Separate bot processes still
rely on Slack's rate-limit responses; the queue is not distributed or durable.

The transport callback acknowledges queue admission. Terminal failures emit a sanitized transport
error through the existing error handler, while later messages continue processing. Recovered 429s
do not page; exhausted delivery failures retain the existing PagerDuty escalation.

Await `waitForLogger(logger)` before exiting. At the ordinary `LOGGER_FLUSH_TIMEOUT`, persistent
queue processing is paused and any already-dequeued record is allowed to finish. Remaining records
stay persisted while Slack drains. After that, in-memory
transports with a `flush()` method get up to `LOGGER_MANDATORY_FLUSH_TIMEOUT` additional seconds
(default 120) to drain, including Winston's buffered writes. Slack uses this window for queued webhook posts. If
the window expires, remaining notifications are reported to the console and may be lost when the
process exits.
Ensure the bot's execution deadline allows for this additional wait. Crashes and platform hard
deadlines can still lose queued messages.

The contract notifier, Polymarket notifier, legacy optimistic-oracle bot, monitor error path, and
Fx tunnel relayer CLI await this drain before process exit. Existing five-second grace periods are
retained for transports that do not expose a flush signal. This changes shutdown delivery only;
transaction submission and polling behavior are unchanged.

## Parallel incident.io delivery

After deploying the matching native HTTP alert source, set `INCIDENT_IO_CONFIG`
through the consumer's secret configuration. It has a `destination` object with
`url`, `token` (the source token, not a workspace API key), and `urgency` (`high`,
`low`, or `severity_based`), plus optional `customServices` destinations keyed by
`notificationPath`. Use the same service mapping as `PAGER_DUTY_V2_CONFIG`.
Keep PagerDuty configured: these are independent transports. Fixed-urgency and
support-hours destinations receive error events; `severity_based` destinations
receive errors as high urgency and warnings as low urgency. Info and debug events
do not page. Omitting the new configuration, setting `disabled: true`, or supplying
invalid JSON/schema disables only incident.io and reports a generic startup error;
PagerDuty and the logger still start. Do not store source credentials in Git.

Each existing trigger-only log occurrence remains a separate alert unless the
producer supplies `incidentDeduplicationKey`. That key is scoped by bot identifier
and notification path; all delivery retries reuse it. The transport tracks pending
requests for `waitForLogger`, retries transient failures within the logger's
mandatory drain window, and sanitizes delivery errors. Logger silence does not resolve alerts; existing
producer recovery semantics must be implemented separately before final cutover.
A destination can specify daily `supportHours` with `timeZone`, `startHour` and
`endHour`: high urgency inside the half-open interval, low outside. For the
reviewed legacy Indexer policy these are `America/New_York`, `2`, and `18` every
day. IANA timezone conversion preserves daylight saving; the interval is evaluated
at send time. Confirm the live policy before enabling this configuration.

Publish the reviewed logger release, update consumers if they pin an older version,
and configure production destinations through each consumer's deployment workflow.
Adding this library code alone does not change any running producer.

### ACX / UMA suppression

A destination can opt into the reviewed service policy with:

```json
{
  "suppression": {
    "projectId": "integrations-incident-io-4694",
    "databaseId": "logger-suppression",
    "service": "acx",
    "policyVersion": 1
  }
}
```

This is part of the `destination` object, alongside its URL/token/urgency. Select
`uma` for the UMA source. Configure custom destinations separately; do not reuse
an ACX policy for a different PagerDuty service. Omitting `suppression` preserves
the previous behavior. Older logger versions reject this configuration, so
build and deploy the protocol commit containing this implementation first.

`IncidentSuppression.ts` implements the ordered ACX/UMA rules audited on
2026-12-01. The first matching rule wins, including permanent suppression.
[PCL string matching and trigger counts](https://docs.pagerduty.com/developer/pcl-overview)
count the current event; thresholds do not reset after a page. Each rule has one
rolling counter shared by all producers of that service. Firestore transactions
use database time and retain at most threshold+1 timestamps (a capped count,
not a total-event metric). The oldest boundary is exclusive: `(now-window, now]`.
The existing counters start empty on first deployment; allow a two-hour warm-up
before comparing this policy with PagerDuty's already-populated windows.

Each log occurrence gets a UUID independent of `incidentDeduplicationKey`.
Transactions atomically write the counter and a hashed occurrence receipt;
transaction/HTTP retries do not count it again. Receipts expire after seven days.
Only timestamps and decisions are stored, never the log payload. ADC uses the
runtime service account; provision the named database, TTL policy and its
**database-scoped** `roles/datastore.user` grant through Zion before activation.
No service-account key or additional secret is needed.

A matching counter that cannot be evaluated within ten seconds reports a
sanitized transport error and withholds the incident.io page. PagerDuty delivery
remains independent. An SDK transaction may still commit after that deadline;
it cannot cause a late HTTP send. Unmatched events do not need a database call.
Permanent suppressions also avoid storage. A `suppression` transport event
exposes only the service, rule, decision and capped count; passed alerts carry
these in `metadata.paging_suppression` for receiver validation. Suppression
failure is reported through the existing transport-error logger.

With UMA suppression enabled on the default destination, actual Slack transport
failures also enter UMA rule 9 (page above one failure per hour). The logger
forwards only a fixed failure summary and bot/run identifiers directly to that
incident.io transport, never back to Slack. The original failed payload and
exception are omitted. Rule IDs remain unchanged. The existing PagerDuty-only
transport-error logger remains configured during overlap, including reporting
incident.io delivery failures; those failures are never sent back to incident.io.
This forwarding is disabled for ACX and destinations without UMA suppression.
Incoming `paging_suppression` fields are discarded, including when suppression is
disabled; only the transport can write an evaluated marker.

UMA's native GCP `all-calls-correctly` monitor is deliberately rejected on this
logger route: its separate native source owns the cancellable ten-minute delay.
This policy does not reproduce PagerDuty's learned grouping or learned transient
pause. It neither acknowledges nor resolves incidents. Keep PD running while
verifying real paired delivery and these deterministic rules; library tests do
not establish a production overlap window.

The policy and transaction tests are mirrored in `risk-labs/logger` for Across.
Keep the versioned policy consistent when changing either implementation. UMA
spokes build this workspace package directly from the protocol image; publishing
the separate Across logger package does not update UMA.
