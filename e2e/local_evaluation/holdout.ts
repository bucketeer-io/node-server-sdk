import test, { ExecutionContext } from 'ava';
import { Logger, User, defineBKTConfig, initializeBKTClient } from '../../lib';
import { APIClient } from '../../lib/api/client';
import { BKTClientImpl } from '../../lib/client';
import { Evaluation } from '../../lib/objects/evaluation';
import { Event } from '../../lib/objects/event';
import { EvaluationEvent, isEvaluationEvent } from '../../lib/objects/evaluationEvent';
import { HoldoutGroup, HoldoutGroupFeature } from '../../lib/objects/holdout';
import { RegisterEventsResponse } from '../../lib/objects/response';
import { SourceId } from '../../lib/objects/sourceId';
import { nodeSDKVersion } from '../../lib/objects/version';
import {
  API_ENDPOINT,
  SCHEME,
  CLIENT_API_KEY,
  SERVER_API_KEY,
  FEATURE_TAG,
  FEATURE_ID_HOLDOUT,
  HOLDOUT_USER_ID,
} from '../constants/constants';

/**
 * E2E test for holdout groups.
 *
 * It requires the following fixtures in the test environment (Bucketeer
 * server 2.4.0 or later):
 *
 * Flag FEATURE_ID_HOLDOUT (string, tag `nodejs`, enabled):
 *   - A fixed default strategy, and no targeting rule
 *
 * Holdout group "Holdout for E2E tests", which the e2e tests of all the SDKs
 * share:
 *   - In the RUNNING status. It is set up by hand on the console and stops on
 *     2030/03/04
 *   - SEGMENT assignment, with a segment that has the user HOLDOUT_USER_ID
 *   - Targets the flag with a holdout variation that is not the variation of
 *     the default strategy
 *
 * The test verifies the events the SDK sends and that the server accepts
 * them, not what the server stores.
 */

// The number of users outside the segment of the group. They are evaluated
// locally and by the server, next to HOLDOUT_USER_ID.
const HOLDOUT_USERS = 10;
// A holdout change reaches the gateway within seconds. The worst case is a
// missed cache refresh and an expired in-memory cache.
const PROPAGATION_TIMEOUT_MS = 150_000;
const SERVER_ATTEMPTS = 3;
const TEST_TIMEOUT_MS = 10 * 60 * 1000;

