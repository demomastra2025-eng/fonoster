/**
 * Copyright (C) 2025 by Fonoster Inc (https://fonoster.com)
 * http://github.com/fonoster/fonoster
 *
 * This file is part of Fonoster
 *
 * Licensed under the MIT License (the "License");
 */
import { VoiceClientConfig } from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { createHash } from "crypto";
import { stat, readFile } from "fs/promises";
import * as path from "path";

const logger = getLogger({ service: "apiserver", filePath: __filename });

const RECORDINGS_DIR = "/opt/fonoster/recordings";
const DEFAULT_MAX_WAIT_MS = 10_000;
const DEFAULT_STABLE_INTERVAL_MS = 500;
const FONOSTER_RECORDING_MODES = new Set([
  "operator_direct_bridge",
  "operator",
  "direct_bridge"
]);

function splitCsv(value?: string) {
  return (value || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function isRecordingDisabled(value?: string) {
  return ["off", "false", "disabled", "no"].includes(
    String(value || "").trim().toLowerCase()
  );
}

function isOnelinkAiRuntimeOwnedRecording(config: VoiceClientConfig) {
  const aiAppRefs = splitCsv(process.env.APISERVER_ONELINK_AI_RECORDING_APP_REFS);
  const mode = String(config.metadata?.onelinkMode || "").trim().toLowerCase();

  return (
    aiAppRefs.includes(config.appRef) ||
    ["ai", "ai_voice", "onelink_ai_voice", "ai_voice_runtime"].includes(mode)
  );
}

function isFonosterOwnedRecordingMode(config: VoiceClientConfig) {
  const mode = String(config.metadata?.onelinkMode || "operator_direct_bridge")
    .trim()
    .toLowerCase();

  return FONOSTER_RECORDING_MODES.has(mode);
}

function getRecordingBaseUrl() {
  return (
    process.env.APISERVER_RECORDING_DOWNLOAD_BASE_URL ||
    (process.env.APISERVER_APP_URL
      ? `${process.env.APISERVER_APP_URL.replace(/\/+$/, "")}/api/recordings`
      : "")
  ).replace(/\/+$/, "");
}

function getDownloadSecret() {
  return (
    process.env.APISERVER_RECORDING_DOWNLOAD_SECRET ||
    process.env.APISERVER_ONELINK_RECORDING_READY_TOKEN ||
    ""
  );
}

function createSignedRecordingUrl(params: {
  baseUrl: string;
  fileName: string;
  sha256: string;
  pathSuffix?: string;
}) {
  const ttlSeconds = Number(
    process.env.APISERVER_RECORDING_DOWNLOAD_TTL_SECONDS || 86_400
  );
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const encodedFileName = encodeURIComponent(params.fileName);
  const pathSuffix = params.pathSuffix || "";
  const secret = getDownloadSecret();

  if (!secret) {
    return `${params.baseUrl}/${encodedFileName}${pathSuffix}`;
  }

  const sig = createHash("sha256")
    .update(`${params.fileName}:${params.sha256}:${expires}:${secret}`)
    .digest("hex");

  return `${params.baseUrl}/${encodedFileName}${pathSuffix}?expires=${expires}&sha256=${params.sha256}&sig=${sig}`;
}

function createSignedDownloadUrl(params: {
  baseUrl: string;
  fileName: string;
  sha256: string;
}) {
  return createSignedRecordingUrl(params);
}

function createSignedCleanupUrl(params: {
  baseUrl: string;
  fileName: string;
  sha256: string;
}) {
  return createSignedRecordingUrl({ ...params, pathSuffix: "/cleanup" });
}

async function waitForStableFile(filePath: string) {
  const maxWaitMs = Number(
    process.env.APISERVER_ONELINK_RECORDING_READY_FILE_WAIT_MS ||
      DEFAULT_MAX_WAIT_MS
  );
  const intervalMs = Number(
    process.env.APISERVER_ONELINK_RECORDING_READY_STABLE_INTERVAL_MS ||
      DEFAULT_STABLE_INTERVAL_MS
  );
  const deadline = Date.now() + maxWaitMs;
  let lastSize = -1;

  while (Date.now() < deadline) {
    try {
      const fileStat = await stat(filePath);
      if (fileStat.size > 44 && fileStat.size === lastSize) {
        return fileStat;
      }
      lastSize = fileStat.size;
    } catch {
      // File may not be visible in the apiserver mount immediately after hangup.
    }

    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }

  return stat(filePath);
}

function getWavDurationSec(buffer: Buffer) {
  const riff = buffer.subarray(0, 4).toString("ascii");
  const wave = buffer.subarray(8, 12).toString("ascii");

  if (riff !== "RIFF" || wave !== "WAVE") {
    return undefined;
  }

  const byteRate = buffer.readUInt32LE(28);
  let offset = 12;

  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.subarray(offset, offset + 4).toString("ascii");
    const chunkSize = buffer.readUInt32LE(offset + 4);

    if (chunkId === "data" && byteRate > 0) {
      return Math.round((chunkSize / byteRate) * 1000) / 1000;
    }

    offset += 8 + chunkSize + (chunkSize % 2);
  }

  return undefined;
}

async function postRecordingReadyEvent(params: {
  idempotencyKey: string;
  payload: Record<string, unknown>;
}) {
  const url = process.env.APISERVER_ONELINK_RECORDING_READY_URL;
  const token = process.env.APISERVER_ONELINK_RECORDING_READY_TOKEN;

  if (!url) {
    logger.verbose("onelink recording_ready disabled: missing endpoint");
    return;
  }

  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-idempotency-key": params.idempotencyKey
  };

  if (token) {
    headers.authorization = `Bearer ${token}`;
  }

  const response = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify(params.payload)
  });

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(
      `OneLink recording_ready failed: ${response.status} ${response.statusText} ${body}`
    );
  }
}

