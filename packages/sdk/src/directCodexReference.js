// Codex0.163 experimental app-server data seam. No process, policy or browser launcher.
import { directData } from './directConsumerData.js';

const fail = code => { throw new Error(code); };
const opaque = value => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\u0000-\u001f\u007f]/.test(value);
const publicErrors = new Set(['connection_unavailable', 'invocation_conflict', 'invalid_input', 'input_too_large',
  'forbidden_action', 'review_capacity', 'review_unavailable', 'owner_changed', 'owner_unavailable',
  'owner_network_mismatch', 'selection_unavailable', 'selection_stale', 'storage_unavailable',
  'locks_unavailable', 'lock_unavailable', 'purchase_not_found', 'reconciliation_required',
  'challenge_transport_failed', 'challenge_unavailable', 'challenge_invalid', 'challenge_mismatch',
  'delivery_policy_mismatch']);
const inputSchema = { type: 'object', additionalProperties: false,
  required: ['agentDocId', 'serviceDocId', 'input'], properties: {
    agentDocId: { type: 'string', minLength: 1, maxLength: 256 },
    serviceDocId: { type: 'string', minLength: 1, maxLength: 256 }, input: { type: 'object' },
  } };
const dynamicTools = [
  { type: 'function', name: 'request_service_review', deferLoading: false,
    description: 'Prepare an unsigned service request for human review. Cannot approve, sign, pay or disclose results.', inputSchema },
  { type: 'function', name: 'get_service_review', deferLoading: false,
    description: 'Read public status of the same retained service request. Does not retry or pay.', inputSchema },
];

/** Wire ONLY to the retained trusted app-server transport, outside model access.
 * Supply threadId from thread/start's actual response and call startTurn with the
 * actual turn/start response or trusted turn/started notification; call finishTurn
 * on the matching retained thread's turn/completed notification. Pass native
 * requests here, not JSON supplied in a model message. Return each response to
 * that SAME transport/request. Closing its transport must call close().
 * Register these flat dynamicTools with capabilities.experimentalApi=true.
 * This seam does not qualify host isolation, authenticate a human or expose
 * reference.inspect: the human channel remains separate and unimplemented here.
 */
export function createCodexReviewAdapter({ reference, connectionId, threadId }) {
  if (typeof reference?.connect !== 'function' || !opaque(connectionId) || !opaque(threadId)) fail('connection_unavailable');
  const connection = reference.connect(connectionId), requests = new Set(), handlers = new Set();
  let activeTurn = null, closed = false;
  function retireTurn() {
    activeTurn = null;
    for (const controller of handlers) controller.abort();
  }
  const reply = (id, success, value) => ({ id, result: { success,
    contentItems: [{ type: 'inputText', text: JSON.stringify(directData(value, 8192)) }] } });
  return Object.freeze({
    dynamicTools: structuredClone(dynamicTools),
    startTurn(turnId) {
      if (closed || !opaque(turnId)) fail('connection_unavailable');
      if (activeTurn !== turnId) retireTurn();
      activeTurn = turnId;
    },
    finishTurn(expectedTurnId) {
      if (!opaque(expectedTurnId)) fail('connection_unavailable');
      if (activeTurn === expectedTurnId) retireTurn();
    },
    async handle(raw) {
      const message = directData(raw, 40960);
      // Audit notifications are not executable requests; never execute them twice.
      if (!message || message.method !== 'item/tool/call' || !Object.hasOwn(message, 'id')) return null;
      const id = message.id;
      if (!(typeof id === 'string' && opaque(id)) && !Number.isSafeInteger(id)) fail('connection_unavailable');
      let controller;
      try {
        if (closed) fail('connection_unavailable');
        const requestKey = JSON.stringify(id);
        if (requests.has(requestKey)) fail('invocation_conflict');
        if (requests.size >= 128) fail('review_capacity');
        requests.add(requestKey);
        const params = message.params;
        if (!params || params.threadId !== threadId || !activeTurn || params.turnId !== activeTurn
          || params.namespace != null || !opaque(params.callId)) fail('connection_unavailable');
        controller = new AbortController();
        handlers.add(controller);
        const status = await connection.call({ threadId: params.threadId, turnId: params.turnId,
          callId: params.callId }, params.tool, params.arguments, { signal: controller.signal });
        if (closed || activeTurn !== params.turnId) fail('connection_unavailable');
        return reply(id, true, status);
      } catch (error) {
        return reply(id, false, { error: publicErrors.has(error?.message) ? error.message : 'review_unavailable' });
      } finally {
        // A delivered review stays available to the human until its original deadline.
        // Only in-flight handlers are cancelled when their native turn retires.
        if (controller) handlers.delete(controller);
      }
    },
    close() { closed = true; retireTurn(); connection.disconnect(); },
  });
}
