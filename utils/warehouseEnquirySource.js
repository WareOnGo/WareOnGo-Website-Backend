/** The saved source carries the warehouse and intent through every lead destination. */
export function parseWarehouseEnquirySource(source) {
  const match = typeof source === 'string'
    ? /^warehouse-(card|detail)-(\d+)-(callback|enquiry|request-photos)$/.exec(source.trim()) : null;
  return match ? { placement: match[1], warehouseId: match[2], intent: match[3] } : null;
}

export function warehousePhotoRequestDetails(source) {
  const enquiry = parseWarehouseEnquirySource(source);
  return enquiry?.intent === 'request-photos' ? `Request photos for warehouse #${enquiry.warehouseId}` : '';
}
