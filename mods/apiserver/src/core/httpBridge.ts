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
import fs from "fs";
import path from "path";
import { createHash, timingSafeEqual } from "crypto";
import { Readable } from "stream";
import {
  createUpdateMembershipStatus,
  IdentityConfig
} from "@fonoster/identity";
import { getLogger } from "@fonoster/logger";
import express, { Request, Response } from "express";
import { APP_URL } from "../envs";

const logger = getLogger({ service: "apiserver", filePath: __filename });
const RECORDINGS_DIR = "/opt/fonoster/recordings";

function getDownloadSecret() {
  return (
    process.env.APISERVER_RECORDING_DOWNLOAD_SECRET ||
    process.env.APISERVER_ONELINK_RECORDING_READY_TOKEN ||
    ""
  );
}

function safeEqual(left: string, right: string) {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);

  return (
    leftBuffer.length === rightBuffer.length &&
    timingSafeEqual(leftBuffer, rightBuffer)
  );
}

function createDownloadSignature(params: {
  fileName: string;
  sha256: string;
  expires: string;
  secret: string;
}) {
  return createHash("sha256")
    .update(`${params.fileName}:${params.sha256}:${params.expires}:${params.secret}`)
    .digest("hex");
}

function getRecordingPath(id: string) {
  const fileName = path.basename(id);

  if (fileName !== id || !fileName.endsWith(".wav")) {
    return undefined;
  }

  return path.join(RECORDINGS_DIR, fileName);
}

function validateSignedRecordingRequest(
  req: Request,
  wave: Buffer,
  options: { requireSecret?: boolean } = {}
) {
  const secret = getDownloadSecret();

  if (!secret) {
    return options.requireSecret
      ? {
          ok: false,
          status: 403,
          message: "recording cleanup signature is not configured"
        }
      : { ok: true };
  }

  const expires = String(req.query.expires || "");
  const sha256 = String(req.query.sha256 || "");
  const sig = String(req.query.sig || "");

  if (!expires || !sha256 || !sig) {
    return { ok: false, status: 401, message: "missing recording download signature" };
  }

  const expiresNumber = Number(expires);

  if (!Number.isFinite(expiresNumber) || expiresNumber < Math.floor(Date.now() / 1000)) {
    return { ok: false, status: 410, message: "recording download URL expired" };
  }

  const expectedSig = createDownloadSignature({
    fileName: req.params.id as string,
    sha256,
    expires,
    secret
  });

  if (!safeEqual(sig, expectedSig)) {
    return { ok: false, status: 403, message: "invalid recording download signature" };
  }

  const actualSha256 = createHash("sha256").update(wave).digest("hex");

  if (!safeEqual(sha256, actualSha256)) {
    return { ok: false, status: 409, message: "recording checksum mismatch" };
  }

  return { ok: true };
}

function httpBridge(identityConfig: IdentityConfig, params: { port: number }) {
  const { port } = params;
  const app = express();
  const streamMap = new Map<string, Readable>();

  app.get(
    "/api/identity/accept-invite",
    async (req: Request, res: Response) => {
      try {
        await createUpdateMembershipStatus(identityConfig)(
          req.query.token as string
        );
        res.redirect(APP_URL);
      } catch (error) {
        logger.verbose("error updating membership status", error);
        res.redirect(identityConfig.workspaceInviteFailUrl);
      }
    }
  );

  app.post("/api/recordings/:id/cleanup", (req: Request, res: Response) => {
    try {
      const recordingPath = getRecordingPath(req.params.id as string);

      if (!recordingPath) {
        res.status(404).json({ status: "not_found", id: req.params.id });
        return;
      }

      if (!fs.existsSync(recordingPath)) {
        res.status(404).json({ status: "already_deleted", id: req.params.id });
        return;
      }

      const wave = fs.readFileSync(recordingPath);
      const validation = validateSignedRecordingRequest(req, wave, {
        requireSecret: true
      });

      if (!validation.ok) {
        logger.warn("recording cleanup rejected", {
          id: req.params.id,
          reason: validation.message
        });
        res.status(validation.status).send(validation.message);
        return;
      }

      fs.unlinkSync(recordingPath);
      logger.info("recording cleanup completed", { id: req.params.id });
      res.status(200).json({ status: "deleted", id: req.params.id });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        res.status(404).json({ status: "already_deleted", id: req.params.id });
        return;
      }

      logger.warn("recording cleanup failed", {
        id: req.params.id,
        error
      });
      res.status(500).send("recording cleanup failed");
    }
  });

  app.get("/api/recordings/:id", (req: Request, res: Response) => {
    try {
      const recordingPath = getRecordingPath(req.params.id as string);

      if (!recordingPath || !fs.existsSync(recordingPath)) {
        res.status(404).send("recording not found");
        return;
      }

      const wave = fs.readFileSync(recordingPath);
      const validation = validateSignedRecordingRequest(req, wave);

      if (!validation.ok) {
        logger.warn("recording download rejected", {
          id: req.params.id,
          reason: validation.message
        });
        res.status(validation.status).send(validation.message);
        return;
      }

      res.setHeader("content-type", "audio/wav");
      res.setHeader("cache-control", "private, max-age=0, no-store");
      res.send(wave);
    } catch (error) {
      logger.warn("recording download failed", {
        id: req.params.id,
        error
      });
      res.status(500).send("recording download failed");
    }
  });

  app.listen(port, () => {
    logger.info(`HTTP bridge is running on port ${port}`);
  });

  return {
    addStream: (id: string, stream: Readable) => {
      streamMap.set(id, stream);
    },
    removeStream: (id: string) => {
      logger.verbose(`removing stream with id: ${id}`);
      const stream = streamMap.get(id);
      if (stream) {
        stream.destroy();
      }
      streamMap.delete(id);
    },
    getStream: (id: string) => {
      return streamMap.get(id);
    }
  };
}

export { httpBridge };