async function notifyRecordingReady(config: VoiceClientConfig) {
  const metadata = config.metadata || {};
  const fonosterRecording = metadata.fonosterRecording;

  if (isOnelinkAiRuntimeOwnedRecording(config)) {
    logger.verbose("recording_ready skipped because recording is OneLink runtime-owned", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      onelinkMode: metadata.onelinkMode
    });
    return;
  }

  if (isRecordingDisabled(fonosterRecording)) {
    logger.verbose("recording_ready skipped because Fonoster recording is disabled", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      fonosterRecording
    });
    return;
  }

  if (!isFonosterOwnedRecordingMode(config)) {
    logger.verbose("recording_ready skipped because mode is not Fonoster recording-owned", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      onelinkMode: metadata.onelinkMode
    });
    return;
  }

  const accountId =
    metadata.onelinkAccountId ||
    metadata.onelink_account_id ||
    metadata.chatwootAccountId ||
    metadata.chatwoot_account_id ||
    metadata.accountId ||
    metadata.account_id ||
    process.env.APISERVER_ONELINK_DEFAULT_ACCOUNT_ID;

  if (!accountId) {
    logger.verbose("recording_ready skipped because OneLink account_id is missing", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef
    });
    return;
  }

  const downloadBaseUrl = getRecordingBaseUrl();

  if (!downloadBaseUrl) {
    logger.warn("recording_ready skipped because recording download base URL is missing", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef
    });
    return;
  }

  const fileName = `${config.appRef}_${config.mediaSessionRef}.wav`;
  const filePath = path.join(RECORDINGS_DIR, fileName);

  try {
    const fileStat = await waitForStableFile(filePath);
    const buffer = await readFile(filePath);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const durationSec = getWavDurationSec(buffer);
    const mode = metadata.onelinkMode || "operator_direct_bridge";
    const downloadUrl = createSignedDownloadUrl({
      baseUrl: downloadBaseUrl,
      fileName,
      sha256
    });
    const cleanupUrl = createSignedCleanupUrl({
      baseUrl: downloadBaseUrl,
      fileName,
      sha256
    });
    const idempotencyKey = `recording_ready:${accountId}:${config.callRef}:${sha256}`;
    const endedAt = new Date().toISOString();

    const payload = {
      call_ref: config.callRef,
      account_id: Number(accountId),
      source_id: `voice_call:${config.callRef}`,
      provider_call_id: config.callRef,
      media_session_ref: config.mediaSessionRef,
      app_ref: config.appRef,
      endpoint: config.endpoint,
      ingress_number: config.ingressNumber,
      caller_number: config.callerNumber,
      recorded_by: "fonoster",
      layout: "mixed_mono",
      mode,
      download_url: downloadUrl,
      cleanup_url: cleanupUrl,
      cleanup_method: "POST",
      file_name: fileName,
      size_bytes: fileStat.size,
      duration_sec: durationSec,
      sha256,
      ended_at: endedAt
    };

    logger.info("recording_ready event prepared", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      accountId,
      mode,
      fileName,
      sizeBytes: fileStat.size,
      durationSec,
      sha256
    });

    await postRecordingReadyEvent({ idempotencyKey, payload });

    logger.info("recording_ready event delivered", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      accountId,
      idempotencyKey
    });
  } catch (err) {
    logger.error("recording_ready event failed", {
      callRef: config.callRef,
      mediaSessionRef: config.mediaSessionRef,
      appRef: config.appRef,
      error: err instanceof Error ? err.message : String(err)
    });
  }
}

export {
  notifyRecordingReady,
  isRecordingDisabled,
  isOnelinkAiRuntimeOwnedRecording,
  isFonosterOwnedRecordingMode
};
