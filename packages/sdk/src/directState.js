// A retained contradiction prevents resolution, including legacy rows with a timestamp.
export const isDirectPurchaseResolved = record => record?.resolvedAt != null && !record.conflict;