// APIClient takes the host without the scheme.
const API_HOST = (API_ENDPOINT ?? '').replace(/^https?:\/\//, '');

type HoldoutTarget = { group: HoldoutGroup; feature: HoldoutGroupFeature };

type RegisteredBatch = {
  events: Event[];
  outcome: Promise<{ response?: RegisterEventsResponse; error?: unknown }>;
};

// Keeps the warnings and the errors of the SDK, so the test can report them.
class RecordingLogger implements Logger {
  readonly warnings: string[] = [];
  readonly errors: string[] = [];

  error(...args: unknown[]): void {
    this.errors.push(args.map(String).join(' '));
  }
  warn(...args: unknown[]): void {
    this.warnings.push(args.map(String).join(' '));
  }
  info(): void {}
  debug(): void {}
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Calls fn until it returns true or the time is over.
async function eventually(
  fn: () => Promise<boolean>,
  timeoutMs: number,
  intervalMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fn()) {
      return true;
    }
    if (Date.now() + intervalMs > deadline) {
      return false;
    }
    await sleep(intervalMs);
  }
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// Returns the holdout group that targets the flag in the getFeatureFlags
// response. It reads the JSON the gateway really sends, which the unit tests
// can only imitate.
async function findHoldoutTarget(
  featureId: string,
): Promise<{ target?: HoldoutTarget; holdoutGroups?: HoldoutGroup[] }> {
  const client = new APIClient(API_HOST, SERVER_API_KEY);
  const [res] = await client.getFeatureFlags(
    FEATURE_TAG,
    '',
    0,
    SourceId.NODE_SERVER,
    nodeSDKVersion,
  );
  if (!res.features.some((f) => f.id === featureId)) {
    throw new Error(
      `the flag ${featureId} is not delivered. It must be enabled and have the tag ${FEATURE_TAG}`,
    );
  }
  for (const group of res.holdoutGroups ?? []) {
    for (const feature of group.features ?? []) {
      if (feature.featureId === featureId) {
        return { target: { group, feature }, holdoutGroups: res.holdoutGroups };
      }
    }
  }
  return { holdoutGroups: res.holdoutGroups };
}

// Checks the fields the local evaluation depends on.
function assertHoldoutTarget(t: ExecutionContext, target: HoldoutTarget) {
  const { group, feature } = target;
  t.truthy(group.id);
  t.truthy(group.environmentId);
  t.true(['RUNNING', 'ANALYSIS'].includes(group.status), `status: ${group.status}`);
  t.is(feature.holdoutGroupId, group.id);
  t.truthy(feature.holdoutVariationId);
  t.is(group.assignmentType, 'SEGMENT');
  t.truthy(group.segmentId);
}

// Returns the evaluation of the server, which is what the local evaluation
// must match. The shared backend sometimes answers slowly, so a request that
// fails is sent again, and every failure is logged so that a slow backend is
// not mistaken for a holdout problem.
async function getServerEvaluation(
  t: ExecutionContext,
  client: APIClient,
  featureId: string,
  user: User,
): Promise<Evaluation> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= SERVER_ATTEMPTS; attempt++) {
    try {
      const [res] = await client.getEvaluation(
        FEATURE_TAG,
        user,
        featureId,
        SourceId.NODE_SERVER,
        nodeSDKVersion,
      );
      if (!res.evaluation || !res.evaluation.reason) {
        throw new Error(`the response has no evaluation or no reason: ${JSON.stringify(res)}`);
      }
      return res.evaluation;
    } catch (e) {
      lastError = e;
      t.log(
        `getEvaluation failed (attempt: ${attempt}/${SERVER_ATTEMPTS}, userId: ${user.id}): ${errorMessage(e)}`,
      );
      await sleep(5000);
    }
  }
  throw new Error(
    `the server did not evaluate ${user.id}. This is a request failure, not a holdout result: ` +
      errorMessage(lastError),
  );
}

function newHoldoutUsers(): User[] {
  const users: User[] = [{ id: HOLDOUT_USER_ID, data: {} }];
  for (let i = 0; i < HOLDOUT_USERS; i++) {
    users.push({ id: `bucketeer-nodejs-server-holdout-user-id-${i}`, data: {} });
  }
  return users;
}

// Records every batch of events the SDK sends, and what the server answers.
function recordRegisteredEvents(client: BKTClientImpl): RegisteredBatch[] {
  const batches: RegisteredBatch[] = [];
  const apiClient = client.apiClient;
  const registerEvents = apiClient.registerEvents.bind(apiClient);
  apiClient.registerEvents = (events, sourceId, sdkVersion, signal) => {
    const result = registerEvents(events, sourceId, sdkVersion, signal);
    batches.push({
      events,
      outcome: result.then(
        ([response]) => ({ response }),
        (error: unknown) => ({ error }),
      ),
    });
    return result;
  };
  return batches;
}

// Returns the evaluation events of the flag, in the order the SDK created them.
function evaluationEventsOf(events: Event[], featureId: string): EvaluationEvent[] {
  return events
    .map((e) => e.event)
    .filter((e): e is EvaluationEvent => isEvaluationEvent(e) && e.featureId === featureId);
}

