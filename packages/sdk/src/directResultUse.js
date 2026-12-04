// The model receives this explicit projection, never a purchase/storage snapshot.
export const RESULT_USE_MAX_BYTES = 8192;
const encoder = new TextEncoder();
const invalid = () => { throw new Error('invalid_result_use'); };
export function resultUseTarget(value) {
  if (!value || typeof value.uid !== 'string' || !value.uid || value.uid.length > 128
    || value.convId !== 'default' || value.chainId !== 11142220
    || !Number.isSafeInteger(value.contextGeneration) || value.contextGeneration < 0
    || typeof value.provider !== 'string' || !/^[a-z]{1,32}$/.test(value.provider)
    || typeof value.model !== 'string' || !value.model || value.model.length > 128
    || value.maxContentBytes !== RESULT_USE_MAX_BYTES) invalid();
  return { uid: value.uid, convId: value.convId, contextGeneration: value.contextGeneration,
    chainId: value.chainId, provider: value.provider, model: value.model, maxContentBytes: RESULT_USE_MAX_BYTES };
}
function publicUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) invalid();
  let url;
  try { url = new URL(value); } catch { invalid(); }
  if (url.protocol !== 'https:' || url.username || url.password) invalid();
  return value;
}
export function projectResultUse(result, purchaseRef, target) {
  if (!/^service_[a-f0-9]{64}$/.test(purchaseRef) || !result || typeof result.markdown !== 'string'
    || typeof result.fetched_at !== 'string' || !Number.isFinite(Date.parse(result.fetched_at))) invalid();
  const source = { url: publicUrl(result.url), final_url: publicUrl(result.final_url),
    title: typeof result.title === 'string' ? result.title.slice(0, 512) : null,
    markdown: '', fetched_at: result.fetched_at, truncated: result.truncated === true };
  let bytes = encoder.encode(JSON.stringify(source)).length;
  if (bytes > RESULT_USE_MAX_BYTES) invalid();
  for (const char of result.markdown) {
    const size = encoder.encode(JSON.stringify(char)).length - 2;
    if (bytes + size > RESULT_USE_MAX_BYTES) break;
    source.markdown += char; bytes += size;
  }
  source.truncated ||= source.markdown !== result.markdown;
  return { version: 1, operationId: 'extract-v1-sepolia', purchaseRef, target: resultUseTarget(target), source };
}

/** One explicit action; fresh metadata checks cannot silently change the displayed consent. */
export async function buyAndUseResult({ buyer, purchaseRef, target, getTarget, sendResult }) {
  const approved = resultUseTarget(target);
  const same = current => JSON.stringify(resultUseTarget(current)) === JSON.stringify(approved);
  if (!same(await getTarget())) throw new Error('result_use_context_changed');
  if (!await buyer.approveResultUse(purchaseRef, approved)) throw new Error('owner_changed');
  const view = await buyer.pay(purchaseRef);
  if (!view?.result) return view;
  return continueResultUse({ buyer, purchaseRef, target: approved, getTarget, sendResult });
}

/** Recovery reuses the earlier consent, never approves a paid v1 record retroactively. */
export async function continueResultUse({ buyer, purchaseRef, target, getTarget, sendResult }) {
  const view = await buyer.get(purchaseRef);
  if (!view?.result || view.resultUse?.status !== 'approved') return view;
  const approved = resultUseTarget(target), current = await getTarget();
  if (!current || JSON.stringify(resultUseTarget(current)) !== JSON.stringify(approved)) return view;
  const projection = await buyer.consumeResultUse(purchaseRef, approved);
  if (projection) await sendResult(projection);
  return buyer.get(purchaseRef);
}
