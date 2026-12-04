// Node-only composition. This entry is deliberately absent from the browser SDK graph.
export { LINUX_LOCAL_FS_TYPES, assertLinuxLocalPrivatePathSync, assertLocalFilesystemSync, assertWin32LocalPrivatePaths, assertWin32LocalPrivatePathsSync, createNodeDirectStore } from './directNodeStore.js';
export { assertHttpsUrl, createNodeDirectDocumentReader, isPrivateIp, makePinnedLookup } from './directNodeDocuments.js';
export { createDirectContinuation } from './directContinuation.js';