// Evaluates the same users locally and on the server. The server decides who
// is held out, and the local evaluation must agree with it for every user.
test.serial('holdout: the local evaluation matches the server', async (t) => {
  t.timeout(TEST_TIMEOUT_MS);
  const featureId = FEATURE_ID_HOLDOUT;

  // The group reaches the SDK in the getFeatureFlags response
  let target: HoldoutTarget | undefined;
  let lastError: unknown;
  let lastHoldoutGroups: HoldoutGroup[] | undefined;
  const delivered = await eventually(
    async () => {
      try {
        const found = await findHoldoutTarget(featureId);
        target = found.target;
        lastHoldoutGroups = found.holdoutGroups;
        lastError = undefined;
        return target !== undefined;
      } catch (e) {
        lastError = e;
        return false;
      }
    },
    PROPAGATION_TIMEOUT_MS,
    2000,
  );
  if (!delivered) {
    // Tell a request that fails from a response without the group
    t.log(`the last error of getFeatureFlags: ${lastError ? errorMessage(lastError) : 'none'}`);
    t.log(`the holdoutGroups the gateway sends: ${JSON.stringify(lastHoldoutGroups)}`);
    t.fail(`getFeatureFlags must deliver a holdout group that targets ${featureId}`);
    return;
  }
  assertHoldoutTarget(t, target!);
  t.log(`holdout group: ${JSON.stringify(target!.group)}`);

  // The evaluations of the server
  const users = newHoldoutUsers();
  const expected = new Map<string, Evaluation>();
  const heldOut: User[] = [];
  const notHeldOut: User[] = [];
  const serverClient = new APIClient(API_HOST, CLIENT_API_KEY);
  const serverStart = Date.now();
  for (const user of users) {
    const evaluation = await getServerEvaluation(t, serverClient, featureId, user);
    expected.set(user.id, evaluation);
    if (evaluation.reason?.type === 'HOLDOUT') {
      heldOut.push(user);
    } else {
      notHeldOut.push(user);
    }
  }
  t.log(
    `server: ${heldOut.length} held-out users, ${notHeldOut.length} other users ` +
      `(${Math.round((Date.now() - serverStart) / 1000)}s)`,
  );

  // A run in which the server holds nobody out, or everybody, proves nothing
  if (heldOut.length === 0 || notHeldOut.length === 0) {
    t.fail(`the server holds ${heldOut.length === 0 ? 'no user' : 'every user'} out`);
    return;
  }
  t.is(
    expected.get(HOLDOUT_USER_ID)?.reason?.type,
    'HOLDOUT',
    `the server does not hold the user of the segment out: ${HOLDOUT_USER_ID}`,
  );
  for (const user of heldOut) {
    const evaluation = expected.get(user.id)!;
    t.is(evaluation.reason?.holdoutGroupId, target!.group.id, `userId: ${user.id}`);
    t.is(evaluation.variationId, target!.feature.holdoutVariationId, `userId: ${user.id}`);
  }

  // The local evaluation
  const logger = new RecordingLogger();
  const client = initializeBKTClient(
    defineBKTConfig({
      apiEndpoint: API_ENDPOINT,
      scheme: SCHEME,
      apiKey: SERVER_API_KEY,
      featureTag: FEATURE_TAG,
      logger,
      enableLocalEvaluation: true,
      cachePollingInterval: 60_000,
    }),
  ) as BKTClientImpl;
  const batches = recordRegisteredEvents(client);
  try {
    await client.waitForInitialization({ timeout: 30_000 });
    // The SDK polls the flags and the segment users separately, so wait
    // until it holds the group and its segment
    const held = await eventually(
      async () =>
        (await client.stringVariationDetails(heldOut[0], featureId, 'default')).reason ===
        'HOLDOUT',
      PROPAGATION_TIMEOUT_MS,
      1000,
    );
    if (!held) {
      t.log(`SDK warnings: ${JSON.stringify(logger.warnings)}`);
      t.log(`SDK errors: ${JSON.stringify(logger.errors)}`);
      t.fail(`the local evaluation does not hold the user out: ${heldOut[0].id}`);
      return;
    }
    let mismatches = 0;
    for (const user of users) {
      const evaluation = expected.get(user.id)!;
      const details = await client.stringVariationDetails(user, featureId, 'default');
      if (
        details.variationId !== evaluation.variationId ||
        details.variationValue !== evaluation.variationValue ||
        details.reason !== evaluation.reason?.type ||
        details.featureVersion !== evaluation.featureVersion
      ) {
        mismatches++;
        t.log(
          `userId: ${user.id}\n` +
            `  server: variation ${evaluation.variationId} (${evaluation.variationValue}), ` +
            `reason ${evaluation.reason?.type}, version ${evaluation.featureVersion}\n` +
            `  local:  variation ${details.variationId} (${details.variationValue}), ` +
            `reason ${details.reason}, version ${details.featureVersion}`,
        );
      }
    }
    t.log(`local: ${mismatches} of ${users.length} users differ from the server`);
    t.is(mismatches, 0, 'the local evaluation differs from the server');
  } finally {
    // The remaining events are sent here
    await client.destroy();
  }

  // The server must accept every event
  let sent = 0;
  let failedBatches = 0;
  const sentEvents: Event[] = [];
  for (const batch of batches) {
    const { response, error } = await batch.outcome;
    const rejected = Object.keys(response?.errors ?? {});
    if (error !== undefined || rejected.length > 0) {
      failedBatches++;
      t.log(
        `registerEvents failed (${batch.events.length} events): ` +
          (error !== undefined ? errorMessage(error) : JSON.stringify(response?.errors)),
      );
      continue;
    }
    sent += batch.events.length;
    sentEvents.push(...batch.events);
  }
  t.log(
    `events: ${sent} sent in ${batches.length} batches, ${failedBatches} failed batches, ` +
      `${client.eventStore.size()} not sent`,
  );
  t.is(failedBatches, 0, 'the server did not accept every batch of events');
  t.is(client.eventStore.size(), 0, 'some events were not sent');

  // The last evaluation event of every user has the reason of the server,
  // and the holdout group ID when the user is held out
  const lastEvents = new Map<string, EvaluationEvent>();
  for (const event of evaluationEventsOf(sentEvents, featureId)) {
    lastEvents.set(event.userId, event);
  }
  let wrongEvents = 0;
  for (const user of users) {
    const evaluation = expected.get(user.id)!;
    const event = lastEvents.get(user.id);
    if (
      event === undefined ||
      event.reason?.type !== evaluation.reason?.type ||
      (event.reason?.holdoutGroupId ?? '') !== (evaluation.reason?.holdoutGroupId ?? '') ||
      event.variationId !== evaluation.variationId ||
      event.featureVersion !== evaluation.featureVersion
    ) {
      wrongEvents++;
      t.log(
        `userId: ${user.id}\n` +
          `  server: ${JSON.stringify(evaluation.reason)}, variation ${evaluation.variationId}\n` +
          `  event:  ${JSON.stringify(event?.reason)}, variation ${event?.variationId}`,
      );
    }
  }
  t.log(`events: ${wrongEvents} of ${users.length} users have a wrong evaluation event`);
  t.is(wrongEvents, 0, 'the evaluation events differ from the server');

  if (logger.warnings.length > 0) {
    t.log(`SDK warnings: ${JSON.stringify(logger.warnings)}`);
  }
  t.deepEqual(logger.errors, [], 'the SDK logged errors');

  // The remote evaluation of the SDK reports the reason of the server, and
  // its evaluation event keeps the holdout group ID
  const remoteLogger = new RecordingLogger();
  const remoteClient = initializeBKTClient(
    defineBKTConfig({
      apiEndpoint: API_ENDPOINT,
      scheme: SCHEME,
      apiKey: CLIENT_API_KEY,
      featureTag: FEATURE_TAG,
      logger: remoteLogger,
    }),
  ) as BKTClientImpl;
  try {
    const user = heldOut[0];
    const evaluation = expected.get(user.id)!;
    const details = await remoteClient.stringVariationDetails(user, featureId, 'default');
    t.is<string | undefined, string | undefined>(
      details.reason,
      evaluation.reason?.type,
      `userId: ${user.id}`,
    );
    t.is(details.variationId, evaluation.variationId, `userId: ${user.id}`);
    const [event] = evaluationEventsOf(remoteClient.eventStore.getAll(), featureId);
    t.truthy(event, 'the remote evaluation created no evaluation event');
    t.is(event?.reason?.type, evaluation.reason?.type);
    t.is(event?.reason?.holdoutGroupId ?? '', evaluation.reason?.holdoutGroupId ?? '');
  } finally {
    await remoteClient.destroy();
  }
  t.deepEqual(remoteLogger.errors, [], 'the SDK logged errors in remote evaluation');
});
