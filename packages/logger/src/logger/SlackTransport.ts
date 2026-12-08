// This transport enables slack messages to be sent from Winston logging. To configure this
// create a slack webhook and add this to your .env file. a sample in .env_sample shows this.
// see https://slack.com/intl/en-za/help/articles/115005265063-Incoming-Webhooks-for-Slack for more.

// This formatter assumes one of two kinds of inputs:
// 1) A pre-formatted markdown message with a key value named `mrkdwn`. These messages come from bots that have strict
//    formatting rules around how text should be formatted. An example Winston log:
//    this.logger.warn({
//      at: "ContractMonitor",
//      message: "Collateralization ratio alert 🙅‍♂️!",
//      mrkdwn: *This is a markdown* formatted String With markdown syntax.});
//    In this type the transport simply sends the markdown text to the slack webhook.
// 2) A log message can also contain javascript strings, numbers, and even objects. In this case the transport will
//    spread out the content within the log message. Nested objects are also printed. An example Winston log:
//    this.logger.info({
//      at: "Liquidator",
//      message: "Liquidation withdrawn🤑",
//      liquidation: liquidation,
//      amount: withdrawAmount.rawValue,
//      txnConfig,
//      liquidationResult: logResult});
//    In this log the liquidation and txnConfig are objects. these are spread as nested bullet points in the slack message.
//    The amount is a string value. This is shown as a bullet point item.
import Transport from "winston-transport";
import axios from "axios";
import type { AxiosInstance, AxiosRequestConfig } from "axios";

import { delay } from "../helpers/delay";
import { TransportError } from "./TransportError";

interface MarkdownText {
  type: "mrkdwn";
  text: string;
}

type Text = MarkdownText; // Add more | types here to add other types of text.

interface SectionBlock {
  type: "section";
  text: Text;
}

interface DividerBlock {
  type: "divider";
}

type Block = SectionBlock | DividerBlock; // Add more | types here to add more types of blocks.

interface SlackFormatterResponse {
  blocks: Block[];
}

export const SLACK_MAX_CHAR_LIMIT = 3000;
export const SLACK_MAX_POST_RETRIES = 2;
export const SLACK_MAX_RETRY_DELAY_SECONDS = 60;

const SLACK_REDACTION_MARKER = "-MESSAGE REDACTED DUE TO LENGTH-";
const SLACK_REDACTION_KEEP_CHARS = 1400;
const SLACK_DEFAULT_RETRY_DELAY_SECONDS = 1;
const SLACK_POST_INTERVAL_MS = 1000;
const SLACK_RETRY_JITTER_MS = 250;
const SLACK_HTTP_TIMEOUT_MS = 10000;
const SLACK_RATE_LIMIT_STATUS_CODE = 429;

class SlackRetryDelayExceeded extends Error {
  constructor() {
    super(`Slack message dropped: webhook cooldown exceeds ${SLACK_MAX_RETRY_DELAY_SECONDS} seconds`);
  }
}

interface WebhookQueue {
  tail: Promise<void>;
  nextPostAt: number;
}

// All transports in this process share pacing and cooldowns for a given webhook. Keep the last deadline even when
// idle, so a new transport or a newly queued message cannot bypass a previous request's rate limit.
const webhookQueues = new Map<string, WebhookQueue>();

function getWebhookQueue(webhookUrl: string): WebhookQueue {
  let queue = webhookQueues.get(webhookUrl);
  if (!queue) {
    queue = { tail: Promise.resolve(), nextPostAt: 0 };
    webhookQueues.set(webhookUrl, queue);
  }
  return queue;
}

