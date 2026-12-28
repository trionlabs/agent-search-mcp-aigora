// @aigora/sdk — client tx-builders for the Aigora bounty lifecycle. The SDK returns UNSIGNED viem tx steps
// ({ to, data, value, feeCurrency?, extraGas? }); the external EOA wallet signs + broadcasts
// (AD-004/AD-017). No key is ever held here. Money-math is the AigoraEconomics canon (economics.js);
// ABIs mirror the deployed interfaces (abi.js).

export * from './economics.js';
export * from './judgeSelection.js';
export * from './tasksV2.js';
export * from './selfAgent.js';
export * from './x402.js';
export * from './erc8021.js';
export * from './receiptFeedback.js';
export {
  ERC20_ABI,
  FACTORY_ABI,
  ESCROW_ABI,
  CONTEST_ABI,
  KYC_GATEWAY_ABI,
  SELF_SESSION_AUTH_ABI,
} from './abi.js';
