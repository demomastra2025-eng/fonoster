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
import { TestTokenConfiguration } from "../applications/types";
import { APISERVER_SIGNALING_SERVER } from "../envs";

function optionalNumber(value: string | undefined) {
  if (value === undefined || value === null || value === "") {
    return undefined;
  }

  const parsed = Number(value);

  return Number.isFinite(parsed) ? parsed : undefined;
}

function parseAllowedMethods(value: string | undefined) {
  if (!value) {
    return ["INVITE"];
  }

  return value
    .split(",")
    .map((method) => method.trim().toUpperCase())
    .filter(Boolean);
}

const testTokenConfig = {
  ref: process.env.APISERVER_TEST_TOKEN_AGENT_REF,
  domainRef: process.env.APISERVER_TEST_TOKEN_DOMAIN_REF,
  username: process.env.APISERVER_TEST_TOKEN_USERNAME || "internal",
  domain: process.env.APISERVER_TEST_TOKEN_DOMAIN || "internal",
  displayName:
    process.env.APISERVER_TEST_TOKEN_DISPLAY_NAME || "Test Call Agent",
  targetAor:
    process.env.APISERVER_TEST_TOKEN_TARGET_AOR || "sip:voice@default",
  signalingServer:
    process.env.APISERVER_TEST_TOKEN_SIGNALING_SERVER ||
    APISERVER_SIGNALING_SERVER,
  aor:
    process.env.APISERVER_TEST_TOKEN_AOR ||
    process.env.APISERVER_TEST_TOKEN_TARGET_AOR ||
    "sip:voice@default",
  aorLink:
    process.env.APISERVER_TEST_TOKEN_AOR_LINK ||
    process.env.APISERVER_TEST_TOKEN_TARGET_AOR ||
    "sip:voice@default",
  maxContacts: optionalNumber(process.env.APISERVER_TEST_TOKEN_MAX_CONTACTS),
  allowedMethods: parseAllowedMethods(
    process.env.APISERVER_TEST_TOKEN_ALLOWED_METHODS
  ),
  privacy: process.env.APISERVER_TEST_TOKEN_PRIVACY || "NONE"
} as TestTokenConfiguration;

export { testTokenConfig };