// Note: info is any because it comes directly from winston.
function slackFormatter(info: any): SlackFormatterResponse {
  try {
    if (!("level" in info) || !("at" in info) || !("message" in info))
      throw new Error("WINSTON MESSAGE INCORRECTLY CONFIGURED");

    // Each part of the slack response is a separate block with markdown text within it.
    // All slack responses start with the heading level and where the message came from.
    const formattedResponse: SlackFormatterResponse = {
      // If the bot contains an identifier flag it should be included in the heading.
      blocks: [
        {
          type: "section",
          text: { type: "mrkdwn", text: `[${info.level}] *${info["bot-identifier"]}* (${info.at})⭢${info.message}\n` },
        },
      ],
    };
    // All messages from winston come in as a Json object. The loop below expands this object and adds mrkdwn sections
    // for each key value pair with a bullet point. If the section is an object then it was passed containing multiple
    // sub points. This is also expanded as a sub indented section.
    for (const key in info) {
      // these keys have been printed in the previous block or should not be included in slack messages.
      if (
        key == "at" ||
        key == "level" ||
        key == "message" ||
        key == "bot-identifier" ||
        key == "notificationPath" ||
        key == "discordPaths"
      )
        continue;

      // If the key is `mrkdwn` then simply return only the markdown as the txt object. This assumes all formatting has
      // been applied in the bot itself. For example the monitor bots which conform to strict formatting rules.
      if (key == "mrkdwn") {
        formattedResponse.blocks.push({ type: "section", text: { type: "mrkdwn", text: ` ${info[key]}` } });
      }
      // If the value in the message is an object then spread each key value pair within the object.
      else if (typeof info[key] === "object" && info[key] !== null) {
        // Note: create local reference to this object, so we can modify it in the if statement.
        const newBlock: SectionBlock = { type: "section", text: { type: "mrkdwn", text: ` • _${key}_:\n` } };
        // Note: after pushing, we can still modify newBlock and it will affect the element in the array since what's
        // pushed into the array is a pointer.
        formattedResponse.blocks.push(newBlock);
        // For each key value pair within the object, spread the object out for formatting.
        for (const subKey in info[key]) {
          // If the value within the object itself is an object we dont want to spread it any further. Rather,
          // convert the object to a string and print it along side it's key value pair.
          if (typeof info[key][subKey] === "object" && info[key][subKey] !== null) {
            formattedResponse.blocks.push({
              type: "section",
              text: { type: "mrkdwn", text: `    - _${subKey}_: ${JSON.stringify(info[key][subKey])}\n` },
            });
            // Else if not a address, transaction or object then print as ` - key: value`
          } else {
            formattedResponse.blocks.push({
              type: "section",
              text: { type: "mrkdwn", text: `    - _${subKey}_: ${info[key][subKey]}\n` },
            });
          }
        }
        // Else, if the input is not an object then print the values as key value pairs. First check for addresses or txs
      } else if (info[key]) {
        formattedResponse.blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: ` • _${key}_: ${info[key]}\n` },
        });

        // Else, if the value from the key value pair is null still show the key in the log. For example if a param is
        // logged but empty we still want to see the key.
      } else if (info[key] == null) {
        formattedResponse.blocks.push({ type: "section", text: { type: "mrkdwn", text: ` • _${key}_: null` } });
      }
    }
    // Add a divider to the end of the message to help distinguish messages in long lists.
    formattedResponse.blocks.push({ type: "divider" });
    return formattedResponse;
  } catch (error) {
    return {
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `*Something went wrong in the winston formatter!*\n\nError:${error}\n\nlogInfo:${JSON.stringify(
              info
            )}`,
          },
        },
      ],
    };
  }
}

type TransportOptions = NonNullable<ConstructorParameters<typeof Transport>[0]>;
type SlackPayload = { blocks?: Block[]; text?: string; mrkdwn?: boolean };
interface Options extends TransportOptions {
  name?: string;
  transportConfig: {
    escalationPathWebhookUrls?: { [key: string]: string };
    defaultWebHookUrl: string;
  };
  formatter: (info: any) => SlackFormatterResponse;
  mrkdwn?: boolean;
  proxy?: AxiosRequestConfig["proxy"];
}

class SlackHook extends Transport {
  private name: string;
  private readonly escalationPathWebhookUrls: { [key: string]: string };
  private readonly defaultWebHookUrl: string;
  private readonly formatter: (info: any) => SlackFormatterResponse;
  private readonly mrkdwn: boolean;
  private readonly axiosInstance: AxiosInstance;
  private pendingLogs = 0;

  constructor(opts: Options) {
    super(opts);
    this.name = opts.name || "slackWebhook";
    this.level = opts.level || undefined;
    this.escalationPathWebhookUrls = opts.transportConfig.escalationPathWebhookUrls || {};
    this.defaultWebHookUrl = opts.transportConfig.defaultWebHookUrl;
    this.formatter = opts.formatter;
    this.mrkdwn = opts.mrkdwn || false;
    this.axiosInstance = axios.create({
      proxy: opts.proxy,
      timeout: SLACK_HTTP_TIMEOUT_MS,
      validateStatus: (status) => {
        return status == 200;
      },
    });
  }

  get isFlushed(): boolean {
    // Winston may still have buffered writes that have not reached log().
    return this.pendingLogs === 0 && this.writableLength === 0;
  }

  async flush(): Promise<void> {
    // Unlike the general logger timeout, this waits until every queued/in-flight Slack attempt has settled.
    while (!this.isFlushed) await delay(0.05);
  }

