/**
 * Copyright (C) 2025 by Fonoster Inc (https://fonoster.com)
 * http://github.com/fonoster/fonoster
 *
 * This file is part of Fonoster
 *
 * Licensed under the MIT License (the "License");
 * you may not use this file except in compliance with
 * the License. You may obtain a copy of the License at
 *
 *    https://opensource.org/licenses/MIT
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { CallType } from "@fonoster/types";
import { v4 as uuidv4 } from "uuid";
import { mapCallDirectionToEnum } from "./mapCallDirectionToEnum";

const ACCESS_KEY_ID_HEADER = "X-Access-Key-Id";
const CALL_REF_HEADER = "X-Call-Ref";
const CALL_DIRECTION_HEADER = "X-Call-Direction";
const DOD_NUMBER_HEADER = "X-Dod-Number";
const API_ORIGINATED_TYPE_HEADER = "X-Is-Api-Originated-Type";

const CALL_REF_CACHE_TTL_MS = 2 * 60 * 60 * 1000;
const MAX_CALL_REF_CACHE_SIZE = 10000;
const callRefsByCallId = new Map<string, { ref: string; updatedAt: number }>();

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function cleanupCallRefCache(now = Date.now()) {
  if (callRefsByCallId.size <= MAX_CALL_REF_CACHE_SIZE) {
    return;
  }

  Array.from(callRefsByCallId.entries()).forEach(([callId, entry]) => {
    if (now - entry.updatedAt > CALL_REF_CACHE_TTL_MS) {
      callRefsByCallId.delete(callId);
    }
  });
}

function rememberCallRef(callId: string, ref: string, now = Date.now()) {
  if (!callId || !ref) {
    return;
  }

  cleanupCallRefCache(now);
  callRefsByCallId.set(callId, { ref, updatedAt: now });
}

function resolveCallRef(callId: string, headerCallRef: string): string {
  if (headerCallRef) {
    rememberCallRef(callId, headerCallRef);
    return headerCallRef;
  }

  const known = callRefsByCallId.get(callId);
  if (known) {
    rememberCallRef(callId, known.ref);
    return known.ref;
  }

  const generatedRef = uuidv4();
  rememberCallRef(callId, generatedRef);
  return generatedRef;
}

function transformEvent(
  event: Record<string, unknown>
): Record<string, unknown> {
  const transformedEvent: Record<string, unknown> = { ...event };

  if (event.startTime) {
    const time = new Date(event.startTime as string).getTime() / 1000;
    transformedEvent.startedAt = time;
    transformedEvent.endedAt = time;
    delete transformedEvent.startTime;
  }

  if (event.endTime) {
    transformedEvent.endedAt =
      new Date(event.endTime as string).getTime() / 1000;
    delete transformedEvent.endTime;
  }

  if (event.hangupCause) {
    transformedEvent.status = event.hangupCause;
    delete transformedEvent.hangupCause;
  }

  if (event.to) {
    const to = event.to as string;
    transformedEvent.to = to.split("@")[0].replace("sip:", "");
  }

  const extraHeaders = event.extraHeaders as Record<string, string>;
  const callId = stringValue(event.callId);

  if (extraHeaders) {
    if (extraHeaders[ACCESS_KEY_ID_HEADER]) {
      transformedEvent.accessKeyId = extraHeaders[ACCESS_KEY_ID_HEADER];
    }

    if (extraHeaders[CALL_REF_HEADER]) {
      transformedEvent.ref = resolveCallRef(callId, extraHeaders[CALL_REF_HEADER]);
    } else {
      transformedEvent.ref = resolveCallRef(callId, "");
    }

    if (extraHeaders[DOD_NUMBER_HEADER]) {
      transformedEvent.from = extraHeaders[DOD_NUMBER_HEADER];
    }

    if (extraHeaders[API_ORIGINATED_TYPE_HEADER]) {
      transformedEvent.type = CallType.API_ORIGINATED;
    }

    if (extraHeaders[CALL_DIRECTION_HEADER]) {
      transformedEvent.direction = mapCallDirectionToEnum(
        extraHeaders[CALL_DIRECTION_HEADER]
      );
    }
  }

  // Delete the extra headers as they may contain sensitive information
  delete transformedEvent.extraHeaders;
  delete transformedEvent.callId;

  if (callId && (event.endTime || event.hangupCause)) {
    callRefsByCallId.delete(callId);
  }

  return transformedEvent;
}

export { transformEvent };
