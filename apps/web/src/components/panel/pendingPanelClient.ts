import {
  PendingInboxAnswer,
  PendingInboxAnswered,
  PendingInboxList,
  type PendingInboxItem,
} from "@t3tools/contracts/pendingRequestInbox";
import * as Schema from "effect/Schema";

import type { PanelAnswerOutcome, PanelListResult } from "./pendingPanel.logic";

const PENDING_REQUESTS_PATH = "/api/pending-requests";
const REQUEST_TIMEOUT_MS = 10_000;

const decodeList = Schema.decodeUnknownSync(PendingInboxList);
const decodeAnswered = Schema.decodeUnknownSync(PendingInboxAnswered);
const encodeAnswer = Schema.encodeSync(PendingInboxAnswer);

// Bearer only: a RuCode session cookie this browser holds must never stand in for the
// answer-only token, whose scope is the whole point of the panel's credential.
async function send(token: string, path: string, body?: unknown): Promise<Response | null> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  const response = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers:
      body === undefined
        ? { Authorization: `Bearer ${token}` }
        : { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    credentials: "omit",
    cache: "no-store",
    signal: controller.signal,
  }).catch(() => null);
  clearTimeout(timeout);
  return response;
}

async function readJson<T>(response: Response, decode: (value: unknown) => T): Promise<T | null> {
  try {
    return decode(await response.json());
  } catch {
    return null;
  }
}

export async function listPendingRequests(token: string): Promise<PanelListResult> {
  const response = await send(token, PENDING_REQUESTS_PATH);
  if (response === null) return { kind: "unreachable" };
  if (response.status === 401 || response.status === 403) return { kind: "revoked" };
  if (response.status !== 200) return { kind: "unreachable" };
  const list = await readJson(response, decodeList);
  return list === null ? { kind: "unreachable" } : { kind: "items", items: list.items };
}

export async function answerPendingRequest(
  token: string,
  item: Pick<PendingInboxItem, "threadId" | "requestId">,
  answer: PendingInboxAnswer,
): Promise<PanelAnswerOutcome> {
  const path = `${PENDING_REQUESTS_PATH}/${encodeURIComponent(item.threadId)}/${encodeURIComponent(item.requestId)}/answer`;
  const response = await send(token, path, encodeAnswer(answer));
  if (response === null) return "unknown";
  switch (response.status) {
    case 200:
      return (await readJson(response, decodeAnswered)) === null ? "unknown" : "answered";
    case 401:
    case 403:
      return "revoked";
    case 409:
      return "alreadyAnswered";
    case 422:
      return "notAnswerable";
    default:
      return "unknown";
  }
}