  async log(info: any, callback: (error?: unknown) => void): Promise<void> {
    this.pendingLogs++;
    const delivery = this.deliver(info);
    // Acknowledge enqueueing to Winston. Passing delivery failures to its write callback strands buffered writes;
    // report those asynchronously via the transport's error event, with flush() responsible for awaiting delivery.
    callback();
    try {
      await delivery;
    } catch (error) {
      // Axios messages, stacks, configs and even non-Error throws may contain the secret webhook URL. Report only
      // the status rather than forwarding that object to another transport or console.
      const status = getErrorStatus(error);
      const safeError =
        error instanceof SlackRetryDelayExceeded
          ? error
          : new Error(`Slack webhook delivery failed${status === undefined ? "" : ` (HTTP ${status})`}`);
      this.emit("error", new TransportError("Slack", safeError, info));
    } finally {
      this.pendingLogs--;
    }
  }

  private async deliver(info: any): Promise<void> {
    const webhookUrl = this.escalationPathWebhookUrls[info.notificationPath] ?? this.defaultWebHookUrl;
    const blocks = this.formatter(info).blocks || [];
    const payload: SlackPayload = { mrkdwn: this.mrkdwn, blocks };
    const payloads =
      JSON.stringify(payload).length < SLACK_MAX_CHAR_LIMIT
        ? [payload]
        : processMessageBlocks(blocks).map((blocks) => ({ mrkdwn: this.mrkdwn, blocks }));
    const queue = getWebhookQueue(webhookUrl);
    // Queue the complete message atomically, so chunks cannot interleave with another log. Retry only the rejected
    // chunk, never the whole message: preceding chunks may already have been delivered successfully.
    const delivery = queue.tail.then(async () => {
      for (const payload of payloads) await postWithRetry(this.axiosInstance, webhookUrl, payload, queue);
    });
    // A failed message must not poison subsequent deliveries sharing this webhook.
    queue.tail = delivery.catch(() => undefined);
    await delivery;
  }
}

async function postWithRetry(
  axiosInstance: AxiosInstance,
  webhookUrl: string,
  payload: SlackPayload,
  queue: WebhookQueue
): Promise<void> {
  for (let retryCount = 0; ; retryCount++) {
    // Do not shorten Slack's cooldown or hold a short-lived bot for arbitrarily long Retry-After values.
    // Drop this message instead; the shared deadline also prevents queued/new logs from posting early.
    while (queue.nextPostAt > Date.now()) {
      const waitMs = queue.nextPostAt - Date.now();
      if (waitMs > SLACK_MAX_RETRY_DELAY_SECONDS * 1000 + SLACK_RETRY_JITTER_MS) {
        throw new SlackRetryDelayExceeded();
      }
      await delay(waitMs / 1000);
    }
    queue.nextPostAt = Date.now() + SLACK_POST_INTERVAL_MS;
    try {
      await axiosInstance.post(webhookUrl, payload);
      return;
    } catch (error) {
      if (!isRetryableSlackPostError(error)) throw error;
      // Even the final failed attempt imposes a cooldown on the next message. Jitter only extends Retry-After;
      // it must never cause another request to start earlier than Slack permits.
      const retryDelaySeconds = getSlackPostRetryDelaySeconds(error, retryCount);
      queue.nextPostAt = Math.max(
        queue.nextPostAt,
        Date.now() + retryDelaySeconds * 1000 + Math.random() * SLACK_RETRY_JITTER_MS
      );
      if (retryDelaySeconds > SLACK_MAX_RETRY_DELAY_SECONDS) throw new SlackRetryDelayExceeded();
      if (retryCount >= SLACK_MAX_POST_RETRIES) throw error;
    }
  }
}

export function isRetryableSlackPostError(error: unknown): boolean {
  // Slack rejects rate-limited webhook posts, so retrying a 429 cannot duplicate a delivered message. Do not retry
  // 5xx responses or connection-level failures because Slack webhook posts are not idempotent and delivery is
  // ambiguous in those cases.
  return getErrorStatus(error) === SLACK_RATE_LIMIT_STATUS_CODE;
}

export function getSlackPostRetryDelaySeconds(error: unknown, retryCount: number): number {
  const retryAfterHeader = getErrorHeader(error, "retry-after");
  if (retryAfterHeader !== undefined) {
    const retryAfterSeconds = Number(retryAfterHeader);
    if (Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0) {
      return retryAfterSeconds;
    }

    const retryAfterDateMs = Date.parse(retryAfterHeader);
    if (Number.isFinite(retryAfterDateMs)) {
      return Math.max((retryAfterDateMs - Date.now()) / 1000, 0);
    }
  }

  return Math.min(SLACK_DEFAULT_RETRY_DELAY_SECONDS * (retryCount + 1), SLACK_MAX_RETRY_DELAY_SECONDS);
}

