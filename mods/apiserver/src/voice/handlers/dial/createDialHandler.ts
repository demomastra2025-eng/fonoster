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
import {
  CALL_CONTEXT,
  DialRequest,
  DialStatus,
  STASIS_APP_NAME
} from "@fonoster/common";
import { getLogger } from "@fonoster/logger";
import { Client, type Bridge } from "ari-client";
import { v4 as uuidv4 } from "uuid";
import { ASTERISK_SYSTEM_DOMAIN, ASTERISK_TRUNK } from "../../../envs";
import { createHandleDialEventsWithVoiceClient } from "../../../utils";
import { AriEvent as AE, ChannelVar, VoiceClient } from "../../types";
import { createGetChannelVarWithoutThrow } from "../../utils/createGetChannelVarWithoutThrow";
import { handleChannelLeftBridge } from "./handleChannelLeftBridge";
import { handleStasisEnd } from "./handleStasisEnd";
import { handleStasisStart } from "./handleStasisStart";
import { failAppHandoff, registerAppHandoff } from "./appHandoffRegistry";

const APP_DESTINATION_PREFIX = "app:";

type VoiceClientWithBridge = VoiceClient & { bridge?: Bridge };
const logger = getLogger({ service: "apiserver", filePath: __filename });

function isAppDestination(destination: string) {
  return destination.startsWith(APP_DESTINATION_PREFIX);
}

function getAppRefFromDestination(destination: string) {
  return destination.slice(APP_DESTINATION_PREFIX.length).trim();
}

function mergeMetadata(
  currentMetadata: string,
  handoffMetadata?: Record<string, unknown>
) {
  if (!handoffMetadata || typeof handoffMetadata !== "object") {
    return currentMetadata || "{}";
  }

  let parsedMetadata: Record<string, unknown> = {};
  try {
    parsedMetadata = JSON.parse(currentMetadata || "{}");
  } catch {
    parsedMetadata = { previous_metadata: currentMetadata };
  }

  return JSON.stringify({
    ...parsedMetadata,
    ...handoffMetadata
  });
}

function buildPjsipEndpoint(destination: string) {
  const target = destination.trim();
  if (target.toUpperCase().startsWith("PJSIP/")) {
    return target;
  }

  const targetUri =
    target.toLowerCase().startsWith("sip:") ||
    target.toLowerCase().startsWith("sips:")
      ? target
      : target.includes("@")
        ? `sip:${target}`
        : `sip:${target}@${ASTERISK_SYSTEM_DOMAIN}`;

  return `PJSIP/${ASTERISK_TRUNK}/${targetUri}`;
}

// TODO: Needs request validation
function createDialHandler(ari: Client, voiceClient: VoiceClient) {
  return async function dial(request: DialRequest) {
    const { mediaSessionRef: channelId, destination, timeout } = request;
    const requestWithCaller = request as DialRequest & {
      callerId?: string;
      caller_id?: string;
    };

    try {
      const callerChannel = await ari.channels.get({ channelId });
      const getChannelVarWithoutThrow =
        createGetChannelVarWithoutThrow(callerChannel);

      const ingressNumber =
        (await getChannelVarWithoutThrow(ChannelVar.INGRESS_NUMBER))?.value ||
        "";
      const dodNumber =
        requestWithCaller.callerId ||
        requestWithCaller.caller_id ||
        ingressNumber;

      const currentCallRef =
        (await getChannelVarWithoutThrow(ChannelVar.CALL_REF))?.value ||
        uuidv4();

      if (isAppDestination(destination)) {
        const appRef = getAppRefFromDestination(destination);

        if (!appRef) {
          throw new Error("app destination requires a valid appRef");
        }

        const callDirection =
          (await getChannelVarWithoutThrow(ChannelVar.CALL_DIRECTION))?.value ||
          "from-pstn";
        const currentMetadata =
          (await getChannelVarWithoutThrow(ChannelVar.METADATA))?.value || "{}";
        const metadata = mergeMetadata(currentMetadata, request.metadata);

        await Promise.all([
          ari.channels.setChannelVar({
            channelId,
            variable: ChannelVar.APP_REF,
            value: appRef
          }),
          ari.channels.setChannelVar({
            channelId,
            variable: ChannelVar.CALL_DIRECTION,
            value: callDirection
          }),
          ari.channels.setChannelVar({
            channelId,
            variable: ChannelVar.INGRESS_NUMBER,
            value: ingressNumber
          }),
          ari.channels.setChannelVar({
            channelId,
            variable: ChannelVar.METADATA,
            value: metadata
          }),
          ari.channels.setChannelVar({
            channelId,
            variable: ChannelVar.CALL_REF,
            value: currentCallRef
          })
        ]);

        registerAppHandoff({
          mediaSessionRef: channelId,
          callRef: currentCallRef,
          appRef,
          parentVoiceClient: voiceClient
        });

        voiceClient.sendResponse({
          dialStatus: {
            mediaSessionRef: channelId,
            status: DialStatus.TRYING
          }
        });

        try {
          await ari.channels.continueInDialplan({
            channelId,
            context: CALL_CONTEXT.replace("-common", ""),
            extension: "voice",
            priority: 1
          });
        } catch (err) {
          failAppHandoff(channelId);
          throw err;
        }

        return;
      }

      const existingBridge = (voiceClient as VoiceClientWithBridge).bridge;
      const bridge =
        existingBridge ||
        (await ari.bridges.create({
          type: "mixing"
        }));

      // eslint-disable-next-line new-cap
      const dialed = ari.Channel();

      if (!existingBridge) {
        await bridge.addChannel({ channel: channelId });
      }

      await dialed.originate({
        app: STASIS_APP_NAME,
        endpoint: buildPjsipEndpoint(destination),
        timeout,
        variables: {
          "PJSIP_HEADER(add,X-Call-Ref)": currentCallRef,
          "PJSIP_HEADER(add,X-Dod-Number)": dodNumber,
          "PJSIP_HEADER(add,X-Is-Api-Originated-Type)": "true"
        }
      });

      await ari.channels.ring({ channelId });

      dialed.once(
        AE.STASIS_START,
        handleStasisStart({ ari, request, bridge, dialed })
      );

      dialed.once(
        AE.CHANNEL_LEFT_BRIDGE,
        handleChannelLeftBridge({
          bridge,
          dialed,
          destroyBridge: !existingBridge
        })
      );

      dialed.once(AE.STASIS_END, handleStasisEnd(request));

      dialed.on(
        AE.DIAL,
        createHandleDialEventsWithVoiceClient(voiceClient, channelId)
      );

      voiceClient.sendResponse({
        dialStatus: {
          mediaSessionRef: channelId,
          status: DialStatus.TRYING
        }
      });
    } catch (err) {
      logger.error("dial request failed", {
        mediaSessionRef: channelId,
        destination,
        message: err instanceof Error ? err.message : String(err)
      });

      voiceClient.sendResponse({
        dialStatus: {
          mediaSessionRef: channelId,
          status: DialStatus.FAILED
        }
      });
    }
  };
}

export { createDialHandler };
