import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  createAnonymizationJob,
  getAnonymizationJob,
  previewAnonymization,
  stepAnonymizationJob,
} from '../../services/anonymize.js';

const BATCH_SIZE = 5;
const ACTIVE_STATUSES = new Set(['pending', 'running', 'paused', 'failed']);

const phaseLabelKey = (phase) => {
  if (phase === 'account') return 'anonymize phase account';
  if (phase === 'comments') return 'anonymize phase comments';
  if (phase === 'mentions') return 'anonymize phase mentions';
  if (phase === 'audit') return 'anonymize phase audit';

  return 'anonymize phase done';
};

export default function AnonymizeDialog({ user, open, onClose, onCompleted }) {
  const { t } = useTranslation();
  const [preview, setPreview] = useState(null);
  const [job, setJob] = useState(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');
  const [acknowledged, setAcknowledged] = useState(false);
  const [preserveAudit, setPreserveAudit] = useState(true);
  const [redactContent, setRedactContent] = useState(true);
  const runTokenRef = useRef(0);
  const stopRequestedRef = useRef(false);

  const userId = user?.objectId;

  const loadPreview = useCallback(async () => {
    if (!open || userId === undefined || userId === null) {
      return;
    }

    setLoadingPreview(true);
    setError('');
    setPreview(null);
    setJob(null);
    setAcknowledged(false);
    setRunning(false);
    stopRequestedRef.current = false;

    try {
      const [previewData, activeJob] = await Promise.all([
        previewAnonymization({ userId, preserveAuditMetadata: preserveAudit, redactContent }),
        getAnonymizationJob({ userId }).catch(() => {}),
      ]);

      setPreview(previewData);
      if (
        activeJob &&
        (ACTIVE_STATUSES.has(activeJob.status) || activeJob.status === 'completed')
      ) {
        setJob(activeJob);
        setAcknowledged(true);
      }
    } catch (err) {
      setError(err.message || String(err));
    } finally {
      setLoadingPreview(false);
    }
  }, [open, userId, preserveAudit, redactContent]);

  useEffect(() => {
    void loadPreview();
  }, [loadPreview]);

  const runJob = async (currentJob) => {
    const token = runTokenRef.current + 1;
    runTokenRef.current = token;
    stopRequestedRef.current = false;
    setRunning(true);
    setError('');

    try {
      let nextJob = currentJob ?? job;

      if (!nextJob) {
        nextJob = await createAnonymizationJob({
          userId,
          batchSize: BATCH_SIZE,
          preserveAuditMetadata: preserveAudit,
          redactContent,
        });
        if (runTokenRef.current !== token) return;
        setJob(nextJob);
      }

      while (
        nextJob.status !== 'completed' &&
        nextJob.status !== 'failed' &&
        !stopRequestedRef.current
      ) {
        // Each call is one durable batch. A closed page, restarted server or
        // failed request leaves a checkpoint that the next call resumes from.
        nextJob = await stepAnonymizationJob({ jobId: nextJob.id, batchSize: BATCH_SIZE });
        if (runTokenRef.current !== token) return;
        setJob(nextJob);
      }

      if (nextJob.status === 'completed') {
        setAcknowledged(true);
        onCompleted?.();
      } else if (nextJob.status === 'failed') {
        setError(nextJob.error || t('anonymize failed'));
      }
    } catch (err) {
      if (runTokenRef.current === token) {
        setError(err.message || String(err));
        setJob((current) =>
          current ? { ...current, status: 'failed', error: err.message || String(err) } : current,
        );
      }
    } finally {
      if (runTokenRef.current === token) setRunning(false);
    }
  };

  const requestPause = () => {
    stopRequestedRef.current = true;
  };

  if (!open) {
    return null;
  }

  const progress = job?.progress;
  const isCompleted = job?.status === 'completed';
  const hasActiveCheckpoint = Boolean(job && ACTIVE_STATUSES.has(job.status));

  return (
    <div
      className="anonymize-modal-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !running) onClose();
      }}
    >
      <dialog className="anonymize-modal" open aria-labelledby="anonymize-dialog-title">
        <header className="anonymize-modal-header">
          <h2 id="anonymize-dialog-title">{t('anonymize title')}</h2>
          <button
            type="button"
            className="anonymize-modal-close"
            aria-label={t('anonymize close')}
            onClick={onClose}
            disabled={running}
          >
            ×
          </button>
        </header>

        <div className="anonymize-modal-body">
          {error ? <div className="anonymize-alert error">{error}</div> : null}
          {loadingPreview ? (
            <p className="anonymize-muted">{t('anonymize loading preview')}</p>
          ) : null}

          {preview ? (
            <>
              <div className="anonymize-preview-grid">
                <div className="anonymize-preview-card">
                  <h3>{t('anonymize target')}</h3>
                  <p>
                    <strong>{preview.target.displayName || t('guest')}</strong>
                    {preview.target.email ? ` <${preview.target.email}>` : ''}
                  </p>
                  <p className="anonymize-muted">
                    {preview.target.type} · {t('anonymize job id')}: {job?.id ?? '—'}
                  </p>
                  {preview.alreadyAnonymized ? (
                    <p className="anonymize-success">{t('anonymize already')}</p>
                  ) : null}
                </div>

                <div className="anonymize-preview-card">
                  <h3>{t('anonymize impact')}</h3>
                  <ul>
                    <li>{t('anonymize comments count', { count: preview.candidates.total })}</li>
                    <li>
                      {t('anonymize status breakdown', {
                        approved: preview.candidates.statuses.approved,
                        waiting: preview.candidates.statuses.waiting,
                        spam: preview.candidates.statuses.spam,
                        other: preview.candidates.statuses.other,
                      })}
                    </li>
                    <li>{t('anonymize pages', { count: preview.candidates.urls.length })}</li>
                    <li>
                      {t('anonymize stale profile rows', {
                        count: preview.candidates.staleProfileRows,
                      })}
                    </li>
                  </ul>
                </div>
              </div>

              <div className="anonymize-columns">
                <div className="anonymize-column anonymize-clear">
                  <h3>{t('anonymize will clear')}</h3>
                  <ul>
                    <li>{t('anonymize account fields')}</li>
                    <li>{t('anonymize comment fields')}</li>
                    <li>{t('anonymize derived fields')}</li>
                  </ul>
                  <div className="anonymize-field-chips">
                    {preview.willClear.account.map((field) => (
                      <code key={field}>{field}</code>
                    ))}
                    {preview.willClear.comments.map((field) => (
                      <code key={`comment-${field}`}>Comment.{field}</code>
                    ))}
                  </div>
                </div>

                <div className="anonymize-column anonymize-keep">
                  <h3>{t('anonymize preserved')}</h3>
                  <ul>
                    <li>{t('anonymize preserved discussion')}</li>
                    <li>{t('anonymize preserved audit')}</li>
                    {preview.preserved
                      .filter((item) => item.includes('IP address'))
                      .map((item) => (
                        <li key={item}>{item}</li>
                      ))}
                  </ul>
                </div>
              </div>

              {preview.warnings.length > 0 ? (
                <div className="anonymize-warning-list">
                  <h3>{t('anonymize content warnings')}</h3>
                  <ul>
                    {preview.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <label className="anonymize-checkbox">
                <input
                  type="checkbox"
                  checked={preserveAudit}
                  disabled={Boolean(job)}
                  onChange={(event) => setPreserveAudit(event.target.checked)}
                />
                <span>{t('anonymize preserve audit option')}</span>
              </label>

              <label className="anonymize-checkbox">
                <input
                  type="checkbox"
                  checked={redactContent}
                  disabled={Boolean(job)}
                  onChange={(event) => setRedactContent(event.target.checked)}
                />
                <span>{t('anonymize redact content option')}</span>
              </label>

              <label className="anonymize-checkbox">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  disabled={running || isCompleted}
                  onChange={(event) => setAcknowledged(event.target.checked)}
                />
                <span>{t('anonymize acknowledge')}</span>
              </label>

              {job && progress ? (
                <div className="anonymize-progress-block">
                  <progress
                    className="anonymize-progress"
                    max={100}
                    value={progress.percent}
                    aria-label={t('anonymize title')}
                  />
                  <p className="anonymize-progress-text">
                    {t('anonymize progress', {
                      processed: progress.processed,
                      total: progress.total,
                      percent: progress.percent,
                    })}
                    {' · '}
                    {t(phaseLabelKey(job.phase))}
                  </p>
                  {isCompleted ? (
                    <p className="anonymize-success">
                      {t('anonymize completed', { count: job.counts.clearedComments })}
                    </p>
                  ) : null}
                  {job.status === 'failed' ? (
                    <p className="anonymize-alert inline">{job.error}</p>
                  ) : null}
                </div>
              ) : null}
            </>
          ) : null}
        </div>

        <footer className="anonymize-modal-footer">
          <button type="button" className="btn btn-s cancel" onClick={onClose} disabled={running}>
            {isCompleted ? t('anonymize done button') : t('cancel')}
          </button>

          {running ? (
            <button type="button" className="btn btn-s" onClick={requestPause}>
              {t('anonymize pause')}
            </button>
          ) : null}

          {!running && !isCompleted ? (
            <button
              type="button"
              className="btn btn-s primary anonymize-start"
              disabled={!preview || loadingPreview || (!acknowledged && !hasActiveCheckpoint)}
              onClick={() => void runJob(job && ACTIVE_STATUSES.has(job.status) ? job : undefined)}
            >
              {job && ACTIVE_STATUSES.has(job.status)
                ? job.status === 'failed'
                  ? t('anonymize retry')
                  : t('anonymize resume')
                : t('anonymize start')}
            </button>
          ) : null}
        </footer>
      </dialog>
    </div>
  );
}