function getErrorStatus(error: unknown): number | undefined {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  return typeof status === "number" && Number.isInteger(status) ? status : undefined;
}

function getErrorHeader(error: unknown, headerName: string): string | undefined {
  const headers = (error as { response?: { headers?: unknown } } | null)?.response?.headers;
  if (headers === undefined || headers === null) return undefined;

  const axiosHeadersGet = (headers as { get?: (name: string) => unknown }).get;
  if (typeof axiosHeadersGet === "function") return headerValueToString(axiosHeadersGet.call(headers, headerName));

  const lowerCaseHeaderName = headerName.toLowerCase();
  for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
    if (key.toLowerCase() === lowerCaseHeaderName) return headerValueToString(value);
  }
  return undefined;
}

function headerValueToString(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (Array.isArray(value)) return headerValueToString(value[0]);
  return String(value);
}

function processMessageBlocks(blocks: Block[]): Block[][] {
  // If it's more than 3000 chars then we need to split the message sent to slack API into multiple calls.
  let messageIndex = 0;

  // Split any block that's longer than 3000 chars by new line (\n) if possible.
  const splitBlocks = [];
  for (const block of blocks) {
    // If any of the smaller blocks is still larger than 3000 chars then we must redact part of the message.
    for (let smallerBlock of splitByNewLine(block)) {
      if (smallerBlock.type === "section" && JSON.stringify(smallerBlock).length > SLACK_MAX_CHAR_LIMIT) {
        smallerBlock = redactSectionBlock(smallerBlock);
      }
      splitBlocks.push(smallerBlock);
    }
  }

  const processedBlocks: Block[][] = [[]];
  for (const block of splitBlocks) {
    if (JSON.stringify([...processedBlocks[messageIndex], block]).length > SLACK_MAX_CHAR_LIMIT) {
      // If the set blocks is larger than 3000 then we must increment the message index, to enable sending the set
      // of messages over multiple calls to the slack API. The amounts to splitting up one Winston log into multiple
      // slack messages with no single slack message exceeding the 3000 char limit.
      messageIndex += 1;
    }
    if (!processedBlocks[messageIndex]) processedBlocks[messageIndex] = [];
    processedBlocks[messageIndex].push(block);
  }

  return processedBlocks;
}

// Truncate the text rather than its serialized JSON: cutting JSON can split an escape sequence (e.g. leave a lone
// backslash before the marker), making it unparseable. Shrink until the escaped block fits, as escaping adds length.
export function redactSectionBlock(block: SectionBlock): SectionBlock {
  const chars = Array.from(block.text.text);
  for (let keep = Math.min(SLACK_REDACTION_KEEP_CHARS, Math.floor(chars.length / 2)); keep > 0; keep -= 100) {
    const redacted = createSectionBlock(
      chars.slice(0, keep).join("") + SLACK_REDACTION_MARKER + chars.slice(chars.length - keep).join("")
    );
    if (JSON.stringify(redacted).length <= SLACK_MAX_CHAR_LIMIT) return redacted;
  }
  return createSectionBlock(SLACK_REDACTION_MARKER);
}

export function splitByNewLine(block: Block): Block[] {
  // No need to split if the block is already under limit.
  if (block.type === "divider" || JSON.stringify(block).length <= SLACK_MAX_CHAR_LIMIT) {
    return [block];
  }

  const lines = block.text.text.split("\n");
  const smallerBlocks: SectionBlock[] = [];
  for (let line of lines) {
    // Skip empty lines.
    if (line.length == 0) continue;

    // Add a new block if the previous block's content + current line exceed the char limit.
    line += "\n";
    const newBlock =
      smallerBlocks.length === 0
        ? createSectionBlock(line)
        : createSectionBlock(smallerBlocks[smallerBlocks.length - 1].text.text + line);
    if (JSON.stringify(newBlock).length + line.length > SLACK_MAX_CHAR_LIMIT) {
      smallerBlocks.push(createSectionBlock(line));
    } else {
      if (smallerBlocks.length === 0) smallerBlocks.push(createSectionBlock(""));
      smallerBlocks[smallerBlocks.length - 1].text.text += line;
    }
  }
  return smallerBlocks;
}

function createSectionBlock(text: string): SectionBlock {
  return {
    type: "section",
    text: { type: "mrkdwn", text },
  };
}

export function createSlackTransport(transportConfig: Options["transportConfig"]): SlackHook {
  return new SlackHook({
    level: "info",
    transportConfig,
    formatter: (info) => {
      return slackFormatter(info);
    },
  });
}
