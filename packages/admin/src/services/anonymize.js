import request from '../utils/request.js';

export const previewAnonymization = ({
  userId,
  preserveAuditMetadata = true,
  redactContent = true,
}) =>
  request({
    url: `anonymize/preview?userId=${encodeURIComponent(String(userId))}&preserveAuditMetadata=${preserveAuditMetadata}&redactContent=${redactContent}`,
    method: 'GET',
  });

export const createAnonymizationJob = (data) =>
  request({
    url: 'anonymize/jobs',
    method: 'POST',
    body: { ...data, userId: String(data.userId) },
  });

export const getAnonymizationJob = ({ jobId, userId }) =>
  request({
    url: `anonymize/jobs?${new URLSearchParams(
      jobId ? { jobId: String(jobId) } : { userId: String(userId) },
    ).toString()}`,
    method: 'GET',
  });

export const stepAnonymizationJob = ({ jobId, batchSize }) =>
  request({
    url: 'anonymize/step',
    method: 'POST',
    body: { jobId, batchSize },
  });
